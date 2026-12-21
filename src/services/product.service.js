const Product = require('../models/Product');
const ProductVariant = require('../models/ProductVariant');
const Category = require('../models/Category');
const Business = require('../models/Business');
const User = require('../models/User');
const BranchInventory = require('../models/BranchInventory');
const WarehouseInventory = require('../models/WarehouseInventory');
const AuditLog = require('../models/AuditLog');
const ApiError = require('../utils/ApiError');
const { wholesaleConfigIssues, wholesaleFirstIssues } = require('../utils/wholesale');
const { unitConfigIssues } = require('../utils/units');
const { normalizeBarcode, releaseArchivedBarcodes, findBarcodeOwner } = require('../utils/barcode');

/** Shops and supermarkets can always sell wholesale / use pack units: switch the feature on the first time it is used. */
const SHOP_TYPES = ['supermarket', 'general_shop'];

/** Readable variant name, e.g. "M / Black" (falls back to the SKU). Works for documents and lean objects. */
function variantLabel(v) {
  const attrs = v.attributes instanceof Map ? [...v.attributes.values()] : Object.values(v.attributes || {});
  return attrs.filter(Boolean).join(' / ') || v.sku || '';
}

/**
 * Tells the owner / managers when a product (or variant) is saved with a COST price higher than its SELLING price.
 * entries: [{ productId, name, variantName?, costPrice, sellingPrice }] in cents. Never throws: a notification
 * problem must never block or fail a product save.
 */
async function alertCostAboveSelling(businessId, userId, action, entries) {
  try {
    const bad = entries.filter((e) => Number(e.costPrice) > 0 && Number(e.costPrice) > Number(e.sellingPrice || 0));
    if (!bad.length) return;
    const actor = await User.findById(userId).select('name role').lean();
    await require('./notification.service').notifyCostAboveSelling(businessId, actor || { _id: userId }, bad, { action, productId: bad[0].productId });
  } catch (e) {
    console.error('[product] cost-above-price notification failed:', e.message);
  }
}
async function autoEnableForShops(business, businessId, key) {
  if (!business || !SHOP_TYPES.includes(business.businessType)) return;
  await Business.updateOne({ _id: businessId }, { $set: { [`featureSettings.${key}`]: true } });
  business.featureSettings = { ...(business.featureSettings || {}), [key]: true };
}

