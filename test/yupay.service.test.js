import assert from "node:assert/strict";
import test from "node:test";

process.env.YUPAY_API_KEY = "ypk_test_only";

const premiumCatalog = {
  brands: [{
    slug: "telegram-premium", name: "Telegram Premium",
    products: [{
      slug: "telegram-premium", name: "Telegram Premium",
      required_fields: [{ key: "telegram_username", required: true, pattern: "^[A-Za-z0-9_]{5,}$" }],
      skus: [
        { sku_id: "premium-three", sku_code: "telegram-premium-3m", name: "3 months", kind: "fixed", price_usd: "11.99", stock: null },
        { sku_id: "premium-six", sku_code: "telegram-premium-6m", name: "6 months", kind: "fixed", price_usd: "17.99", stock: null },
        { sku_id: "sold-out", sku_code: "telegram-premium-12m", name: "12 months", kind: "fixed", price_usd: "30.00", stock: 0 },
      ],
    }],
  }],
};

test("Yupay Premium uses live catalog fields and stable merchant order ID", async () => {
  const calls = [];
  global.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    calls.push({ path, method: options.method, headers: options.headers, body: options.body && JSON.parse(options.body) });
    if (path.endsWith("/catalog")) return Response.json(premiumCatalog);
    if (path.endsWith("/validate/player")) return Response.json({ status: "valid", name: "Pavel" });
    if (path.endsWith("/orders")) return Response.json({ order_id: "provider-id", merchant_order_id: "flex-0123456789abcdef01234567", status: "paid" }, { status: 201 });
    return Response.json({ balance_usd: "0.00", merchant_id: "test", status: "active", title: "Test" });
  };
  const service = await import(`../src/services/yupay.service.js?catalog=${Date.now()}`);
  const { plans } = await service.getYupayPremiumPlans();
  assert.deepEqual(plans.map(({ months, skuId, priceUsd }) => ({ months, skuId, priceUsd })), [
    { months: 3, skuId: "premium-three", priceUsd: "11.99" },
    { months: 6, skuId: "premium-six", priceUsd: "17.99" },
  ]);
  assert.deepEqual(await service.verifyYupayTelegramUser("@durov"), { username: "@durov", name: "Pavel", verified: true });
  const order = await service.createYupayPremiumOrder({ username: "@durov", plan: plans[0], key: "0123456789abcdef01234567" });
  assert.equal(order.order.status, "processing");
  assert.deepEqual(calls.find((call) => call.path.endsWith("/orders")).body, {
    sku_id: "premium-three", merchant_order_id: "flex-0123456789abcdef01234567",
    expected_price: "11.99", fulfillment_data: { telegram_username: "durov" },
  });
  assert.ok(calls.every((call) => call.headers.Authorization === "Bearer ypk_test_only"));
});

test("Yupay unsupported Telegram checker does not claim a verified account", async () => {
  global.fetch = async (url) => new URL(url).pathname.endsWith("/catalog")
    ? Response.json(premiumCatalog) : Response.json({ status: "unsupported", name: null });
  const service = await import(`../src/services/yupay.service.js?unsupported=${Date.now()}`);
  assert.deepEqual(await service.verifyYupayTelegramUser("@durov"), { username: "@durov", name: "", verified: false });
});

test("Yupay keeps uncertain order outcomes for reconciliation", async () => {
  const service = await import(`../src/services/yupay.service.js?errors=${Date.now()}`);
  const plan = { skuId: "premium-three", priceUsd: "11.99", requiredFields: premiumCatalog.brands[0].products[0].required_fields };
  global.fetch = async () => Response.json({ code: "server_error", detail: "late response" }, { status: 502 });
  await assert.rejects(service.createYupayPremiumOrder({ username: "@durov", plan, key: "0123456789abcdef01234567" }),
    (error) => error.details?.outcomeUnknown === true);
  global.fetch = async () => Response.json({ code: "price_changed", detail: "price changed" }, { status: 422 });
  await assert.rejects(service.createYupayPremiumOrder({ username: "@durov", plan, key: "0123456789abcdef01234567" }),
    (error) => error.code === "price_changed" && !error.details?.outcomeUnknown);
  global.fetch = async () => Response.json({ code: "insufficient_deposit", detail: "deposit too low" }, { status: 409 });
  await assert.rejects(service.createYupayPremiumOrder({ username: "@durov", plan, key: "0123456789abcdef01234567" }),
    (error) => error.code === "insufficient_deposit" && !error.details?.outcomeUnknown);
  global.fetch = async () => { throw new TypeError("network down"); };
  await assert.rejects(service.createYupayPremiumOrder({ username: "@durov", plan, key: "0123456789abcdef01234567" }),
    (error) => error.code === "YUPAY_NETWORK_ERROR" && error.details?.outcomeUnknown === true);
});
