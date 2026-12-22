import { applyD1Migrations, env } from "cloudflare:test";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

// テストからの外向き通信は常に失敗させる。fetch を使うテストは
// `vi.spyOn(globalThis, "fetch")` で差し替える(この関数はその下敷きになり、
// `vi.restoreAllMocks()` で元のこの関数に戻る)。モックし忘れたテストが
// 本物の Discord 等へ送信するのを防ぐ。
globalThis.fetch = async (input) => {
  const url = input instanceof Request ? input.url : String(input);
  throw new Error(`テスト中の外向き通信は禁止されています: ${url}`);
};
