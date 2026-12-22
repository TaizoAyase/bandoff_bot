/**
 * Discord Bot API への `fetch` 送信だけを担う。ペイロードの組み立て
 * (通知するかどうかの判断・本文生成)は呼び出し側(entry-changed.ts など)の
 * 責務で、ここでは宛先と本文を渡されたとおりに送るだけにする。
 */

import { isValidDiscordSnowflake } from "../domain/discord";

const API_BASE_URL = "https://discord.com/api/v10";

const USER_AGENT = "DiscordBot (bandoff, 0.4.4)";

/** Bot 送信のタイムアウト。fire-and-forget なので短めでよい。 */
const BOT_REQUEST_TIMEOUT_MS = 5000;

/** チャンネル ID(snowflake)は10進数の数字列のみ。 */
const CHANNEL_ID_PATTERN = /^\d{1,20}$/;

/**
 * Bot として1チャンネルにテキストを1通 POST する。
 *
 * `channelId` は URL に直接埋め込むため、事前に snowflake の形式
 * (`/^\d{1,20}$/`)であることを検証する。設定ミスでこの値に別の文字列が
 * 入っていた場合に、意図しない Discord API エンドポイントを叩いてしまう
 * のを防ぐため。一致しなければ送信せず `console.warn` のみ残す
 * (値そのものはログに出さない)。
 *
 * `allowed_mentions: { parse: [] }` は必須。表示名・曲名はユーザーが自由に
 * 入力できるため、これが無いと `@everyone` 等のメンションが実際に発火し、
 * サーバー全体への一斉通知を撃たれてしまう。
 *
 * `flags: 4`(`SUPPRESS_EMBEDS`)も必須。場所・曲名などに URL が入ると
 * Discord がリンクプレビューを展開しようとし、Discord のプロキシがその
 * URL を取得しにいく(仕様2.2で OGP を出さないのと同じ理由の、通知本文側)。
 *
 * 通知の失敗でユーザーのエントリー操作を巻き込んで 500 にしてはいけないため、
 * 非 2xx・例外のどちらも投げずに `console.warn` へ握りつぶし、成否は
 * 戻り値で返す。
 * `botToken`(Bot として投稿する資格情報)・`channelId`・`content`(参加者の
 * 表示名を含む)はログに出さない。`[observability] enabled = true` の間は
 * ここでの出力も Cloudflare 側の invocation log に残るため。
 */
export async function postChannelMessage(
  botToken: string,
  channelId: string,
  content: string,
): Promise<boolean> {
  if (!CHANNEL_ID_PATTERN.test(channelId)) {
    console.warn("discord notify failed", { reason: "invalid channel id" });
    return false;
  }
  try {
    const response = await postAsBot(botToken, `/channels/${channelId}/messages`, {
      content,
      allowed_mentions: { parse: [] },
      flags: 4,
    });
    if (!response.ok) {
      console.warn("discord notify failed", { status: response.status });
    }
    return response.ok;
  } catch (err) {
    logError(err);
    return false;
  }
}

/**
 * Bot からユーザー1人へ DM を1通送る。送れたら `true`。
 *
 * 宛先をチャンネル ID ではなくユーザー ID で受け取るのは、設定ミスがあっても
 * サーバーのチャンネルに投稿されないようにするため。DM チャンネルを開く API は
 * 既にあればそれを返すので、毎回呼んでよい。失敗の扱いとログに値を出さない
 * 方針は `postChannelMessage` と同じ。
 */
export async function postDirectMessage(
  botToken: string,
  userId: string,
  content: string,
): Promise<boolean> {
  if (!isValidDiscordSnowflake(userId)) {
    console.warn("discord notify failed", { reason: "invalid user id" });
    return false;
  }
  let channelId: string;
  try {
    const response = await postAsBot(botToken, "/users/@me/channels", {
      recipient_id: userId,
    });
    if (!response.ok) {
      console.warn("discord notify failed", { status: response.status });
      return false;
    }
    const data: unknown = await response.json();
    if (
      typeof data !== "object" ||
      data === null ||
      !("id" in data) ||
      typeof data.id !== "string"
    ) {
      console.warn("discord notify failed", { reason: "invalid dm channel" });
      return false;
    }
    channelId = data.id;
  } catch (err) {
    logError(err);
    return false;
  }
  return postChannelMessage(botToken, channelId, content);
}

function postAsBot(botToken: string, path: string, body: object): Promise<Response> {
  return fetch(`${API_BASE_URL}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bot ${botToken}`,
      "content-type": "application/json",
      "user-agent": USER_AGENT,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(BOT_REQUEST_TIMEOUT_MS),
  });
}

function logError(err: unknown): void {
  console.warn("discord notify failed", {
    error: err instanceof Error ? err.name : typeof err,
  });
}
