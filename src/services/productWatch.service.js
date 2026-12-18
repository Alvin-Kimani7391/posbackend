/**
 * Product watch: tells the owner about products that look WRONG.
 *
 *  SUSPICIOUS STOCK  on-hand below zero, or above the limit (default 10,000; the owner can change it).
 *                    Shop stock and warehouse stock are both checked. Archived and non-stock products are ignored.
 *  ABNORMAL PRICES   cost price above selling price, a zero selling price on a stock item, or a selling price more than
 *                    N times the cost (default 10; the owner can change it). Variants are checked too.
 *
 * Delivery: in-app notification to owner / admin / manager (free, on by default, alertPrefs.*) and an optional text to the
 * owner (opt-in, uses SMS credits, smsAlerts.*). Safe to run often: an in-app alert is only created when the list of
 * flagged products CHANGED since the last alert (or once a week while it stays the same), and every SMS has a dedupe key.
 */
const crypto = require('crypto');
const Business = require('../models/Business');
const Product = require('../models/Product');
const ProductVariant = require('../models/ProductVariant');
const BranchInventory = require('../models/BranchInventory');
const WarehouseInventory = require('../models/WarehouseInventory');
const Notification = require('../models/Notification');
const { getBusinessContext } = require('../utils/businessContext');
const notificationService = require('./notification.service');
const smsAlerts = require('./sms/alerts.service');

const DEFAULT_STOCK_MAX = 10000;
const DEFAULT_MARKUP = 10;
const LIST_LIMIT = 2000;
const REPEAT_AFTER_MS = 7 * 86400000;
const asciiOnly = (s) => String(s || '').replace(/[^\x20-\x7E]/g, '').trim();
const num = (n) => Number(n).toLocaleString('en-KE', { maximumFractionDigits: 3 });

async function readPrefs(businessId) {
  const b = await Business.findById(businessId).select('alertPrefs status subscriptionStatus').lean();
  if (!b) return null;
  const a = b.alertPrefs || {};
  return {
    business: b,
    stockNotify: a.suspiciousStockNotify !== false,
    priceNotify: a.abnormalPriceNotify !== false,
    stockMax: Number(a.suspiciousStockMax) > 0 ? Number(a.suspiciousStockMax) : DEFAULT_STOCK_MAX,
    markup: Number(a.abnormalMarkupTimes) > 1 ? Number(a.abnormalMarkupTimes) : DEFAULT_MARKUP,
  };
}

/** Products whose stock is below zero or above `max`. Returns [{ productId, name, quantity, where, reason }]. */
async function findSuspiciousStock(businessId, max) {
  const q = { businessId, $or: [{ quantity: { $lt: 0 } }, { quantity: { $gt: max } }] };
  const [shop, wh] = await Promise.all([
    BranchInventory.find(q).select('productId quantity').limit(LIST_LIMIT).lean(),
    WarehouseInventory.find(q).select('productId quantity').limit(LIST_LIMIT).lean(),
  ]);
  const rows = [...shop.map((r) => ({ ...r, where: 'shop' })), ...wh.map((r) => ({ ...r, where: 'warehouse' }))];
  if (!rows.length) return [];
  const prods = await Product.find({ businessId, _id: { $in: [...new Set(rows.map((r) => String(r.productId)))] }, status: { $ne: 'archived' }, trackInventory: true }).select('name').lean();
  const nameOf = new Map(prods.map((p) => [String(p._id), p.name]));
  const items = [];
  for (const r of rows) {
    const name = nameOf.get(String(r.productId));
    if (!name) continue;
    items.push({ productId: r.productId, name, quantity: r.quantity, where: r.where, reason: r.quantity < 0 ? 'NEGATIVE' : 'TOO_HIGH' });
  }
  // negative first (most negative first), then the biggest quantities
  items.sort((a, b) => (a.reason === b.reason ? (a.reason === 'NEGATIVE' ? a.quantity - b.quantity : b.quantity - a.quantity) : a.reason === 'NEGATIVE' ? -1 : 1));
  return items;
}

function priceReason(cost, selling, trackInventory, markup) {
  if (selling == null || cost == null) return null;
  if (cost > 0 && cost > selling) return 'COST_ABOVE';
  if (selling <= 0 && trackInventory) return 'ZERO_PRICE';
  if (cost > 0 && selling > cost * markup) return 'HIGH_MARKUP';
  return null;
}

