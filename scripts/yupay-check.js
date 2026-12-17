import { getYupayPremiumPlans, getYupayProfile } from "../src/services/yupay.service.js";

try {
  // Both service calls are read-only; this script never places a live order.
  const [profile, premium] = await Promise.all([
    getYupayProfile(),
    getYupayPremiumPlans(),
  ]);

  console.log(JSON.stringify({
    connected: true,
    merchantId: profile.merchant_id,
    merchantStatus: profile.status,
    balanceUsd: profile.balance_usd,
    telegramPremiumPlans: (premium.plans ?? []).map((plan) => ({
      months: plan.months,
      skuId: plan.skuId,
      priceUsd: plan.priceUsd,
      requiredFields: plan.requiredFields,
    })),
  }, null, 2));
} catch (error) {
  console.error(JSON.stringify({
    connected: false,
    code: error.code,
    message: error.message,
  }, null, 2));
  process.exitCode = 1;
}
