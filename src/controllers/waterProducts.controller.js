const catchAsync = require('../utils/catchAsync');
const { sendSuccess } = require('../utils/ApiResponse');
const svc = require('../services/water/product.service');
const h = (status, message, fn) => catchAsync(async (req, res) => sendSuccess(res, status, message, await fn(req)));
const b = (r) => r.businessId; const u = (r) => r.user;
module.exports = {
  listProducts: h(200, 'Products fetched', async (r) => svc.listProducts(b(r), u(r), r.query)),
  createProduct: h(201, 'Product created', async (r) => ({ product: await svc.createProduct(b(r), u(r), r.body) })),
  getProduct: h(200, 'Product fetched', async (r) => svc.getProduct(b(r), u(r), r.params.id)),
  updateProduct: h(200, 'Product updated', async (r) => ({ product: await svc.updateProduct(b(r), u(r), r.params.id, r.body) })),
  createRecipe: h(201, 'Recipe draft created', async (r) => ({ recipe: await svc.createRecipe(b(r), u(r), r.params.id, r.body) })),
  updateRecipe: h(200, 'Recipe updated', async (r) => ({ recipe: await svc.updateRecipe(b(r), u(r), r.params.id, r.params.recipeId, r.body) })),
  discardRecipe: h(200, 'Recipe draft discarded', async (r) => svc.discardRecipe(b(r), u(r), r.params.id, r.params.recipeId)),
  activateRecipe: h(200, 'Recipe activated', async (r) => ({ recipe: await svc.activateRecipe(b(r), u(r), r.params.id, r.params.recipeId) })),
  requirements: h(200, 'Requirements calculated', async (r) => svc.estimate(b(r), u(r), r.params.id, r.query, false)),
  estimate: h(200, 'Cost estimate calculated', async (r) => svc.estimate(b(r), u(r), r.params.id, r.query, true)),
  compare: h(200, 'Recipe versions compared', async (r) => svc.compare(b(r), u(r), r.params.id, r.query.a, r.query.b)),
};