/** Products / variants with abnormal prices. Returns [{ productId, name, variantName?, costPrice, sellingPrice, reason }] (cents). */
async function findAbnormalPrices(businessId, markup) {
  const odd = [
    { $expr: { $and: [{ $gt: ['$costPrice', 0] }, { $gt: ['$costPrice', '$sellingPrice'] }] } },
    { $expr: { $and: [{ $gt: ['$costPrice', 0] }, { $gt: ['$sellingPrice', { $multiply: ['$costPrice', markup] }] }] } },
  ];
  const [prods, vars] = await Promise.all([
    Product.find({
      businessId, status: { $ne: 'archived' }, productType: { $ne: 'service' }, hasVariants: { $ne: true },
      $or: [...odd, { trackInventory: true, sellingPrice: { $lte: 0 } }],
    }).select('name costPrice sellingPrice trackInventory').limit(LIST_LIMIT).lean(),
    ProductVariant.find({ businessId, status: 'active', $or: [...odd, { sellingPrice: { $lte: 0 } }] }).select('productId sku attributes costPrice sellingPrice').limit(LIST_LIMIT).lean(),
  ]);
  const items = [];
  for (const p of prods) {
    const reason = priceReason(p.costPrice, p.sellingPrice, p.trackInventory !== false, markup);
    if (reason) items.push({ productId: p._id, name: p.name, costPrice: p.costPrice, sellingPrice: p.sellingPrice, reason });
  }
  if (vars.length) {
    const parents = await Product.find({ businessId, _id: { $in: [...new Set(vars.map((v) => String(v.productId)))] }, status: { $ne: 'archived' }, productType: { $ne: 'service' } }).select('name trackInventory').lean();
    const parentOf = new Map(parents.map((p) => [String(p._id), p]));
    for (const v of vars) {
      const parent = parentOf.get(String(v.productId));
      if (!parent) continue;
      const reason = priceReason(v.costPrice, v.sellingPrice, parent.trackInventory !== false, markup);
      if (!reason) continue;
      const attrs = Array.isArray(v.attributes) ? [] : Object.values(v.attributes || {});
      items.push({ productId: parent._id, name: parent.name, variantName: attrs.filter(Boolean).join(' / ') || v.sku, costPrice: v.costPrice, sellingPrice: v.sellingPrice, reason });
    }
  }
  const order = { COST_ABOVE: 0, ZERO_PRICE: 1, HIGH_MARKUP: 2 };
  items.sort((a, b) => order[a.reason] - order[b.reason]);
  return items;
}

const signatureOf = (parts) => crypto.createHash('sha1').update([...parts].sort().join('|')).digest('hex');

/** Create the in-app alert unless the same list was already reported in the last 7 days. */
async function notifyOnce(businessId, payload, signature) {
  const recent = await Notification.exists({ businessId, type: payload.type, 'data.signature': signature, createdAt: { $gte: new Date(Date.now() - REPEAT_AFTER_MS) } });
  if (recent) return { notified: false, reason: 'UNCHANGED' };
  const made = await notificationService.notifyManagement(businessId, { ...payload, data: { ...payload.data, signature } });
  return { notified: made.length > 0 };
}

const STOCK_WORDS = { NEGATIVE: 'below zero', TOO_HIGH: 'unusually high' };
const PRICE_WORDS = { COST_ABOVE: 'with cost above selling price', ZERO_PRICE: 'with a zero selling price', HIGH_MARKUP: 'with selling price far above cost' };

