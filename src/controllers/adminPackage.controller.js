import { Package } from "../models/Package.js";
import { getProviderBalance, getPubgCatalog } from "../services/lootbar.service.js";
import { getYupayPremiumPlans, getYupayProfile } from "../services/yupay.service.js";
import { AppError } from "../utils/AppError.js";
import { successResponse } from "../utils/responses.js";

const keyOf = (item) => `${item.provider}:${item.type}:${item.providerProductId}`;

export async function ensureManualPremiumPackage() {
  await Package.updateOne(
    { type: "telegram_premium", providerProductId: "manual_premium_1" },
    { $setOnInsert: {
      provider: "manual", type: "telegram_premium", providerProductId: "manual_premium_1",
      name: "Telegram Premium 1 oy", providerPriceUsd: 0, retailPriceUzs: 48000,
      visible: true, sortOrder: -1, metadata: { months: 1 },
    } },
    { upsert: true },
  );
}

function publicPackage(item) {
  return {
    id: item.id, provider: item.provider, type: item.type, providerProductId: item.providerProductId,
    providerCategoryId: item.providerCategoryId, name: item.name,
    providerPriceUsd: Number(item.providerPriceUsd.toString()),
    retailPriceUzs: item.retailPriceUzs, visible: item.visible,
    sortOrder: item.sortOrder, metadata: item.metadata,
    providerUpdatedAt: item.providerUpdatedAt, updatedAt: item.updatedAt,
  };
}

function premiumCatalogItems(plans) {
  return (plans ?? []).flatMap((plan) => {
    const months = Number(plan.months);
    const priceUsd = Number(plan.priceUsd);
    const skuId = String(plan.skuId ?? "").trim();
    if (!Number.isSafeInteger(months) || months <= 1 || !Number.isFinite(priceUsd) || priceUsd < 0 || !skuId) return [];
    return [{
      provider: "yupay",
      type: "telegram_premium", providerProductId: `premium_${months}`,
      providerCategoryId: "", name: plan.name || `Telegram Premium ${months} oy`,
      providerPriceUsd: priceUsd,
      metadata: {
        months, skuId, skuCode: String(plan.skuCode ?? ""),
        requiredFields: Array.isArray(plan.requiredFields) ? plan.requiredFields : [],
      },
      providerUpdatedAt: plan.updatedAt && !Number.isNaN(Date.parse(plan.updatedAt))
        ? new Date(plan.updatedAt) : new Date(),
    }];
  });
}

// Keep configured retail prices and visibility when switching existing Premium
// packages from Fragment to Yupay. The stable premium_<months> ID also avoids
// colliding with the existing unique (type, providerProductId) index.
export async function syncYupayPremiumPackages(plans) {
  const catalog = premiumCatalogItems(plans ?? (await getYupayPremiumPlans()).plans);
  await Promise.all(catalog.map((item) => Package.updateOne(
    {
      type: "telegram_premium", providerProductId: item.providerProductId,
      provider: { $in: ["fragment", "yupay"] },
    },
    { $set: {
      provider: "yupay", providerPriceUsd: item.providerPriceUsd,
      providerUpdatedAt: item.providerUpdatedAt,
      "metadata.months": item.metadata.months,
      "metadata.skuId": item.metadata.skuId,
      "metadata.skuCode": item.metadata.skuCode,
      "metadata.requiredFields": item.metadata.requiredFields,
    } },
  )));
  return catalog;
}

async function providerCatalog() {
  const [pubgResult, premiumResult] = await Promise.allSettled([
    getPubgCatalog(), getYupayPremiumPlans(),
  ]);
  const pubg = pubgResult.status === "fulfilled" ? pubgResult.value : null;
  const premium = premiumResult.status === "fulfilled" ? premiumResult.value : { plans: [] };
  const premiumItems = premiumResult.status === "fulfilled"
    ? await syncYupayPremiumPackages(premium.plans) : [];
  return [
    ...(pubg?.offers.offers ?? []).map((offer) => ({
      provider: "lootbar",
      type: "pubg_uc", providerProductId: String(offer.offer_id),
      providerCategoryId: pubg.category.category_id, name: offer.name,
      providerPriceUsd: Number(offer.price_usd), metadata: {},
    })),
    ...premiumItems,
  ];
}

