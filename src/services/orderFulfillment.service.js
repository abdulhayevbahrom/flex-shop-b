import { Order } from "../models/Order.js";
import { Transaction } from "../models/Transaction.js";
import { User } from "../models/User.js";
import {
  createPubgOrder,
  mapLootbarState,
} from "./lootbar.service.js";
import { createTelegramPremiumOrder } from "./fragmentApi.service.js";
import { createYupayPremiumOrder, getYupayProfile } from "./yupay.service.js";
import { refundYupayOrder } from "./orderStatusSync.service.js";
import { AppError } from "../utils/AppError.js";

function failurePayload(error, providerResponse) {
  return {
    ...(providerResponse ? { response: providerResponse } : {}),
    error: {
      message: error?.message || "Provider request failed",
      code: error?.code || "PROVIDER_ERROR",
      statusCode: error?.statusCode || 500,
      ...(error?.details !== undefined ? { details: error.details } : {}),
    },
  };
}

async function sendToProvider(order) {
  if (order.type === "pubg_uc") {
    return createPubgOrder({
      categoryId: order.product.categoryId,
      offerId: order.product.offerId,
      fields: { player_id: order.recipient.playerId },
      key: order.idempotencyKey,
    });
  }
  if (order.type === "telegram_premium") {
    if (order.provider === "fragment") {
      return createTelegramPremiumOrder({
        username: order.recipient.telegramUsername,
        months: order.product.months,
        key: order.idempotencyKey,
      });
    }
    if (order.provider !== "yupay") {
      throw new AppError("Unsupported Premium provider", 503, "INVALID_PROVIDER");
    }
    const profile = await getYupayProfile();
    if (String(profile.merchant_id) !== String(order.providerAccount)) {
      throw new AppError("Yupay merchant account changed", 503, "YUPAY_ACCOUNT_CHANGED");
    }
    if (!order.providerSubmitStartedAt) {
      const startedAt = new Date();
      const marked = await Order.updateOne(
        { _id: order._id, provider: "yupay", status: "processing" },
        { $set: { providerSubmitStartedAt: startedAt } },
      );
      if (marked.modifiedCount !== 1) throw new AppError("Premium order changed before submission", 409, "ORDER_STATE_CHANGED");
      order.providerSubmitStartedAt = startedAt;
    }
    return createYupayPremiumOrder({
      username: order.recipient.telegramUsername,
      plan: {
        skuId: order.product.skuId,
        priceUsd: order.product.expectedPriceUsd,
        requiredFields: order.product.requiredFields,
      },
      key: order.id,
    });
  }
  throw new Error(`Unsupported paid order type: ${order.type}`);
}

export async function fulfillPaidOrder(orderId) {
  const order = await Order.findOneAndUpdate(
    { _id: orderId, status: "awaiting_payment", paidAt: { $ne: null } },
    { $set: { status: "processing" } },
    { returnDocument: "after" },
  );
  if (!order) return null;

  let yupaySubmitted = false;
  try {
    const provider = await sendToProvider(order);
    yupaySubmitted = order.provider === "yupay";
    const providerOrder = provider.order ?? provider;
    order.providerOrderId = providerOrder.id ?? providerOrder.order_id;
    order.providerReferenceId = providerOrder.reference_id;
    order.status = providerOrder.state ? mapLootbarState(providerOrder.state) : (providerOrder.status ?? "processing");
    order.providerPayload = provider;
    if (order.provider === "yupay" && provider.response?.price_usd) {
      order.costUsd = provider.response.price_usd;
    }
    if (["failed", "cancelled"].includes(order.status)) {
      throw new AppError(
        providerOrder.message || providerOrder.msg || `Provider order ${order.status}`,
        502,
        "PROVIDER_ORDER_FAILED",
        { providerStatus: order.status, providerOrder },
      );
    }
    if (order.status === "completed") order.completedAt = new Date();
    if (order.provider === "yupay") {
      const persisted = await Order.findOneAndUpdate(
        { _id: order._id, provider: "yupay", status: { $in: ["created", "processing"] } },
        { $set: {
          providerOrderId: order.providerOrderId,
          providerReferenceId: order.providerReferenceId,
          status: order.status,
          providerPayload: order.providerPayload,
          costUsd: order.costUsd,
          ...(order.completedAt ? { completedAt: order.completedAt } : {}),
        } },
        { returnDocument: "after" },
      ) ?? await Order.findById(order._id);
      return persisted ?? order;
    }
    await order.save();
    return order;
  } catch (error) {
    if (error.details?.outcomeUnknown || yupaySubmitted) {
      order.status = "manual_review";
      order.failureReason = error.message;
      order.providerPayload = failurePayload(error, order.providerPayload);
      if (order.provider === "yupay") {
        await Order.updateOne(
          { _id: order._id, provider: "yupay", status: { $in: ["created", "processing"] } },
          { $set: { status: "manual_review", failureReason: order.failureReason,
            providerPayload: order.providerPayload } },
        ).catch((saveError) => console.error("Could not save uncertain Yupay order", saveError));
      } else {
        await order.save();
      }
      return order;
    }
    if (order.provider === "yupay") {
      try {
        return await refundYupayOrder(order, {
          localReject: true,
          failure_reason: error.message,
          error: { code: error.code, statusCode: error.statusCode },
        });
      } catch (refundError) {
        console.error("Yupay paid-order refund needs reconciliation", refundError);
        return await Order.findById(order._id).catch(() => order);
      }
    }
    const refundAmount = order.paymentAmountUzs ?? order.chargedUzs;
    const user = await User.findByIdAndUpdate(
      order.user,
      { $inc: { balanceUzs: refundAmount } },
      { returnDocument: "after" },
    );
    order.status = "refunded";
    order.failureReason = error.message;
    order.providerPayload = failurePayload(error, order.providerPayload);
    order.refundedAt = new Date();
    await order.save();
    await Transaction.create({
      user: order.user,
      type: "refund",
      amountUzs: refundAmount,
      balanceBeforeUzs: user.balanceUzs - refundAmount,
      balanceAfterUzs: user.balanceUzs,
      order: order._id,
      note: `Paid order refund: ${order.product.title}`,
      sourceKey: `paid-order-refund:${order.id}`,
    });
    return order;
  }
}
