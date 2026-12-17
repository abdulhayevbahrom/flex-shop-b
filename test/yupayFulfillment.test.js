import assert from "node:assert/strict";
import test from "node:test";
import { Order } from "../src/models/Order.js";
import { User } from "../src/models/User.js";

process.env.YUPAY_API_KEY = "ypk_paid_test";
process.env.FRAGMENT_API_KEY = "fragment_legacy_test";
const { fulfillPaidOrder } = await import("../src/services/orderFulfillment.service.js");

test("paid Yupay order is not refunded if saving accepted purchase fails", async (t) => {
  const order = {
    _id: "0123456789abcdef01234567", id: "0123456789abcdef01234567",
    provider: "yupay", providerAccount: "merchant-id", type: "telegram_premium", status: "processing",
    recipient: { telegramUsername: "@durov" },
    product: {
      title: "Telegram Premium 3 months", skuId: "premium-three", expectedPriceUsd: "11.99",
      requiredFields: [{ key: "username", required: true, pattern: "^[A-Za-z0-9_]{5,}$" }],
    },
    chargedUzs: 120000, paidAt: new Date(),
  };
  global.fetch = async (url) => new URL(url).pathname.endsWith("/me")
    ? Response.json({ merchant_id: "merchant-id", balance_usd: "100.00", status: "active" })
    : Response.json({
      order_id: "provider-id", merchant_order_id: `flex-${order.id}`,
      status: "paid", price_usd: "11.99",
    }, { status: 201 });
  let writes = 0;
  let customerCredits = 0;
  t.mock.method(Order, "findOneAndUpdate", async () => {
    writes++;
    if (writes === 1) return order;
    throw new Error("MongoDB write failed after provider accepted order");
  });
  t.mock.method(Order, "updateOne", async () => ({ modifiedCount: 1 }));
  t.mock.method(User, "findByIdAndUpdate", async () => { customerCredits++; });
  const result = await fulfillPaidOrder(order.id);
  assert.equal(result.status, "manual_review");
  assert.equal(customerCredits, 0);
  assert.equal(writes, 2);
});

test("legacy Fragment Premium order stays with its original provider", async (t) => {
  const order = {
    _id: "fedcba987654321001234567", id: "fedcba987654321001234567",
    provider: "fragment", type: "telegram_premium", status: "processing",
    recipient: { telegramUsername: "@durov" }, product: { title: "Telegram Premium 3 months", months: 3 },
    chargedUzs: 120000, paidAt: new Date(),
    save: async function () { return this; },
  };
  const calls = [];
  global.fetch = async (url, options) => {
    const path = new URL(url).pathname;
    calls.push(path);
    assert.deepEqual(JSON.parse(options.body), { username: "durov", duration: 3 });
    return Response.json({ ok: true, result: { username: "durov", duration: 3 } });
  };
  let writes = 0;
  t.mock.method(Order, "findOneAndUpdate", async () => {
    writes++;
    return order;
  });
  t.mock.method(User, "findByIdAndUpdate", async () => { throw new Error("customer must not be refunded"); });
  const result = await fulfillPaidOrder(order.id);
  assert.equal(result.provider, "fragment");
  assert.equal(result.status, "completed");
  assert.equal(result.product.skuId, undefined);
  assert.equal(writes, 1);
  assert.ok(calls.every((path) => path.endsWith("/premium/buy")));
});
