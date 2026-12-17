import { checkRequiredChannel } from "../services/requiredChannel.service.js";
import { AppError } from "../utils/AppError.js";

export async function requireChannelMembership(req, _res, next) {
  try {
    const channel = await checkRequiredChannel(req.user.telegramId);
    if (!channel.joined) throw new AppError("Kanalga a’zo bo‘ling", 403, "CHANNEL_MEMBERSHIP_REQUIRED", { url: channel.url });
    next();
  } catch (error) { next(error); }
}
