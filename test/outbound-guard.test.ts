import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

/**
 * テストが本物の Discord 等へ送信しないための二重の防御の検証。
 * `.dev.vars` に Bot のトークンなどが入っていても、テストでは空文字に
 * 上書きされ(vitest.config.ts)、外向きの fetch は失敗する(test/setup.ts)。
 */
describe("テストの外向き通信の遮断", () => {
  it("Discord 関連のバインディングは空文字に上書きされている", () => {
    expect(env.DISCORD_BOT_TOKEN).toBe("");
    expect(env.DISCORD_CHANNEL_ID).toBe("");
    expect(env.DISCORD_PUBLIC_KEY).toBe("");
    expect(env.DISCORD_GUILD_ID).toBe("");
    expect(env.DISCORD_ADMIN_USER_ID).toBe("");
  });

  it("モックしていない fetch は遮断エラーで失敗する", async () => {
    await expect(fetch("https://example.invalid/")).rejects.toThrow(
      "テスト中の外向き通信は禁止されています",
    );
  });
});
