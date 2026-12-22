import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // JSX (jsx: react-jsx, jsxImportSource: hono/jsx) は tsconfig.json の
  // compilerOptions から Vite 8 既定の oxc トランスフォーマが直接読み取って
  // 変換する。esbuild 用の jsx オプションは oxc からは無視され
  // 「Both esbuild and oxc options were set」という警告の原因にしかならない
  // ため、ここでは設定しない。
  plugins: [
    cloudflareTest(async () => {
      const migrations = await readD1Migrations("./migrations");
      return {
        wrangler: { configPath: "./wrangler.toml" },
        miniflare: {
          // @cloudflare/vitest-pool-workers@0.22.0 が依存する miniflare
          // (5.20260815.0-alpha 系)が同梱する workerd は 2026-08-22 までしか
          // compatibility_date をサポートしていない。wrangler.toml 自体は
          // 本日の日付(2026-09-04)のままにし、テスト実行時だけこの値で上書きする。
          compatibilityDate: "2026-08-22",
          // test/setup.ts の fetch 差し替えをすり抜ける経路(setup 前に取得した
          // fetch など)の最後の砦。外向きのリクエストは常に失敗させる。
          outboundService: () =>
            new Response("テスト中の外向き通信は禁止されています", { status: 599 }),
          bindings: {
            SESSION_SECRET: "test-session-secret",
            // wrangler.toml の隣の .dev.vars も自動で取り込まれる。そこに
            // Discord の Bot トークンやチャンネル ID があると、fetch を
            // モックしていないテストが本物のチャンネルへ投稿してしまう。
            // 空文字で上書きして、通知・スラッシュコマンドは常に無効にする
            // (使うテストは自分で env に値を入れる)。
            DISCORD_BOT_TOKEN: "",
            DISCORD_CHANNEL_ID: "",
            DISCORD_PUBLIC_KEY: "",
            DISCORD_GUILD_ID: "",
            DISCORD_ADMIN_USER_ID: "",
            TEST_MIGRATIONS: migrations,
          },
        },
      };
    }),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
  },
});