export async function listPackages(_req, res) {
  await ensureManualPremiumPackage();
  const items = await Package.find().sort({ type: 1, sortOrder: 1, createdAt: 1 });
  return successResponse(res, { items: items.filter((item) => !(item.provider === "yupay" && Number(item.metadata?.months) === 1)).map(publicPackage) });
}

export async function listProviderPackages(_req, res) {
  const catalog = await providerCatalog();
  const local = await Package.find({}, "provider type providerProductId providerPriceUsd");
  const localByKey = new Map(local.map((item) => [keyOf(item), item]));
  await Promise.all(catalog.map((item) => {
    const found = localByKey.get(keyOf(item));
    if (!found || Number(found.providerPriceUsd.toString()) === item.providerPriceUsd) return null;
    return Package.updateOne({ _id: found._id }, { $set: { providerPriceUsd: item.providerPriceUsd, providerUpdatedAt: new Date() } });
  }));
  return successResponse(res, { items: catalog.map((item) => ({ ...item, configured: localByKey.has(keyOf(item)) })) });
}

export async function createPackage(req, res) {
  const type = String(req.body.type ?? "");
  const providerProductId = String(req.body.providerProductId ?? "");
  const retailPriceUzs = Number(req.body.retailPriceUzs);
  if (!Number.isSafeInteger(retailPriceUzs) || retailPriceUzs < 0) {
    throw new AppError("Sotuv narxi noto‘g‘ri", 400, "INVALID_RETAIL_PRICE");
  }
  const source = (await providerCatalog()).find((item) => item.type === type && item.providerProductId === providerProductId);
  if (!source) throw new AppError("API paketi topilmadi", 404, "PROVIDER_PACKAGE_NOT_FOUND");
  const item = await Package.create({ ...source, retailPriceUzs, visible: req.body.visible !== false, sortOrder: Number(req.body.sortOrder) || 0, providerUpdatedAt: new Date() });
  return successResponse(res, { item: publicPackage(item) }, 201);
}

export async function updatePackage(req, res) {
  const changes = {};
  if (req.body.retailPriceUzs !== undefined) {
    const value = Number(req.body.retailPriceUzs);
    if (!Number.isSafeInteger(value) || value < 0) throw new AppError("Sotuv narxi noto‘g‘ri", 400, "INVALID_RETAIL_PRICE");
    changes.retailPriceUzs = value;
  }
  if (req.body.visible !== undefined) changes.visible = Boolean(req.body.visible);
  if (req.body.sortOrder !== undefined) {
    const value = Number(req.body.sortOrder);
    if (!Number.isSafeInteger(value)) throw new AppError("Tartib raqami noto‘g‘ri", 400, "INVALID_SORT_ORDER");
    changes.sortOrder = value;
  }
  const item = await Package.findByIdAndUpdate(req.params.packageId, { $set: changes }, { returnDocument: "after", runValidators: true });
  if (!item) throw new AppError("Paket topilmadi", 404, "PACKAGE_NOT_FOUND");
  return successResponse(res, { item: publicPackage(item) });
}

export async function deletePackage(req, res) {
  const item = await Package.findByIdAndDelete(req.params.packageId);
  if (!item) throw new AppError("Paket topilmadi", 404, "PACKAGE_NOT_FOUND");
  return successResponse(res);
}

export async function getProviderStatus(_req, res) {
  const [lootbarBalance, yupayProfile, catalog] = await Promise.all([
    getProviderBalance(), getYupayProfile(), providerCatalog(),
  ]);
  return successResponse(res, {
    connected: true,
    lootbar: {
      balanceUsd: Number(lootbarBalance.data?.total_amount ?? 0),
      pubgOffers: catalog.filter((item) => item.provider === "lootbar").length,
    },
    yupay: {
      balanceUsd: Number(yupayProfile.balance_usd ?? 0),
      merchantId: yupayProfile.merchant_id,
      status: yupayProfile.status,
      title: yupayProfile.title,
      telegramPremiumPlans: catalog.filter((item) => item.provider === "yupay").length,
    },
    checkedAt: new Date().toISOString(),
  });
}
