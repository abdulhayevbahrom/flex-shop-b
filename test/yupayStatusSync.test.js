import assert from "node:assert/strict";
import test from "node:test";
import { Order } from "../src/models/Order.js";
import { User } from "../src/models/User.js";
import { Transaction } from "../src/models/Transaction.js";

process.env.YUPAY_API_KEY = "ypk_status_test";
const { syncYupayOrderStatus } = await import("../src/services/orderStatusSync.service.js");

const orderId = "0123456789abcdef01234567";
function localOrder() {
  return {
    _id: orderId, id: orderId, provider: "yupay", status: "processing",
    idempotencyKey: "client-key", user: "user-id", chargedUzs: 120000,
    product: { title: "Telegram Premium 3 months" },
  };
}

function mockOrderStore(t, initial) {
  let stored = initial;
  t.mock.method(Order, "updateOne", async () => ({ modifiedCount: 1 }));
  t.mock.method(Order, "findById", async () => stored);
  t.mock.method(Order, "findOneAndUpdate", async (filter, update) => {
    const accepted = typeof filter.status === "string" ? stored.status === filter.status
      : !filter.status?.$in || filter.status.$in.includes(stored.status);
    if (!accepted) return null;
    stored = { ...stored, ...update.$set };
    return stored;
  });
  return () => stored;
}

test("Yupay delivered status completes the local order", async (t) => {
  global.fetch = async () => Response.json({
    merchant_order_id: `flex-${orderId}`, order_id: "provider-id", status: "delivered",
    price_usd: "11.99", refunded_usd: "0.00", delivered_at: "2026-12-16T10:00:00Z",
  });
  const stored = mockOrderStore(t, localOrder());
  const result = await syncYupayOrderStatus(stored());
  assert.equal(result.status, "completed");
  assert.equal(result.providerOrderId, "provider-id");
  assert.equal(result.providerReferenceId, `flex-${orderId}`);
  assert.ok(result.completedAt instanceof Date);
});

test("Yupay failed order waits for full refund and credits customer once", async (t) => {
  let refundedUsd = "3.00";
  global.fetch = async () => Response.json({
    merchant_order_id: `flex-${orderId}`, order_id: "provider-id", status: "failed",
    failure_reason: "fulfillment_failed", price_usd: "11.99", refunded_usd: refundedUsd,
  });
  const stored = mockOrderStore(t, localOrder());
  let user = { balanceUzs: 0, yupayRefunds: [] };
  let credits = 0;
  let transactions = 0;
  t.mock.method(User, "findOneAndUpdate", async (filter, pipeline, options) => {
    assert.equal(filter["yupayRefunds.orderKey"].$ne, orderId);
    assert.equal(pipeline[0].$set.balanceUzs.$add[1], 120000);
    assert.equal(options.updatePipeline, true);
    if (user.yupayRefunds.some((item) => item.orderKey === orderId)) return null;
    credits++;
    user = { balanceUzs: 120000, yupayRefunds: [{
      orderKey: orderId, amountUzs: 120000, balanceBeforeUzs: 0, balanceAfterUzs: 120000,
    }] };
    return user;
  });
  t.mock.method(User, "findById", async () => user);
  t.mock.method(Transaction, "updateOne", async (_filter, update) => {
    transactions++;
    assert.equal(update.$setOnInsert.sourceKey, `yupay-refund:${orderId}`);
  });

  const partial = await syncYupayOrderStatus(stored());
  assert.equal(partial.status, "manual_review");
  assert.equal(credits, 0);

  refundedUsd = "11.99";
  const full = await syncYupayOrderStatus(stored());
  assert.equal(full.status, "refunded");
  await syncYupayOrderStatus(stored());
  assert.equal(credits, 1);
  assert.equal(transactions, 1);
});

test("Yupay refund resumes after ledger write fails without crediting twice", async (t) => {
  global.fetch = async () => Response.json({
    merchant_order_id: `flex-${orderId}`, order_id: "provider-id", status: "failed",
    failure_reason: "fulfillment_failed_refunded", price_usd: "11.99", refunded_usd: "11.99",
  });
  const stored = mockOrderStore(t, localOrder());
  let user = { balanceUzs: 0, yupayRefunds: [] };
  let credits = 0;
  let ledgerAttempts = 0;
  t.mock.method(User, "findOneAndUpdate", async () => {
    if (user.yupayRefunds.length) return null;
    credits++;
    user = { balanceUzs: 120000, yupayRefunds: [{
      orderKey: orderId, amountUzs: 120000, balanceBeforeUzs: 0, balanceAfterUzs: 120000,
    }] };
    return user;
  });
  t.mock.method(User, "findById", async () => user);
  t.mock.method(Transaction, "updateOne", async () => {
    ledgerAttempts++;
    if (ledgerAttempts === 1) throw new Error("temporary database failure");
  });
  await assert.rejects(syncYupayOrderStatus(stored()), /temporary database failure/);
  assert.equal(stored().status, "refunding");
  assert.equal(credits, 1);
  global.fetch = async () => { throw new Error("provider temporarily unavailable"); };
  const recovered = await syncYupayOrderStatus(stored());
  assert.equal(recovered.status, "refunded");
  assert.equal(credits, 1);
  assert.equal(ledgerAttempts, 2);
});

test("interrupted Yupay submission retries with the same merchant order ID", async (t) => {
  const calls = [];
  global.fetch = async (url, options) => {
    const path = new URL(url).pathname;
    calls.push({ path, body: options.body && JSON.parse(options.body) });
    if (path.endsWith("/me")) return Response.json({ merchant_id: "merchant-id", status: "active", balance_usd: "100.00" });
    if (options.method === "POST") return Response.json({
      order_id: "provider-id", merchant_order_id: `flex-${orderId}`, status: "paid", price_usd: "11.99",
    }, { status: 201 });
    return Response.json({ code: "order_not_found", detail: "not found" }, { status: 404 });
  };
  const stored = mockOrderStore(t, {
    ...localOrder(), status: "created", providerAccount: "merchant-id",
    providerSubmitStartedAt: new Date(Date.now() - 61_000),
    recipient: { telegramUsername: "@durov" },
    product: {
      skuId: "premium-three", expectedPriceUsd: "11.99",
      requiredFields: [{ key: "username", required: true }],
    },
  });
  const result = await syncYupayOrderStatus(stored());
  assert.equal(result.status, "processing");
  assert.equal(result.providerOrderId, "provider-id");
  assert.deepEqual(calls.find((call) => call.path.endsWith("/orders") && call.body).body, {
    sku_id: "premium-three", merchant_order_id: `flex-${orderId}`,
    expected_price: "11.99", fulfillment_data: { username: "durov" },
  });
});

test("definite Yupay rejection resumes a local refund without contacting provider", async (t) => {
  global.fetch = async () => { throw new Error("provider must not be contacted"); };
  const stored = mockOrderStore(t, {
    ...localOrder(), status: "refunding",
    providerPayload: { localReject: true, failure_reason: "insufficient_deposit" },
  });
  const marker = { orderKey: orderId, amountUzs: 120000, balanceBeforeUzs: 0, balanceAfterUzs: 120000 };
  t.mock.method(User, "findOneAndUpdate", async () => null);
  t.mock.method(User, "findById", async () => ({ balanceUzs: 120000, yupayRefunds: [marker] }));
  let ledgerWrites = 0;
  t.mock.method(Transaction, "updateOne", async () => { ledgerWrites++; });
  const result = await syncYupayOrderStatus(stored());
  assert.equal(result.status, "refunded");
  assert.equal(ledgerWrites, 1);
});