/** Units (bundle, carton...) need the unitConversions feature and a sane set-up (unique names, factor > 0). */
async function assertUnitsAllowed(businessId, units, baseUnit, excludeProductId) {
  if (!units || !units.length) return;
  const business = await Business.findById(businessId).select('featureSettings businessType').lean();
  if (!business?.featureSettings?.unitConversions) await autoEnableForShops(business, businessId, 'unitConversions');
  if (!business?.featureSettings?.unitConversions) {
    throw ApiError.forbidden('Unit conversion is not enabled for your business. Turn on "Unit conversions" in business settings first.', 'FEATURE_DISABLED');
  }
  const issues = unitConfigIssues(units, baseUnit);
  if (issues.length) throw ApiError.badRequest(issues[0].message, 'INVALID_UNITS', issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
  await assertUnitBarcodesFree(businessId, units, excludeProductId);
}

/** A packet / carton barcode is scanned at the till like a product barcode, so it must not clash with any other barcode. */
async function assertUnitBarcodesFree(businessId, units, excludeProductId) {
  const codes = (units || []).map((u) => normalizeBarcode(u.barcode)).filter(Boolean);
  if (!codes.length) return;
  if (new Set(codes).size !== codes.length) throw ApiError.badRequest('Two units of this product have the same barcode', 'DUPLICATE_UNIT_BARCODE');
  await releaseArchivedBarcodes(businessId, codes); // archived (deleted) products never block a barcode
  for (const code of codes) {
    const owner = await findBarcodeOwner(businessId, code, { excludeProductId });
    if (owner) throw ApiError.conflict(`A packet barcode is already used by ${owner.name ? `"${owner.name}"` : 'another product'}. Use a different barcode.`, 'DUPLICATE_PRODUCT');
  }
  // the product's own barcode may not equal its packet barcode either (checked by the caller via the unit list)
}

/** Escapes user text so it is matched literally inside a RegExp (e.g. "TV (43") never throws). */
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function assertCategoryBelongsToBusiness(businessId, categoryId) {
  if (!categoryId) return;
  const category = await Category.findOne({ _id: categoryId, businessId });
  if (!category) throw ApiError.badRequest('Category not found', 'INVALID_CATEGORY');
}

/** Wholesale can only be switched on when the business has the `wholesalePricing` feature. */
async function assertWholesaleFeatureOn(businessId) {
  const business = await Business.findById(businessId).select('featureSettings businessType').lean();
  if (!business?.featureSettings?.wholesalePricing) await autoEnableForShops(business, businessId, 'wholesalePricing');
  if (!business?.featureSettings?.wholesalePricing) {
    throw ApiError.forbidden('Wholesale pricing is not enabled for your business. Turn on "Wholesale pricing" in business settings first.', 'FEATURE_DISABLED');
  }
}

function assertWholesaleConfig(issues) {
  if (!issues.length) return;
  throw ApiError.badRequest(issues[0].message, 'INVALID_WHOLESALE_CONFIG', issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
}

/** Plain (raw cents) copy of unit sub-documents, safe to feed to the validators. */
const plainUnits = (units) => (units || []).map((u) => ({
  name: u.name, factor: u.factor, wholesalePrice: u.wholesalePrice, retailPrice: u.retailPrice,
  isWholesaleDefault: !!u.isWholesaleDefault, status: u.status,
}));

/** WHOLESALE_FIRST set-up (wholesale price is the main price, retail optional). Throws a 400 with field errors. */
function assertWholesaleFirst({ retailEnabled, wholesalePrice, sellingPrice, units }) {
  const issues = wholesaleFirstIssues({ retailEnabled: retailEnabled !== false, wholesalePrice, sellingPrice, units: plainUnits(units) });
  if (issues.length) throw ApiError.badRequest(issues[0].message, 'INVALID_WHOLESALE_CONFIG', issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
}

async function attachVariants(businessId, products) {
  const productIds = products.map((p) => p._id);
  const variants = await ProductVariant.find({ businessId, productId: { $in: productIds }, status: 'active' });
  const byProduct = variants.reduce((acc, v) => {
    (acc[v.productId.toString()] ||= []).push(v);
    return acc;
  }, {});
  return products.map((p) => {
    const obj = p.toObject();
    obj.variants = byProduct[p._id.toString()] || [];
    return obj;
  });
}

/**
 * Where is each product's stock? For businesses with warehouses: shop-floor quantity in this branch plus the warehouses
 * of this branch that hold it. The retail till uses it to say "not on the shop floor yet - move it from <warehouse>".
 * Returns Map<productId, { retailQuantity, warehouses:[{ _id, name, quantity }] }> (empty when not applicable).
 */
async function stockHintsFor(businessId, branchId, productIds) {
  const out = new Map();
  if (!branchId || !productIds.length) return out;
  const business = await Business.findById(businessId).select('featureSettings').lean();
  if (!business?.featureSettings?.multiWarehouse) return out;
  const [retailRows, whRows] = await Promise.all([
    BranchInventory.find({ businessId, branchId, productId: { $in: productIds } }).select('productId quantity reservedQuantity').lean(),
    WarehouseInventory.find({ businessId, branchId, productId: { $in: productIds }, quantity: { $gt: 0 } }).populate('warehouseId', 'name status').lean(),
  ]);
  const hint = (id) => { const k = String(id); if (!out.has(k)) out.set(k, { retailQuantity: 0, warehouses: [] }); return out.get(k); };
  productIds.forEach(hint);
  retailRows.forEach((r) => { hint(r.productId).retailQuantity += (r.quantity || 0) - (r.reservedQuantity || 0); });
  const byWh = new Map();
  whRows.filter((r) => r.warehouseId && r.warehouseId.status === 'active').forEach((r) => {
    const h = hint(r.productId);
    const key = `${r.productId}:${r.warehouseId._id}`;
    const avail = (r.quantity || 0) - (r.reservedQuantity || 0);
    if (avail <= 0) return;
    if (byWh.has(key)) byWh.get(key).quantity += avail;
    else { const e = { _id: r.warehouseId._id, name: r.warehouseId.name, quantity: avail }; byWh.set(key, e); h.warehouses.push(e); }
  });
  out.forEach((h) => { h.retailQuantity = Math.round(h.retailQuantity * 1000) / 1000; h.warehouses.forEach((w) => { w.quantity = Math.round(w.quantity * 1000) / 1000; }); });
  return out;
}

async function listProducts(businessId, { page, limit, search, categoryId, status, channel, branchId }) {
  const filter = { businessId };
  if (channel === 'retail') filter.retailEnabled = { $ne: false }; // hides wholesale-only products from retail selling
  if (status) filter.status = status;
  else filter.status = { $ne: 'archived' };
  if (categoryId) filter.categoryId = categoryId;
  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    filter.$or = [{ name: rx }, { sku: rx }, { barcode: rx }, { brand: rx }];
  }

  const [items, total] = await Promise.all([
    Product.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).populate('categoryId', 'name'),
    Product.countDocuments(filter),
  ]);

  const withVariants = await attachVariants(businessId, items);
  if (channel === 'retail' && branchId) {
    const hints = await stockHintsFor(businessId, branchId, items.map((p) => p._id));
    withVariants.forEach((p) => { const h = hints.get(String(p._id)); if (h) p.stockHint = h; });
  }
  return { items: withVariants, total, page, limit, pages: Math.ceil(total / limit) };
}

async function getProduct(businessId, id, { branchId } = {}) {
  const product = await Product.findOne({ _id: id, businessId }).populate('categoryId', 'name');
  if (!product) throw ApiError.notFound('Product not found');
  const [withVariants] = await attachVariants(businessId, [product]);
  if (branchId) {
    const h = (await stockHintsFor(businessId, branchId, [product._id])).get(String(product._id));
    if (h) withVariants.stockHint = h;
  }
  return withVariants;
}

/**
 * A MongoDB duplicate-key error happened. Say WHICH field clashed and, for a barcode, WHO owns it - and only claim
 * "barcode exists" when a live (non-archived) product really holds it. Archived holders were already released.
 */
async function throwDuplicate(err, businessId, barcode, excludeProductId, code = 'DUPLICATE_PRODUCT') {
  const field = Object.keys(err.keyPattern || {}).find((k) => k !== 'businessId') || 'sku/barcode';
  if (field === 'barcode') {
    barcode = (err.keyValue && err.keyValue.barcode) || barcode; // the exact value MongoDB rejected (works for variant batches too)
    const owner = await findBarcodeOwner(businessId, barcode, { excludeProductId }).catch(() => null);
    if (owner) throw ApiError.conflict(`Barcode ${normalizeBarcode(barcode)} is already used by "${owner.name}". Use a different barcode.`, code);
    // The holder is archived or a race happened: free it and let the caller simply try again.
    await releaseArchivedBarcodes(businessId, [barcode]).catch(() => {});
    throw ApiError.conflict('That barcode was just taken or released - please press Save again.', 'BARCODE_RETRY');
  }
  throw ApiError.conflict(`A product with this ${field === 'sku' ? 'SKU' : field} already exists`, code);
}

async function createProduct(businessId, userId, data) {
  await assertCategoryBelongsToBusiness(businessId, data.categoryId);
  await assertUnitsAllowed(businessId, data.units, data.unit);

  const { variants: rawVariants, ...rawProductData } = data;
  // null (= "not set") is only meaningful on UPDATE; on create just omit it.
  const productData = { ...rawProductData };
  if (productData.wholesalePrice == null) delete productData.wholesalePrice;
  if (productData.moq == null) delete productData.moq;
  if (productData.moqTotal == null) delete productData.moqTotal;
  if (productData.afterMoqPrice == null) delete productData.afterMoqPrice;
  // MOQ bundle price: the per-unit wholesale price is derived from it (kept for older screens, tills and reports)
  if (productData.moqTotal > 0 && productData.moq > 0) productData.wholesalePrice = Math.round(productData.moqTotal / productData.moq);
  const variants = rawVariants && rawVariants.map((v) => {
    const { wholesalePrice, ...rest } = v;
    return wholesalePrice == null ? rest : { ...rest, wholesalePrice };
  });

  if (productData.pricingMode === 'WHOLESALE_FIRST') {
    // Wholesale is the default price; the MOQ-discount mechanism (wholesaleEnabled) is not used in this mode.
    productData.wholesaleEnabled = false;
    delete productData.moq; delete productData.moqTotal; delete productData.afterMoqPrice;
    productData.retailEnabled = productData.retailEnabled !== false;
    if (productData.sellingPrice === undefined) {
      // Wholesale-only product: no retail price exists, keep a harmless placeholder (wholesale value per base unit).
      const wu = (productData.units || []).find((u) => u.isWholesaleDefault && u.status !== 'inactive');
      productData.sellingPrice = Math.round((wu ? wu.wholesalePrice / wu.factor : productData.wholesalePrice) || 0);
    }
    assertWholesaleFirst({ retailEnabled: productData.retailEnabled, wholesalePrice: productData.wholesalePrice, sellingPrice: productData.sellingPrice, units: productData.units });
  } else {
    productData.retailEnabled = true;
    if (productData.wholesaleEnabled) await assertWholesaleFeatureOn(businessId);
  }

  let product;
  try {
    product = await Product.create({
      ...productData,
      businessId,
      hasVariants: !!(variants && variants.length),
      createdBy: userId,
    });
  } catch (err) {
    if (err.code === 11000) await throwDuplicate(err, businessId, productData.barcode);
    throw err;
  }

  let createdVariants = [];
  if (variants && variants.length) {
    try {
      await releaseArchivedBarcodes(businessId, variants.map((v) => v.barcode));
      createdVariants = await ProductVariant.insertMany(
        variants.map((v) => ({ ...v, businessId, productId: product._id })),
        { ordered: true }
      );
    } catch (err) {
      // Roll back the just-created product so we don't leave an orphaned
      // "has variants" product with zero actual variants.
      await Product.deleteOne({ _id: product._id });
      if (err.code === 11000) await throwDuplicate(err, businessId, null, null, 'DUPLICATE_VARIANT');
      throw err;
    }
  }

  await AuditLog.create({
    businessId,
    userId,
    action: 'product.create',
    entityType: 'Product',
    entityId: product._id,
    newValue: {
      name: product.name,
      sku: product.sku,
      defaultDiscount: product.defaultDiscount,
      wholesaleEnabled: product.wholesaleEnabled,
      moq: product.moq,
      wholesalePrice: product.wholesalePrice,
      pricingMode: product.pricingMode,
      retailEnabled: product.retailEnabled,
      variantCount: createdVariants.length,
    },
  });

  await alertCostAboveSelling(businessId, userId, 'created', [
    ...(createdVariants.length ? [] : [{ productId: product._id, name: product.name, costPrice: product.costPrice, sellingPrice: product.sellingPrice }]),
    ...createdVariants.map((v) => ({ productId: product._id, name: product.name, variantName: variantLabel(v), costPrice: v.costPrice, sellingPrice: v.sellingPrice })),
  ]);

  const obj = product.toObject();
  obj.variants = createdVariants;
  return obj;
}

async function updateProduct(businessId, userId, id, updates) {
  const product = await Product.findOne({ _id: id, businessId });
  if (!product) throw ApiError.notFound('Product not found');

  await assertCategoryBelongsToBusiness(businessId, updates.categoryId);
  await assertUnitsAllowed(businessId, updates.units, updates.unit || product.unit, product._id);

  const wasWholesale = !!product.wholesaleEnabled;
  const oldValue = {
    sellingPrice: product.sellingPrice,
    costPrice: product.costPrice,
    defaultDiscount: product.defaultDiscount,
    wholesaleEnabled: product.wholesaleEnabled,
    moq: product.moq,
    wholesalePrice: product.wholesalePrice,
    retailEnabled: product.retailEnabled,
    status: product.status,
  };

  // Never write `undefined` into the document: Mongoose treats it as "remove
  // this field", which would silently wipe saved values (e.g. the discount).
  const cleaned = Object.fromEntries(Object.entries(updates).filter(([, v]) => v !== undefined));
  Object.assign(product, cleaned);
  if (product.moqTotal > 0 && product.moq > 0 && ('moqTotal' in cleaned || 'moq' in cleaned)) product.wholesalePrice = Math.round(product.moqTotal / product.moq);
  if (!(product.moqTotal > 0) && product.afterMoqPrice) product.afterMoqPrice = null; // an after-MOQ price only makes sense with an MOQ price
  product.updatedBy = userId;

  // Wholesale-first products: the MOQ-discount mechanism is off, and the merged set-up is re-checked when a
  // price / unit / retail switch is touched. A retail-first product is always retail-enabled.
  const wholesaleFirst = product.pricingMode === 'WHOLESALE_FIRST';
  if (wholesaleFirst) {
    product.wholesaleEnabled = false;
    if (['pricingMode', 'retailEnabled', 'wholesalePrice', 'sellingPrice', 'units'].some((k) => k in cleaned)) {
      assertWholesaleFirst({ retailEnabled: product.retailEnabled, wholesalePrice: product.wholesalePrice, sellingPrice: product.sellingPrice, units: product.units });
    }
  } else {
    product.retailEnabled = true;
  }

  // The per-unit discount may never exceed the unit price. Checked on the
  // MERGED values so lowering the price below an existing discount is caught
  // too. (Variant products have per-variant prices; those are clamped to the
  // line total at sale time instead.)
  if (!product.hasVariants && (product.defaultDiscount || 0) > (product.sellingPrice || 0)) {
    throw ApiError.badRequest('Discount cannot be more than the selling price', 'INVALID_DISCOUNT');
  }

  // Wholesale: turning it ON needs the business feature; the set-up is re-checked on MERGED values, but only when this
  // request touches a wholesale-related field (so a rename is never blocked by an older price change).
  if (!wholesaleFirst && product.wholesaleEnabled && !wasWholesale) await assertWholesaleFeatureOn(businessId);
  if (!wholesaleFirst && product.wholesaleEnabled && ['wholesaleEnabled', 'moq', 'wholesalePrice', 'moqTotal', 'afterMoqPrice', 'sellingPrice'].some((k) => k in cleaned)) {
    const activeVariants = product.hasVariants
      ? await ProductVariant.find({ businessId, productId: product._id, status: 'active' }).lean()
      : [];
    assertWholesaleConfig(wholesaleConfigIssues({
      wholesaleEnabled: true, moq: product.moq, wholesalePrice: product.wholesalePrice, moqTotal: product.moqTotal, afterMoqPrice: product.afterMoqPrice,
      sellingPrice: product.sellingPrice, hasVariants: product.hasVariants, variants: activeVariants,
    }));
  }

  try {
    await product.save();
  } catch (err) {
    if (err.code === 11000) await throwDuplicate(err, businessId, product.barcode, product._id);
    throw err;
  }

  await AuditLog.create({
    businessId,
    userId,
    action: 'product.update',
    entityType: 'Product',
    entityId: product._id,
    oldValue,
    newValue: {
      sellingPrice: product.sellingPrice,
      costPrice: product.costPrice,
      defaultDiscount: product.defaultDiscount,
      wholesaleEnabled: product.wholesaleEnabled,
      moq: product.moq,
      wholesalePrice: product.wholesalePrice,
      retailEnabled: product.retailEnabled,
      status: product.status,
    },
  });

  if (!product.hasVariants && (product.costPrice !== oldValue.costPrice || product.sellingPrice !== oldValue.sellingPrice)) {
    await alertCostAboveSelling(businessId, userId, 'edited', [{ productId: product._id, name: product.name, costPrice: product.costPrice, sellingPrice: product.sellingPrice }]);
  }

  return getProduct(businessId, id);
}

async function archiveProduct(businessId, userId, id) {
  const product = await Product.findOne({ _id: id, businessId });
  if (!product) throw ApiError.notFound('Product not found');

  // An archived ("deleted") product must NOT keep its barcode: it moves to archivedBarcode so the barcode is free at once.
  if (product.barcode) { product.archivedBarcode = product.barcode; product.barcode = undefined; }
  product.status = 'archived';
  await product.save();
  const vs = await ProductVariant.find({ businessId, productId: id }).select('_id barcode').lean();
  for (const v of vs) {
    await ProductVariant.updateOne({ _id: v._id }, v.barcode
      ? { $set: { status: 'archived', archivedBarcode: v.barcode }, $unset: { barcode: 1 } }
      : { $set: { status: 'archived' } });
  }

  await AuditLog.create({ businessId, userId, action: 'product.archive', entityType: 'Product', entityId: product._id });
  return product;
}

async function restoreProduct(businessId, userId, id) {
  const product = await Product.findOne({ _id: id, businessId });
  if (!product) throw ApiError.notFound('Product not found');
  if (product.status !== 'archived') return product;
  if (product.archivedBarcode && !product.barcode) {
    const owner = await findBarcodeOwner(businessId, product.archivedBarcode, { excludeProductId: product._id });
    if (!owner) product.barcode = product.archivedBarcode; // still free -> gets it back; otherwise comes back without a barcode
    product.archivedBarcode = undefined;
  }
  product.status = 'active';
  await product.save();
  const vs = await ProductVariant.find({ businessId, productId: id, status: 'archived' }).select('_id barcode archivedBarcode').lean();
  for (const v of vs) {
    const set = { status: 'active' }; const unset = {};
    if (v.archivedBarcode && !v.barcode) {
      const owner = await findBarcodeOwner(businessId, v.archivedBarcode, { excludeProductId: undefined, excludeVariantId: v._id });
      if (!owner) set.barcode = v.archivedBarcode;
      unset.archivedBarcode = 1;
    }
    await ProductVariant.updateOne({ _id: v._id }, Object.keys(unset).length ? { $set: set, $unset: unset } : { $set: set });
  }
  await AuditLog.create({ businessId, userId, action: 'product.restore', entityType: 'Product', entityId: product._id });
  return product;
}

/* ----------------------------- Variants ----------------------------- */

async function addVariant(businessId, userId, productId, data) {
  const product = await Product.findOne({ _id: productId, businessId });
  if (!product) throw ApiError.notFound('Product not found');

  const { wholesalePrice, ...restOfData } = data;
  const variantData = wholesalePrice == null ? restOfData : { ...restOfData, wholesalePrice };

  if (product.wholesaleEnabled) {
    const existing = await ProductVariant.find({ businessId, productId, status: 'active' }).lean();
    assertWholesaleConfig(wholesaleConfigIssues({
      wholesaleEnabled: true, moq: product.moq, wholesalePrice: product.wholesalePrice,
      sellingPrice: product.sellingPrice, hasVariants: true, variants: [...existing, variantData],
    }));
  }

  let variant;
  try {
    variant = await ProductVariant.create({ ...variantData, businessId, productId });
  } catch (err) {
    if (err.code === 11000) await throwDuplicate(err, businessId, variantData.barcode, null, 'DUPLICATE_VARIANT');
    throw err;
  }

  if (!product.hasVariants) {
    product.hasVariants = true;
    await product.save();
  }

  await AuditLog.create({ businessId, userId, action: 'product.variant.create', entityType: 'ProductVariant', entityId: variant._id, newValue: variant.toObject() });
  await alertCostAboveSelling(businessId, userId, 'created', [{ productId: product._id, name: product.name, variantName: variantLabel(variant), costPrice: variant.costPrice, sellingPrice: variant.sellingPrice }]);
  return variant;
}

async function updateVariant(businessId, userId, productId, variantId, updates) {
  const variant = await ProductVariant.findOne({ _id: variantId, businessId, productId });
  if (!variant) throw ApiError.notFound('Variant not found');

  const oldValue = { sellingPrice: variant.sellingPrice, costPrice: variant.costPrice, wholesalePrice: variant.wholesalePrice, status: variant.status };
  const cleaned = Object.fromEntries(Object.entries(updates).filter(([, v]) => v !== undefined));
  Object.assign(variant, cleaned); // wholesalePrice: null clears the variant's own price (falls back to the product's)

  if ('wholesalePrice' in cleaned || 'sellingPrice' in cleaned) {
    const parent = await Product.findOne({ _id: productId, businessId });
    if (parent?.wholesaleEnabled) {
      const others = await ProductVariant.find({ businessId, productId, status: 'active', _id: { $ne: variant._id } }).lean();
      assertWholesaleConfig(wholesaleConfigIssues({
        wholesaleEnabled: true, moq: parent.moq, wholesalePrice: parent.wholesalePrice, sellingPrice: parent.sellingPrice,
        hasVariants: true, variants: [...others, { sku: variant.sku, sellingPrice: variant.sellingPrice, wholesalePrice: variant.wholesalePrice }],
      }));
    }
  }

  try {
    await variant.save();
  } catch (err) {
    if (err.code === 11000) await throwDuplicate(err, businessId, variant.barcode, null, 'DUPLICATE_VARIANT');
    throw err;
  }

  await AuditLog.create({ businessId, userId, action: 'product.variant.update', entityType: 'ProductVariant', entityId: variant._id, oldValue, newValue: { sellingPrice: variant.sellingPrice, costPrice: variant.costPrice, wholesalePrice: variant.wholesalePrice, status: variant.status } });
  if (variant.costPrice !== oldValue.costPrice || variant.sellingPrice !== oldValue.sellingPrice) {
    const parentProduct = await Product.findOne({ _id: productId, businessId }).select('name').lean();
    await alertCostAboveSelling(businessId, userId, 'edited', [{ productId, name: parentProduct?.name || 'Product', variantName: variantLabel(variant), costPrice: variant.costPrice, sellingPrice: variant.sellingPrice }]);
  }
  return variant;
}

async function archiveVariant(businessId, userId, productId, variantId) {
  const variant = await ProductVariant.findOne({ _id: variantId, businessId, productId });
  if (!variant) throw ApiError.notFound('Variant not found');

  if (variant.barcode) { variant.archivedBarcode = variant.barcode; variant.barcode = undefined; } // free the barcode at once
  variant.status = 'archived';
  await variant.save();

  await AuditLog.create({ businessId, userId, action: 'product.variant.archive', entityType: 'ProductVariant', entityId: variant._id });
  return variant;
}

/* --------------------------- POS lookups ----------------------------- */

/**
 * Unified barcode lookup used by the POS scanner - checks products first,
 * then variants, and returns a normalized shape either way so the frontend
 * doesn't need to special-case which one it got.
 * (The returned product carries defaultDiscount, which the POS auto-applies.)
 */
async function lookupByBarcode(businessId, barcode) {
  // SPEED: the three possible matches (product barcode / packet barcode / variant barcode) are searched at the same time,
  // then picked in the same priority order as before - a scan costs one round trip instead of up to four.
  const [product, byUnit, variant] = await Promise.all([
    Product.findOne({ businessId, barcode, status: 'active' }).populate('categoryId', 'name'),
    Product.findOne({ businessId, status: 'active', units: { $elemMatch: { barcode, status: { $ne: 'inactive' } } } }).populate('categoryId', 'name'),
    ProductVariant.findOne({ businessId, barcode, status: 'active' }),
  ]);

  if (product) {
    // Saved before packets existed: the product's own barcode is the supplier PACKET's code -> the till sells / breaks the packet.
    const pu = (product.units || []).find((u) => u.code === 'PKT' && u.status !== 'inactive' && u.factor > 1 && (!u.barcode || u.barcode === barcode));
    return pu ? { type: 'product', product, variant: null, unitId: String(pu._id) } : { type: 'product', product, variant: null };
  }

  // A packet / carton barcode: the till gets the product plus the unit that was scanned (unitId) so it can sell the packet or break it.
  if (byUnit) {
    const u = byUnit.units.find((x) => x.barcode === barcode && x.status !== 'inactive');
    return { type: 'product', product: byUnit, variant: null, unitId: String(u._id) };
  }

  if (variant) {
    const parent = await Product.findOne({ _id: variant.productId, businessId, status: 'active' });
    if (!parent) throw ApiError.notFound('Product not found for this barcode');
    return { type: 'variant', product: parent, variant };
  }

  throw ApiError.notFound('No product found for this barcode', 'BARCODE_NOT_FOUND');
}

/**
 * AUTHORITATIVE barcode check used by every "Add product" window (Products page, Sales page, Quick add, inventory).
 * Always answers 200 with { exists, ... } - never a 404 - and only counts LIVE products, pack units and variants.
 * excludeProductId / excludeVariantId = the record being edited (a barcode is never a duplicate of itself).
 */
async function checkBarcode(businessId, barcode, { excludeProductId, excludeVariantId } = {}) {
  const code = normalizeBarcode(barcode);
  if (!code) return { exists: false, barcode: '' };
  await releaseArchivedBarcodes(businessId, [code]); // self-heal: a deleted product can never keep a barcode blocked
  const owner = await findBarcodeOwner(businessId, code, { excludeProductId, excludeVariantId });
  return owner ? { exists: true, barcode: code, ...owner } : { exists: false, barcode: code };
}

async function lookupBySku(businessId, sku) {
  const product = await Product.findOne({ businessId, sku: sku.toUpperCase(), status: 'active' }).populate('categoryId', 'name');
  if (product) return { type: 'product', product, variant: null };

  const variant = await ProductVariant.findOne({ businessId, sku: sku.toUpperCase(), status: 'active' });
  if (variant) {
    const parent = await Product.findOne({ _id: variant.productId, businessId, status: 'active' });
    if (!parent) throw ApiError.notFound('Product not found for this SKU');
    return { type: 'variant', product: parent, variant };
  }

  throw ApiError.notFound('No product found for this SKU', 'SKU_NOT_FOUND');
}

/** Current stock for a page of products in ONE round trip (shown beside each product in the catalog). Shop floor = branch stock; warehouse stock is added when the business uses warehouses. */
async function stockLevels(businessId, ids, branchId) {
  const mongoose = require('mongoose');
  const oids = (ids || []).filter((x) => mongoose.isValidObjectId(x)).slice(0, 200).map((x) => new mongoose.Types.ObjectId(x));
  const out = {};
  if (!oids.length) return out;
  const bid = new mongoose.Types.ObjectId(String(businessId));
  const match = { businessId: bid, productId: { $in: oids } };
  if (branchId && mongoose.isValidObjectId(branchId)) match.branchId = new mongoose.Types.ObjectId(branchId);
  const [rows, whRows, prods] = await Promise.all([
    BranchInventory.aggregate([{ $match: match }, { $group: { _id: '$productId', quantity: { $sum: { $subtract: ['$quantity', '$reservedQuantity'] } } } }]),
    WarehouseInventory.aggregate([{ $match: { ...match, quantity: { $gt: 0 } } }, { $group: { _id: '$productId', quantity: { $sum: { $subtract: ['$quantity', { $ifNull: ['$reservedQuantity', 0] }] } } } }]).catch(() => []),
    Product.find({ _id: { $in: oids }, businessId }).select('trackInventory lowStockThreshold').lean(),
  ]);
  const shop = new Map(rows.map((r) => [String(r._id), r.quantity]));
  const wh = new Map(whRows.map((r) => [String(r._id), r.quantity]));
  const round = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
  prods.forEach((p) => {
    const id = String(p._id);
    const quantity = round(shop.get(id) || 0);
    const warehouse = round(wh.get(id) || 0);
    const threshold = p.lowStockThreshold == null ? 5 : p.lowStockThreshold;
    out[id] = { tracked: p.trackInventory !== false, quantity, warehouse, threshold, low: p.trackInventory !== false && quantity + warehouse <= threshold, out: p.trackInventory !== false && quantity + warehouse <= 0 };
  });
  return out;
}

module.exports = {
  alertCostAboveSelling,
  variantLabel,
  restoreProduct,
  stockLevels,
  listProducts,
  getProduct,
  createProduct,
  updateProduct,
  archiveProduct,
  addVariant,
  updateVariant,
  archiveVariant,
  lookupByBarcode,
  checkBarcode,
  lookupBySku,
};