async function runForBusiness(businessId, { manual = false } = {}) {
  const prefs = await readPrefs(businessId);
  const result = { stock: { count: 0 }, price: { count: 0 } };
  if (!prefs || prefs.business.status !== 'active' || ['suspended', 'cancelled'].includes(prefs.business.subscriptionStatus)) return result;
  const ctx = await getBusinessContext(businessId);
  const cfg = smsAlerts.effective(await Business.findById(businessId).select('smsAlerts'));
  const wantStock = prefs.stockNotify || cfg.suspiciousStock.enabled;
  const wantPrice = prefs.priceNotify || cfg.abnormalPrice.enabled;

  if (wantStock) {
    try {
      const items = await findSuspiciousStock(businessId, prefs.stockMax);
      const neg = items.filter((i) => i.reason === 'NEGATIVE').length;
      result.stock = { count: items.length, negative: neg, tooHigh: items.length - neg, max: prefs.stockMax };
      if (items.length) {
        const shown = items.slice(0, 4).map((i) => `${i.name} (${num(i.quantity)}${i.where === 'warehouse' ? ', warehouse' : ''})`).join('; ');
        const sentence = `${neg ? `${neg} below zero` : ''}${neg && items.length - neg ? ' and ' : ''}${items.length - neg ? `${items.length - neg} above ${num(prefs.stockMax)}` : ''}`;
        if (prefs.stockNotify) {
          result.stock.inApp = await notifyOnce(businessId, {
            type: 'SUSPICIOUS_STOCK',
            title: `${items.length} product${items.length === 1 ? ' has' : 's have'} suspicious stock`,
            message: `Stock looks wrong on ${items.length} product${items.length === 1 ? '' : 's'}: ${sentence}. ${shown}${items.length > 4 ? ` (+${items.length - 4} more)` : ''}. Check Inventory and stock movements.`,
            entityType: 'Product',
            data: { link: 'inventory.html', max: prefs.stockMax, negative: neg, tooHigh: items.length - neg, items: items.slice(0, 50).map((i) => ({ productId: i.productId, name: i.name, quantity: i.quantity, where: i.where, reason: i.reason, why: STOCK_WORDS[i.reason] })) },
          }, signatureOf(items.map((i) => `${i.productId}:${i.where}:${i.reason}`)));
        }
        result.stock.sms = await smsAlerts.sendProductWatchDigest(businessId, 'suspiciousStock', {
          count: items.length, max: prefs.stockMax, top: items.slice(0, 3).map((i) => ({ short: `${String(i.name).slice(0, 18)} (${num(i.quantity)})` })),
        }, { manual });
      }
    } catch (e) { console.error('[product watch] stock failed', String(businessId), e.message); result.stock.error = e.message; }
  }

  if (wantPrice) {
    try {
      const items = await findAbnormalPrices(businessId, prefs.markup);
      result.price = { count: items.length, markup: prefs.markup };
      if (items.length) {
        const label = (i) => (i.variantName ? `${i.name} (${i.variantName})` : i.name);
        const shown = items.slice(0, 3).map((i) => `${label(i)}: cost ${ctx.fmt(i.costPrice)}, selling ${ctx.fmt(i.sellingPrice)}`).join('; ');
        const kinds = ['COST_ABOVE', 'ZERO_PRICE', 'HIGH_MARKUP'].map((k) => [k, items.filter((i) => i.reason === k).length]).filter(([, n]) => n);
        const sentence = kinds.map(([k, n]) => `${n} ${PRICE_WORDS[k]}`).join(', ');
        if (prefs.priceNotify) {
          result.price.inApp = await notifyOnce(businessId, {
            type: 'ABNORMAL_PRICE',
            title: `${items.length} product${items.length === 1 ? ' has an' : 's have'} abnormal price${items.length === 1 ? '' : 's'}`,
            message: `${sentence}. ${shown}${items.length > 3 ? ` (+${items.length - 3} more)` : ''}. Check these in Products.`,
            entityType: 'Product',
            data: { link: 'products.html', markup: prefs.markup, currency: ctx.currency, items: items.slice(0, 50).map((i) => ({ productId: i.productId, name: i.name, variantName: i.variantName, costPrice: i.costPrice, sellingPrice: i.sellingPrice, reason: i.reason, why: PRICE_WORDS[i.reason] })) },
          }, signatureOf(items.map((i) => `${i.productId}:${i.variantName || ''}:${i.reason}`)));
        }
        result.price.sms = await smsAlerts.sendProductWatchDigest(businessId, 'abnormalPrice', {
          count: items.length, top: items.slice(0, 3).map((i) => ({ short: `${String(label(i)).slice(0, 16)} (${Math.round(i.costPrice / 100)}/${Math.round(i.sellingPrice / 100)})` })),
        }, { manual });
      }
    } catch (e) { console.error('[product watch] price failed', String(businessId), e.message); result.price.error = e.message; }
  }
  return result;
}

/** Every active business. Each one is isolated: one failing business never stops the rest. */
async function runAll() {
  const cursor = Business.find({ status: 'active', subscriptionStatus: { $nin: ['suspended', 'cancelled'] } }).select('_id').lean().cursor();
  let n = 0;
  for await (const b of cursor) {
    try { await runForBusiness(b._id); n += 1; } catch (e) { console.error('[product watch] business failed', String(b._id), e.message); }
  }
  return n;
}

module.exports = { findSuspiciousStock, findAbnormalPrices, runForBusiness, runAll, DEFAULT_STOCK_MAX, DEFAULT_MARKUP };
