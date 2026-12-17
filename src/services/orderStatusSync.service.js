import { Order } from "../models/Order.js";
import { Transaction } from "../models/Transaction.js";
import { User } from "../models/User.js";
import { getProviderOrder, mapLootbarState } from "./lootbar.service.js";
import { createYupayPremiumOrder, getYupayOrder, getYupayProfile } from "./yupay.service.js";

async function refundTerminalOrder(order, status, provider) {
  const reason = provider?.data?.message || provider?.data?.msg || `Lootbar order ${status}`;
  const previous = await Order.findOneAndUpdate(
    { _id: order._id, status: { $in: ["created", "processing", "partial"] } },
    { $set: { status: "refunded", refundedAt: new Date(), failureReason: reason, providerPayload: provider } },
    { returnDocument: "before" },
  );
  if (!previous) return order;
  const amount = previous.paymentAmountUzs ?? previous.chargedUzs;
  const user = await User.findByIdAndUpdate(previous.user, { $inc: { balanceUzs: amount } }, { returnDocument: "after" });
  await Transaction.create({
    user: previous.user,
    type: "refund",
    amountUzs: amount,
    balanceBeforeUzs: user.balanceUzs - amount,
    balanceAfterUzs: user.balanceUzs,
    order: previous._id,
    note: `Lootbar status sync refund: ${previous.product.title}`,
    sourceKey: `lootbar-sync-refund:${previous.id}`,
  });
  order.status = "refunded";
  order.refundedAt = new Date();
  order.failureReason = reason;
  order.providerPayload = provider;
  return order;
}

export async function syncLootbarOrderStatus(order) {
  if (order.provider !== "lootbar" || !["created", "processing", "partial"].includes(order.status)) return order;
  const referenceId = order.providerReferenceId || order.idempotencyKey;
  if (!referenceId) return order;
  const provider = await getProviderOrder(referenceId);
  const state = provider.data?.state ?? provider.order?.state;
  if (state === undefined || state === null) return order;
  const nextStatus = mapLootbarState(state);
  if (["failed", "cancelled"].includes(nextStatus)) return refundTerminalOrder(order, nextStatus, provider);
  order.status = nextStatus;
  order.providerPayload = provider;
  if (nextStatus === "completed" && !order.completedAt) order.completedAt = new Date();
  await order.save();
  return order;
}

const activeYupayStatuses = ["created", "processing", "partial", "manual_review", "refunding"];
const unclaimedYupayStatuses = activeYupayStatuses.filter((status) => status !== "refunding");

function yupayFullyRefunded(provider) {
  const charged = Number(provider?.price_usd);
  const refunded = Number(provider?.refunded_usd);
  return Number.isFinite(charged) && charged > 0 && Number.isFinite(refunded)
    && refunded + 0.005 >= charged;
}

export async function refundYupayOrder(order, provider) {
  const reason = provider.failure_reason || "Yupay order failed and was refunded";
  // Claim the order first. A crash leaves it in "refunding", which the worker
  // picks up again. Other status checks cannot overwrite the refund in flight.
  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, provider: "yupay", status: { $in: activeYupayStatuses } },
    { $set: { status: "refunding", failureReason: reason, providerPayload: provider,
      ...(provider.price_usd ? { costUsd: provider.price_usd } : {}) } },
    { returnDocument: "after" },
  );
  if (!claimed) return Order.findById(order._id);
  const amount = claimed.paymentAmountUzs ?? claimed.chargedUzs;
  const balance = { $ifNull: ["$balanceUzs", 0] };
  // The balance credit and its marker live in the same User document, so a
  // retry cannot credit twice even when MongoDB is running without a replica set.
  const credited = await User.findOneAndUpdate(
    { _id: claimed.user, "yupayRefunds.orderKey": { $ne: claimed.id } },
    [{ $set: {
      balanceUzs: { $add: [balance, amount] },
      yupayRefunds: { $concatArrays: [
        { $ifNull: ["$yupayRefunds", []] },
        [{ orderKey: claimed.id, amountUzs: amount,
          balanceBeforeUzs: balance, balanceAfterUzs: { $add: [balance, amount] } }],
      ] },
    } }],
    { returnDocument: "after", updatePipeline: true },
  );
  const user = credited ?? await User.findById(claimed.user);
  const marker = user?.yupayRefunds?.find((item) => item.orderKey === claimed.id);
  if (!marker) throw new Error(`Missing Yupay refund marker for order ${claimed.id}`);
  const sourceKey = `yupay-refund:${claimed.id}`;
  try {
    await Transaction.updateOne({ sourceKey }, { $setOnInsert: {
      user: claimed.user,
      type: "refund",
      amountUzs: marker.amountUzs,
      balanceBeforeUzs: marker.balanceBeforeUzs,
      balanceAfterUzs: marker.balanceAfterUzs,
      order: claimed._id,
      note: `Yupay refund: ${claimed.product.title}`,
      sourceKey,
    } }, { upsert: true });
  } catch (error) {
    if (error?.code !== 11000) throw error;
  }
  return (await Order.findOneAndUpdate(
    { _id: claimed._id, provider: "yupay", status: "refunding" },
    { $set: { status: "refunded", refundedAt: new Date(), failureReason: reason, providerPayload: provider } },
    { returnDocument: "after" },
  )) ?? Order.findById(claimed._id);
}

