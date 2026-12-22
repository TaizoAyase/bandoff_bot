import type { Context } from "hono";
import type { AppEnv } from "../env";

/**
 * 応答を待たせずに `task` を走らせる。`task` 側で例外を握りつぶしておくこと。
 */
export function runInBackground(c: Context<AppEnv>, task: Promise<void>): void {
  try {
    // `c.executionCtx` はコンテキストが無いと throw する(テストで
    // ExecutionContext を渡していない呼び出し経路など)。その場合でも
    // ユーザーの操作自体を 500 にしたくないので、waitUntil をあきらめて
    // 投げっぱなしにするだけにする。
    c.executionCtx.waitUntil(task);
  } catch {
    void task.catch(() => {});
  }
}
