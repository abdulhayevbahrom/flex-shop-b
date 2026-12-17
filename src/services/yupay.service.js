import { env } from "../config/env.js";
import { AppError } from "../utils/AppError.js";

let catalogCache;
let catalogPromise;

function providerError(response, payload, orderWrite) {
  const code = String(payload?.code ?? "YUPAY_API_ERROR");
  const message = String(payload?.detail ?? payload?.message ?? payload?.title ?? "Yupay API request failed");
  // An order may have been charged when the upstream failed after accepting it.
  // Reconcile by merchant_order_id before any customer refund.
  const outcomeUnknown = orderWrite && (response.status >= 500
    || (response.status === 409 && code !== "insufficient_deposit") || response.status === 429);
  return new AppError(message, response.status >= 500 ? 502 : response.status, code, {
    providerPayload: payload,
    ...(outcomeUnknown ? { outcomeUnknown: true } : {}),
  });
}

async function request(method, path, body, { orderWrite = false } = {}) {
  if (!env.yupayApiKey) {
    throw new AppError("Yupay API is not configured", 503, "YUPAY_NOT_CONFIGURED");
  }
  let response;
  try {
    response = await fetch(`${env.yupayApiBaseUrl.replace(/\/$/, "")}${path}`, {
      method,
      signal: AbortSignal.timeout(env.yupayApiTimeoutMs),
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${env.yupayApiKey}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (error) {
    throw new AppError(
      error?.name === "TimeoutError" ? "Yupay API request timed out" : "Yupay API network error",
      502,
      error?.name === "TimeoutError" ? "YUPAY_TIMEOUT" : "YUPAY_NETWORK_ERROR",
      { ...(orderWrite ? { outcomeUnknown: true } : {}), cause: error?.message ?? String(error) },
    );
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw providerError(response, payload, orderWrite);
  if (!payload || typeof payload !== "object") {
    throw new AppError("Yupay returned an invalid response", 502, "YUPAY_INVALID_RESPONSE", {
      ...(orderWrite ? { outcomeUnknown: true } : {}),
    });
  }
  return payload;
}

function premiumProduct(brand, product) {
  const name = `${brand.slug ?? ""} ${brand.name ?? ""} ${product.slug ?? ""} ${product.name ?? ""}`;
  return /telegram|телеграм|(?:^|[^a-z])tg(?:$|[^a-z])/i.test(name) && /premium|премиум/i.test(name);
}

function monthsFrom(brand, product, sku) {
  for (const value of [sku.name, sku.sku_code, product.name, product.slug, brand.name, brand.slug]) {
    const text = String(value ?? "");
    const match = text.match(/(?:^|[^\d])([1-9]|[12]\d|3[0-6])[\s_-]*(?:months?|mo\b|oy(?:lik)?\b|m\b|месяц(?:а|ев)?|мес\.?)/iu);
    if (match) return Number(match[1]);
  }
  return null;
}

function usernameField(fields) {
  const list = Array.isArray(fields) ? fields : [];
  const required = list.filter((field) => field?.required !== false);
  const candidate = list.find((field) => /user|telegram|recipient|login|player_id|nickname|account/i.test(String(field?.key ?? "")))
    ?? (list.length === 1 ? list[0] : null);
  if (!candidate || required.some((field) => field !== candidate)) return null;
  return candidate;
}

function parsePremiumPlans(catalog) {
  const plans = [];
  for (const brand of catalog?.brands ?? []) {
    for (const product of brand?.products ?? []) {
      if (!premiumProduct(brand, product)) continue;
      const requiredFields = product.required_fields ?? [];
      if (!usernameField(requiredFields)) continue;
      for (const sku of product.skus ?? []) {
        const months = monthsFrom(brand, product, sku);
        const priceUsd = String(sku.price_usd ?? "");
        if (sku.kind !== "fixed" || !months || !sku.sku_id || !/^\d+(?:\.\d+)?$/.test(priceUsd)
          || Number(priceUsd) <= 0 || sku.stock === 0) continue;
        plans.push({
          months,
          skuId: String(sku.sku_id),
          skuCode: String(sku.sku_code ?? ""),
          name: `Telegram Premium ${months} oy`,
          priceUsd,
          requiredFields,
          brandSlug: String(brand.slug ?? ""),
          updatedAt: sku.updated_at ?? null,
        });
      }
    }
  }
  const unique = new Map();
  for (const plan of plans) {
    if (unique.has(plan.months)) {
      throw new AppError(`Duplicate Yupay Premium plan for ${plan.months} months`, 502, "YUPAY_AMBIGUOUS_PREMIUM_PLAN");
    }
    unique.set(plan.months, plan);
  }
  return [...unique.values()].sort((a, b) => a.months - b.months);
}

export async function getYupayPremiumPlans() {
  if (catalogCache?.expiresAt > Date.now()) return { plans: catalogCache.plans };
  if (!catalogPromise) {
    catalogPromise = (async () => {
      const catalog = await request("GET", "/catalog");
      const plans = parsePremiumPlans(catalog);
      if (!plans.length) {
        throw new AppError("No purchasable Yupay Telegram Premium plans were found", 503, "YUPAY_PREMIUM_UNAVAILABLE");
      }
      catalogCache = { plans, expiresAt: Date.now() + env.catalogCacheTtlMs };
      return { plans };
    })();
  }
  const pending = catalogPromise;
  try {
    return await pending;
  } finally {
    if (catalogPromise === pending) catalogPromise = null;
  }
}

export function getYupayProfile() {
  return request("GET", "/me");
}

function normalizedUsername(username) {
  const value = String(username ?? "").trim();
  if (!/^@[A-Za-z0-9_]{5,}$/.test(value)) {
    throw new AppError("Invalid Telegram username", 400, "INVALID_USERNAME");
  }
  return value;
}

export function premiumFulfillmentData(plan, username) {
  const value = normalizedUsername(username);
  const field = usernameField(plan?.requiredFields);
  if (!field?.key) {
    throw new AppError("Yupay Premium recipient field is unsupported", 503, "YUPAY_PREMIUM_FIELDS_UNSUPPORTED");
  }
  let pattern;
  try {
    pattern = field.pattern ? new RegExp(field.pattern) : null;
  } catch {
    throw new AppError("Yupay Premium recipient pattern is unsupported", 503, "YUPAY_PREMIUM_FIELDS_UNSUPPORTED");
  }
  const withoutAt = value.slice(1);
  const selected = !pattern || pattern.test(withoutAt) ? withoutAt : pattern.test(value) ? value : null;
  if (!selected) {
    throw new AppError("Telegram username does not match Yupay requirements", 400, "INVALID_USERNAME");
  }
  return { [field.key]: selected };
}

export async function verifyYupayTelegramUser(username) {
  const value = normalizedUsername(username);
  const { plans } = await getYupayPremiumPlans();
  const brand = plans[0]?.brandSlug;
  if (!brand) throw new AppError("Yupay Premium plan is unavailable", 503, "YUPAY_PREMIUM_UNAVAILABLE");
  const result = await request("POST", "/validate/player", { brand, player_id: value.slice(1) });
  if (result.status === "invalid") {
    throw new AppError("Telegram profile not found", 404, "TELEGRAM_USER_NOT_FOUND");
  }
  if (!["valid", "error", "unsupported"].includes(result.status)) {
    throw new AppError("Yupay returned an invalid validation result", 502, "YUPAY_INVALID_RESPONSE");
  }
  return { username: value, name: result.status === "valid" ? String(result.name ?? "") : "", verified: result.status === "valid" };
}

export function mapYupayStatus(status) {
  if (status === "delivered") return "completed";
  if (status === "failed") return "manual_review";
  return "processing";
}

export async function createYupayPremiumOrder({ username, plan, key }) {
  if (!/^[a-f\d]{24}$/i.test(String(key ?? ""))) {
    throw new AppError("Invalid order reference", 500, "INVALID_ORDER_REFERENCE");
  }
  const merchantOrderId = `flex-${key}`;
  const payload = await request("POST", "/orders", {
    sku_id: plan.skuId,
    merchant_order_id: merchantOrderId,
    expected_price: String(plan.priceUsd),
    fulfillment_data: premiumFulfillmentData(plan, username),
  }, { orderWrite: true });
  if (!payload.order_id || payload.merchant_order_id !== merchantOrderId || !payload.status) {
    throw new AppError("Yupay returned an invalid order", 502, "YUPAY_INVALID_ORDER", { outcomeUnknown: true, providerPayload: payload });
  }
  return {
    order: {
      id: String(payload.order_id),
      reference_id: merchantOrderId,
      status: mapYupayStatus(payload.status),
    },
    response: payload,
  };
}

export function getYupayOrder(merchantOrderId) {
  return request("GET", `/orders/${encodeURIComponent(merchantOrderId)}`);
}
