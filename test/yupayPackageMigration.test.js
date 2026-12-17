import assert from "node:assert/strict";
import test from "node:test";
process.env.YUPAY_API_KEY = "ypk_test_only";
const { Package } = await import("../src/models/Package.js");
const { syncYupayPremiumPackages } = await import("../src/controllers/adminPackage.controller.js");
const { getProducts } = await import("../src/controllers/product.controller.js");

test("Yupay catalog migrates configured Fragment Premium packages without changing retail settings", async () => {
  const originalUpdateOne = Package.updateOne;
  const updates = [];
  Package.updateOne = async (...args) => { updates.push(args); };
  try {
    const catalog = await syncYupayPremiumPackages([{
      months: 3, skuId: "sku-premium-3", skuCode: "PREMIUM_3",
      priceUsd: 12.5, requiredFields: [{ name: "username" }],
    }]);
    assert.equal(catalog[0].providerProductId, "premium_3");
    assert.deepEqual(updates[0][0], {
      type: "telegram_premium", providerProductId: "premium_3",
      provider: { $in: ["fragment", "yupay"] },
    });
    assert.equal(updates[0][1].$set.provider, "yupay");
    assert.equal(updates[0][1].$set["metadata.skuId"], "sku-premium-3");
    assert.equal(updates[0][1].$set.providerPriceUsd, 12.5);
    assert.equal("retailPriceUzs" in updates[0][1].$set, false);
    assert.equal("visible" in updates[0][1].$set, false);
    assert.equal("sortOrder" in updates[0][1].$set, false);
  } finally {
    Package.updateOne = originalUpdateOne;
  }
});

test("storefront exposes manual 1-month and available Yupay Premium packages", async () => {
  const originalFind = Package.find;
  const originalUpdateOne = Package.updateOne;
  const originalFetch = global.fetch;
  global.fetch = async () => Response.json({ brands: [{
    slug: "telegram-premium", name: "Telegram Premium", products: [{
      slug: "telegram-premium", name: "Telegram Premium",
      required_fields: [{ key: "username", required: true }],
      skus: [{ sku_id: "sku-premium-6", sku_code: "premium-6m", name: "6 months", kind: "fixed", price_usd: "12.00" }],
    }],
  }] });
  Package.find = () => ({ sort: async () => [
    { type: "pubg_uc", provider: "lootbar", providerProductId: "pubg-60", providerCategoryId: "pubg", name: "60 UC", retailPriceUzs: 15000 },
    { type: "telegram_premium", provider: "fragment", metadata: { months: 3 }, name: "Old", retailPriceUzs: 80000 },
    { type: "telegram_premium", provider: "manual", providerProductId: "manual_premium_1", metadata: { months: 1 }, name: "Telegram Premium 1 oy", retailPriceUzs: 48000 },
    { type: "telegram_premium", provider: "yupay", metadata: { months: 6, skuId: "sku-premium-6" }, name: "New", retailPriceUzs: 120000 },
    { type: "telegram_premium", provider: "yupay", metadata: { months: 12, skuId: "sold-out" }, name: "Unavailable", retailPriceUzs: 200000 },
  ] });
  Package.updateOne = async (filter, update, options) => {
    assert.equal(filter.providerProductId, "manual_premium_1");
    assert.equal(update.$setOnInsert.retailPriceUzs, 48000);
    assert.equal(options.upsert, true);
  };
  try {
    let body;
    await getProducts({}, { status: () => ({ json: (value) => { body = value; } }) });
    assert.deepEqual(body.products.telegramPremium, [{ months: 1, name: "Telegram Premium 1 oy", priceUzs: 48000, manual: true }, { months: 6, name: "New", priceUzs: 120000 }]);
    assert.deepEqual(body.products.pubg.offers, [{ id: "pubg-60", name: "60 UC", priceUzs: 15000 }]);
  } finally {
    Package.find = originalFind;
    Package.updateOne = originalUpdateOne;
    global.fetch = originalFetch;
  }
});
