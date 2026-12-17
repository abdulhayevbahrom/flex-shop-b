import { SystemSetting } from "../models/SystemSetting.js";

let botStateCache = { enabled: true, expiresAt: 0 };
let channelCache = { value: { enabled: false, chatId: "", url: "" }, expiresAt: 0 };

export async function getRequiredChannel() {
  if (channelCache.expiresAt > Date.now()) return channelCache.value;
  const setting = await SystemSetting.findOne({ key: "requiredChannel" }).lean();
  channelCache = { value: setting?.value ?? { enabled: false, chatId: "", url: "" }, expiresAt: Date.now() + 5000 };
  return channelCache.value;
}

export async function setRequiredChannel(value, adminId) {
  await SystemSetting.findOneAndUpdate({ key: "requiredChannel" },
    { $set: { value, updatedBy: adminId } }, { upsert: true, setDefaultsOnInsert: true });
  channelCache = { value, expiresAt: Date.now() + 5000 };
  return value;
}

export async function getBotEnabled() {
  if (botStateCache.expiresAt > Date.now()) return botStateCache.enabled;
  const setting = await SystemSetting.findOne({ key: "botEnabled" }).lean();
  botStateCache = { enabled: setting?.value !== false, expiresAt: Date.now() + 5000 };
  return botStateCache.enabled;
}

export async function setBotEnabled(enabled, adminId) {
  const setting = await SystemSetting.findOneAndUpdate(
    { key: "botEnabled" },
    { $set: { value: Boolean(enabled), updatedBy: adminId } },
    { returnDocument: "after", upsert: true, setDefaultsOnInsert: true },
  );
  botStateCache = { enabled: Boolean(enabled), expiresAt: Date.now() + 5000 };
  return setting.value;
}
