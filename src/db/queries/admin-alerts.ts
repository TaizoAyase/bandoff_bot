import { and, eq, gt, lte, or, sql } from "drizzle-orm";
import type { Db } from "../client";
import { adminAlert } from "../schema";

/** 全体の送信数を数える行のキー。抑止の行のキーとは接頭辞で衝突しない。 */
const QUOTA_KEY = "quota";

/**
 * `key` の警告を送る権利を取る。取れたら `true`。取れた場合はそこから
 * `seconds` 秒間、同じ `key` では取れなくなる。
 *
 * 期限切れの確認と更新を1文の upsert で行うため、同時に呼ばれても取れるのは
 * 1件だけ。抑止中は `setWhere` により何も書き込まない。
 */
export async function claimAdminAlert(
  db: Db,
  key: string,
  now: number,
  seconds: number,
): Promise<boolean> {
  const expiresAt = now + seconds;
  const rows = await db
    .insert(adminAlert)
    .values({ key, count: 1, expiresAt })
    .onConflictDoUpdate({
      target: adminAlert.key,
      set: { count: 1, expiresAt },
      setWhere: lte(adminAlert.expiresAt, now),
    })
    .returning({ key: adminAlert.key });
  if (rows.length === 0) {
    return false;
  }
  // 掃除は権利を取れたときだけにして、抑止中の書き込みを増やさない。
  await db.delete(adminAlert).where(lte(adminAlert.expiresAt, now));
  return true;
}

/**
 * 抑止の期限を `expiresAt` まで縮める(伸ばすことはしない)。警告が届か
 * なかったときに、後でもう一度送れるようにするために使う。
 */
export async function shortenAdminAlert(
  db: Db,
  key: string,
  expiresAt: number,
): Promise<void> {
  await db
    .update(adminAlert)
    .set({ expiresAt })
    .where(and(eq(adminAlert.key, key), gt(adminAlert.expiresAt, expiresAt)));
}

/**
 * 全体の送信数を1つ進め、現在の窓で何通目かを返す。窓が切れていれば1から
 * 数え直す。`limit + 1` 通目(停止の案内)まで数えたら、それ以降は何も
 * 書き込まず `null` を返す。
 */
export async function countAdminAlert(
  db: Db,
  now: number,
  windowSeconds: number,
  limit: number,
): Promise<number | null> {
  const expiresAt = now + windowSeconds;
  const expired = lte(adminAlert.expiresAt, now);
  const rows = await db
    .insert(adminAlert)
    .values({ key: QUOTA_KEY, count: 1, expiresAt })
    .onConflictDoUpdate({
      target: adminAlert.key,
      set: {
        count: sql`case when ${expired} then 1 else ${adminAlert.count} + 1 end`,
        expiresAt: sql`case when ${expired} then ${expiresAt} else ${adminAlert.expiresAt} end`,
      },
      setWhere: or(expired, lte(adminAlert.count, limit)),
    })
    .returning({ count: adminAlert.count });
  return rows[0]?.count ?? null;
}

/**
 * 停止の案内(`limit + 1` 通目)が届かなかったときに数を1つ戻し、次の警告で
 * 案内を送り直せるようにする。
 */
export async function revertAdminAlertNotice(db: Db, limit: number): Promise<void> {
  await db
    .update(adminAlert)
    .set({ count: limit })
    .where(and(eq(adminAlert.key, QUOTA_KEY), eq(adminAlert.count, limit + 1)));
}
