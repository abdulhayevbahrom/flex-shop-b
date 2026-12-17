import { verifyYupayTelegramUser } from "../services/yupay.service.js";
import { AppError } from "../utils/AppError.js";
import { successResponse } from "../utils/responses.js";

export async function verifyTelegramUser(req, res) {
  const username = String(req.body.username ?? "").trim();
  if (!/^@[A-Za-z0-9_]{5,}$/.test(username)) {
    throw new AppError("Invalid Telegram username", 400, "INVALID_USERNAME");
  }

  const user = await verifyYupayTelegramUser(username);

  return successResponse(res, {
    profile: {
      username: user.username,
      name: String(user.name ?? "").trim(),
      verified: user.verified,
    },
  });
}
