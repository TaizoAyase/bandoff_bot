/**
 * 想定しないアクセスを、管理者(この Worker の運用者)1人だけに DM で知らせる。
 * 宛先は `DISCORD_ADMIN_USER_ID` のみで、通知チャンネルには送らない。
 *
 * どの呼び出し口も、`DISCORD_BOT_TOKEN` と `DISCORD_ADMIN_USER_ID` の両方が
 * 無ければ D1 にも触れずに何もしない。送信は応答を待たせず、失敗しても
 * ユーザーの操作には影響させない。
 */

import type { Context } from "hono";
import type { Db } from "../db/client";
import {
  claimAdminAlert,
  countAdminAlert,
  revertAdminAlertNotice,
  shortenAdminAlert,
} from "../db/queries/admin-alerts";
import { type AuthFailureKind, countEventFailures } from "../db/queries/auth-failures";
import {
  type AdminAlertDetail,
  buildAdminAlertContent,
  buildAdminAlertLimitContent,
  isOutsideJapan,
} from "../domain/notify-admin";
import {
  ADMIN_ALERT_LIMIT_PER_HOUR,
  ADMIN_ALERT_RETRY_SECONDS,
  ADMIN_ALERT_WINDOW_SECONDS,
  AUTH_FAILURE_ALERT_SUPPRESS_SECONDS,
  AUTH_FAILURE_ALERT_THRESHOLD,
  FOREIGN_ACCESS_ALERT_SUPPRESS_SECONDS,
  RATE_LIMIT_WINDOW_SECONDS,
} from "../domain/rate-limit";
import type { AppEnv, EventRow } from "../env";
import { runInBackground } from "./background";
import { postDirectMessage } from "./discord";

interface Suppression {
  key: string;
  seconds: number;
}

interface AlertPlan {
  /** 同じ内容を繰り返さないためのキーと時間。`null` なら毎回送る。 */
  suppression: Suppression | null;
  detail: AdminAlertDetail;
}

/** 背景処理に渡す、リクエストから取り出した値。 */
interface RequestFacts {
  db: Db;
  event: EventRow;
  displayName: string | null;
  at: number;
  country: string | null;
  asn: number | null;
  asOrganization: string | null;
}

/** `/e/:slug` 配下で viewer を解決できたリクエストが、日本以外からかを見る。 */
export function alertForeignAccess(c: Context<AppEnv>): void {
  const viewer = c.get("viewer");
  const cf = c.req.raw.cf;
  // `cf` はローカルやテストでは付かない。その場合は判断しない。
  if (!viewer || !cf || !isOutsideJapan(cf.country)) {
    return;
  }
  const isWrite = c.req.method !== "GET" && c.req.method !== "HEAD";
  const participantId = viewer.participant?.id ?? "unregistered";
  scheduleAdminAlert(c, async ({ event, country, asn }) => ({
    suppression: {
      key: `foreign:${event.id}:${participantId}:${country}:${asn}`,
      seconds: FOREIGN_ACCESS_ALERT_SUPPRESS_SECONDS,
    },
    detail: { type: "foreign-access", isWrite },
  }));
}

/** 認証の失敗を記録した後に呼ぶ。 */
export function alertAuthFailure(c: Context<AppEnv>, kind: AuthFailureKind): void {
  scheduleAdminAlert(c, async ({ db, event, at }) => {
    // 同時に届いた失敗を数え落とさないよう、記録した後にここで数え直す。
    const since = at - RATE_LIMIT_WINDOW_SECONDS;
    const count = await countEventFailures(db, event.id, since);
    if (count < AUTH_FAILURE_ALERT_THRESHOLD) {
      return null;
    }
    return {
      suppression: {
        key: `auth-failure:${event.id}`,
        seconds: AUTH_FAILURE_ALERT_SUPPRESS_SECONDS,
      },
      detail: { type: "auth-failures", kind, count },
    };
  });
}

export function alertOrganizerLogin(c: Context<AppEnv>): void {
  scheduleAdminAlert(c, async () => ({
    suppression: null,
    detail: { type: "organizer-login" },
  }));
}

