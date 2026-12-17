import { Package } from "../models/Package.js";
import { getYupayPremiumPlans } from "../services/yupay.service.js";
import { successResponse } from "../utils/responses.js";

async function storefrontPremiumPlans() {
  let timer;
  try {
    return await Promise.race([
      getYupayPremiumPlans().catch(() => ({ plans: [] })),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ plans: [] }), 3000);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function getProducts(_req, res) {
  const [items, yupay] = await Promise.all([
    Package.find({ visible: true }).sort({ sortOrder: 1, createdAt: 1 }),
    storefrontPremiumPlans(),
  ]);
  const pubg = items.filter((item) => item.type === "pubg_uc");
  const premiumSkuByMonths = new Map(yupay.plans.map((plan) => [plan.months, plan.skuId]));
  const premium = items.filter((item) => {
    const skuId = premiumSkuByMonths.get(Number(item.metadata?.months));
    return item.type === "telegram_premium" && item.provider === "yupay"
      && Boolean(skuId) && skuId === item.metadata?.skuId;
  });

  return successResponse(res, {
    products: {
      pubg: {
        categoryId: pubg[0]?.providerCategoryId ?? "",
        name: "PUBG Mobile UC",
        fields: [{ name: "player_id", label: "Player ID", type: "text", required: true }],
        offers: pubg.map((item) => ({
          id: item.providerProductId,
          name: item.name,
          priceUzs: item.retailPriceUzs,
        })),
      },
      telegramPremium: premium.map((item) => ({
        months: item.metadata?.months,
        name: item.name,
        priceUzs: item.retailPriceUzs,
      })),
    },
  });
}
