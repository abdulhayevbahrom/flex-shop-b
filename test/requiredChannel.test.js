import assert from "node:assert/strict";
import test from "node:test";
import { SystemSetting } from "../src/models/SystemSetting.js";

process.env.TELEGRAM_BOT_TOKEN = "test-bot-token";
const { checkRequiredChannel } = await import("../src/services/requiredChannel.service.js");

test("required channel accepts members and blocks nonmembers", async (t) => {
  t.mock.method(SystemSetting, "findOne", () => ({ lean: async () => ({
    value: { enabled: true, chatId: "@flexchannel", url: "https://t.me/flexchannel" },
  }) }));
  global.fetch = async (_url, options) => {
    const { user_id } = JSON.parse(options.body);
    return Response.json({ ok: true, result: { status: user_id === "1" ? "member" : "left" } });
  };
  assert.equal((await checkRequiredChannel("1")).joined, true);
  const blocked = await checkRequiredChannel("2");
  assert.equal(blocked.joined, false);
  assert.equal(blocked.url, "https://t.me/flexchannel");
});
