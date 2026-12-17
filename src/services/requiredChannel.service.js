import { getRequiredChannel } from "./systemSettings.service.js";
import { isChannelMember } from "./telegramBot.service.js";
import { AppError } from "../utils/AppError.js";

const positiveCache = new Map();

export async function checkRequiredChannel(userId) {
  const channel = await getRequiredChannel();
  if (!channel.enabled) return { required: false, joined: true, url: "" };
  if (!channel.chatId || !channel.url) throw new AppError("Required channel is not configured", 503, "CHANNEL_NOT_CONFIGURED");
  const key = `${channel.chatId}:${userId}`;
  if (positiveCache.get(key) > Date.now()) return { required: true, joined: true, url: channel.url };
  try {
    const joined = await isChannelMember(channel.chatId, userId);
    if (joined) positiveCache.set(key, Date.now() + 30000);
    return { required: true, joined, url: channel.url };
  } catch {
    throw new AppError("Channel membership could not be checked", 503, "CHANNEL_CHECK_UNAVAILABLE");
  }
}