async function retryUnknownYupayOrder(order) {
  if (!order.product?.skuId || !order.product?.expectedPriceUsd || !order.product?.requiredFields) return order;
  const profile = await getYupayProfile();
  if (String(profile.merchant_id) !== String(order.providerAccount)) {
    return (await Order.findOneAndUpdate(
      { _id: order._id, provider: "yupay", status: { $in: ["created", "processing", "manual_review"] } },
      { $set: { status: "manual_review", failureReason: "Yupay account changed; manual reconciliation needed" } },
      { returnDocument: "after" },
    )) ?? order;
  }
  let provider;
  try {
    provider = await createYupayPremiumOrder({
      username: order.recipient.telegramUsername,
      plan: {
        skuId: order.product.skuId,
        priceUsd: order.product.expectedPriceUsd,
        requiredFields: order.product.requiredFields,
      },
      key: order.id,
    });
  } catch (error) {
    if (error.details?.outcomeUnknown) return order;
    return refundYupayOrder(order, {
      localReject: true,
      failure_reason: error.message,
      error: { code: error.code, statusCode: error.statusCode },
    });
  }
  return (await Order.findOneAndUpdate(
    { _id: order._id, provider: "yupay", status: { $in: ["created", "processing", "manual_review"] },
      providerOrderId: { $in: [null, ""] } },
    { $set: {
      providerOrderId: provider.order.id,
      providerReferenceId: provider.order.reference_id,
      status: provider.order.status,
      providerPayload: provider,
      failureReason: "",
      ...(provider.response?.price_usd ? { costUsd: provider.response.price_usd } : {}),
      ...(provider.order.status === "completed" ? { completedAt: new Date() } : {}),
    } },
    { returnDocument: "after" },
  )) ?? Order.findById(order._id);
}

export async function syncYupayOrderStatus(order) {
  if (order.provider !== "yupay" || !activeYupayStatuses.includes(order.status)) return order;
  const merchantOrderId = order.providerReferenceId || `flex-${order.id}`;
  await Order.updateOne(
    { _id: order._id, provider: "yupay", status: { $in: activeYupayStatuses } },
    { $set: { providerCheckedAt: new Date() } },
  );
  if (order.status === "refunding" && (order.providerPayload?.localReject === true
    || (order.providerPayload?.status === "failed" && yupayFullyRefunded(order.providerPayload)))) {
    return refundYupayOrder(order, order.providerPayload);
  }
  let provider;
  try {
    provider = await getYupayOrder(merchantOrderId);
  } catch (error) {
    // Only retry after the first submission has started. The same merchant ID
    // and body are idempotent even if the first request reached Yupay.
    if (error.statusCode === 404 && !order.providerOrderId) {
      const ageMs = Date.now() - new Date(order.providerSubmitStartedAt ?? 0).getTime();
      if (order.status === "manual_review" || (order.providerSubmitStartedAt && ageMs >= 60_000)) {
        return retryUnknownYupayOrder(order);
      }
      return order;
    }
    if (error.statusCode === 404 && order.status === "refunding") return order;
    throw error;
  }
  if (order.status === "refunding" && provider.status !== "failed") return order;
  let nextStatus = order.status;
  let failureReason = order.failureReason ?? "";
  let completedAt;
  if (provider.status === "delivered") {
    nextStatus = "completed";
    completedAt = provider.delivered_at ? new Date(provider.delivered_at) : new Date();
    failureReason = "";
  } else if (provider.status === "failed") {
    if (yupayFullyRefunded(provider)) return refundYupayOrder(order, provider);
    nextStatus = "manual_review";
    failureReason = provider.failure_reason || "Yupay order failed; refund is pending";
  } else if (["paid", "fulfilling"].includes(provider.status)) {
    nextStatus = "processing";
    failureReason = provider.failure_reason === "fulfillment_delayed"
      ? "Fulfillment delayed" : "";
  }
  const updated = await Order.findOneAndUpdate(
    { _id: order._id, provider: "yupay", status: { $in: unclaimedYupayStatuses } },
    { $set: {
      status: nextStatus, failureReason, providerPayload: provider,
      providerOrderId: provider.order_id || order.providerOrderId,
      providerReferenceId: merchantOrderId,
      ...(provider.price_usd ? { costUsd: provider.price_usd } : {}),
      ...(completedAt ? { completedAt } : {}),
    } },
    { returnDocument: "after" },
  );
  return updated ?? Order.findById(order._id);
}

let timer = null;
let running = false;

async function sweep() {
  if (running) return;
  running = true;
  try {
    const [lootbarOrders, yupayOrders] = await Promise.all([
      Order.find({ provider: "lootbar", status: { $in: ["created", "processing", "partial"] } })
        .sort({ createdAt: 1 }).limit(100),
      Order.find({ provider: "yupay", status: { $in: activeYupayStatuses } })
        .sort({ providerCheckedAt: 1, createdAt: 1 }).limit(100),
    ]);
    await Promise.allSettled([
      ...lootbarOrders.map((order) => syncLootbarOrderStatus(order)),
      ...yupayOrders.map((order) => syncYupayOrderStatus(order)),
    ]);
  } finally {
    running = false;
  }
}

export function startOrderStatusSyncWorker() {
  if (timer) return;
  sweep().catch((error) => console.error("Order status sync failed", error));
  timer = setInterval(() => sweep().catch((error) => console.error("Order status sync failed", error)), 30_000);
  timer.unref?.();
}

export function stopOrderStatusSyncWorker() {
  if (timer) clearInterval(timer);
  timer = null;
}