/** `displayName` は復旧した参加者の表示名(リクエスト時点の viewer ではない)。 */
export function alertRecovery(c: Context<AppEnv>, displayName: string): void {
  scheduleAdminAlert(
    c,
    async () => ({ suppression: null, detail: { type: "recovery" } }),
    displayName,
  );
}

function scheduleAdminAlert(
  c: Context<AppEnv>,
  plan: (facts: RequestFacts) => Promise<AlertPlan | null>,
  displayName?: string,
): void {
  const botToken = c.env.DISCORD_BOT_TOKEN;
  const adminUserId = c.env.DISCORD_ADMIN_USER_ID;
  const event = c.get("event");
  if (!botToken || !adminUserId || !event) {
    return;
  }

  const cf = c.req.raw.cf;
  const facts: RequestFacts = {
    db: c.get("db"),
    event,
    displayName: displayName ?? c.get("viewer")?.participant?.displayName ?? null,
    at: nowSeconds(),
    country: typeof cf?.country === "string" ? cf.country : null,
    asn: typeof cf?.asn === "number" ? cf.asn : null,
    asOrganization: typeof cf?.asOrganization === "string" ? cf.asOrganization : null,
  };

  const task = (async () => {
    try {
      const planned = await plan(facts);
      if (planned) {
        await deliver(botToken, adminUserId, facts, planned);
      }
    } catch (err) {
      // DB の失敗などもユーザーの操作を巻き込まない。値はログに出さない。
      console.warn("admin alert failed", {
        error: err instanceof Error ? err.name : typeof err,
      });
    }
  })();
  runInBackground(c, task);
}

/** 抑止と上限を確認して送る。 */
async function deliver(
  botToken: string,
  adminUserId: string,
  facts: RequestFacts,
  { suppression, detail }: AlertPlan,
): Promise<void> {
  const { db, at } = facts;
  if (
    suppression &&
    !(await claimAdminAlert(db, suppression.key, at, suppression.seconds))
  ) {
    return;
  }

  let delivered = false;
  try {
    const sequence = await countAdminAlert(
      db,
      nowSeconds(),
      ADMIN_ALERT_WINDOW_SECONDS,
      ADMIN_ALERT_LIMIT_PER_HOUR,
    );
    if (sequence === null) {
      logUndelivered("rate limit", detail);
      return;
    }
    if (sequence > ADMIN_ALERT_LIMIT_PER_HOUR) {
      logUndelivered("rate limit", detail);
      await sendLimitNotice(db, botToken, adminUserId, detail);
      return;
    }
    delivered = await postDirectMessage(
      botToken,
      adminUserId,
      buildAdminAlertContent({
        detail,
        eventTitle: facts.event.title,
        displayName: facts.displayName,
        at,
        country: facts.country,
        asOrganization: facts.asOrganization,
      }),
    );
    if (!delivered) {
      logUndelivered("send failed", detail);
    }
  } finally {
    // 届かなかった警告は、抑止の時間いっぱい黙ったままにしない。
    if (!delivered && suppression) {
      await shortenAdminAlert(
        db,
        suppression.key,
        nowSeconds() + ADMIN_ALERT_RETRY_SECONDS,
      );
    }
  }
}

async function sendLimitNotice(
  db: Db,
  botToken: string,
  adminUserId: string,
  detail: AdminAlertDetail,
): Promise<void> {
  let sent = false;
  try {
    sent = await postDirectMessage(
      botToken,
      adminUserId,
      buildAdminAlertLimitContent(),
    );
  } finally {
    if (!sent) {
      logUndelivered("send failed", detail);
      await revertAdminAlertNotice(db, ADMIN_ALERT_LIMIT_PER_HOUR);
    }
  }
}

/**
 * 通知チャンネル向けの失敗と区別できる形で残す。値は出さず、警告の種類だけ
 * にする。
 */
function logUndelivered(
  reason: "rate limit" | "send failed",
  detail: AdminAlertDetail,
): void {
  console.warn("admin alert not delivered", { reason, type: detail.type });
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
