import { env } from "../config/env.js";
import { User } from "../models/User.js";
import { getBotEnabled } from "../services/systemSettings.service.js";
import { answerBotCallback, sendJoinChannelMessage, sendStartResponse } from "../services/telegramBot.service.js";
import { checkRequiredChannel } from "../services/requiredChannel.service.js";
import { getRequiredChannel } from "../services/systemSettings.service.js";
import { AppError } from "../utils/AppError.js";
import { successResponse } from "../utils/responses.js";

export async function handleTelegramWebhook(req, res) {
  const secret = req.header("X-Telegram-Bot-Api-Secret-Token");
  if (!env.telegramWebhookSecret || secret !== env.telegramWebhookSecret) {
    throw new AppError("Invalid Telegram webhook secret", 401, "INVALID_TELEGRAM_WEBHOOK_SECRET");
  }
  const message = req.body?.message;
  const callback = req.body?.callback_query;
  if (callback?.data === "check_required_channel" && callback.from?.id) {
    const enabled = await getBotEnabled();
    const channel = enabled ? await checkRequiredChannel(callback.from.id) : null;
    await answerBotCallback(callback.id, !enabled ? "Bot vaqtincha o‘chirilgan" : channel.joined ? "A’zolik tasdiqlandi ✅" : "Avval kanalga a’zo bo‘ling");
    if (enabled && channel.joined && callback.message?.chat?.id) await sendStartResponse(callback.message.chat.id, true);
    return successResponse(res, { received: true });
  }
  if (message?.text?.split(/\s+/)[0]?.split("@")[0] === "/start" && message.from?.id) {
    await User.findOneAndUpdate(
      { telegramId: String(message.from.id) },
      { $set: { username: message.from.username ?? "", firstName: message.from.first_name ?? "", lastName: message.from.last_name ?? "", languageCode: message.from.language_code ?? "uz", hasStartedBot: true, botStartedAt: new Date() } },
      { upsert: true, setDefaultsOnInsert: true },
    );
    const enabled = await getBotEnabled();
    if (!enabled) await sendStartResponse(message.chat.id, false);
    else {
      const membership = await checkRequiredChannel(message.from.id);
      if (membership.joined) await sendStartResponse(message.chat.id, true);
      else await sendJoinChannelMessage(message.chat.id, await getRequiredChannel());
    }
  }
  return successResponse(res, { received: true });
}
