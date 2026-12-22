/**
 * 管理者への警告(DM)の本文を組み立てる純粋関数。env / DB / fetch には
 * 触れない(送信は src/notify/admin-alert.ts + discord.ts)。
 *
 * IP アドレス・slug・URL・合言葉やキーなどの入力値は載せないため、この
 * 入力型にもフィールドとして持たせない。
 */

import type { AuthFailureKind } from "../db/queries/auth-failures";
import { CONTROL_CHAR_PATTERN, escapeMarkdown, truncate } from "./notify-text";
import { formatJst } from "./time";

export type AdminAlertDetail =
  | { type: "foreign-access"; isWrite: boolean }
  | { type: "auth-failures"; kind: AuthFailureKind; count: number }
  | { type: "organizer-login" }
  | { type: "recovery" };

export interface AdminAlertInput {
  detail: AdminAlertDetail;
  eventTitle: string;
  /** 参加者が特定できないときは `null`。 */
  displayName: string | null;
  /** UTC エポック秒。 */
  at: number;
  /** 国コード。分からなければ `null`。 */
  country: string | null;
  /** 回線事業者名。分からなければ `null`。 */
  asOrganization: string | null;
}

const AUTH_FAILURE_LABELS: Record<AuthFailureKind, string> = {
  join_code: "合言葉",
  organizer_key: "主催者キー",
  recovery_key: "引き継ぎコード",
};

const UNKNOWN_LABEL = "不明";

/**
 * 本文に載せる利用者の入力値と回線事業者名の、1つあたりの長さの上限。
 * 本文全体の切り詰めでインラインコードの閉じが欠けないようにする。
 */
const VALUE_MAX_LENGTH = 100;

/**
 * 利用者が入力した値を文字どおりに表示するため、インラインコードにする。
 * コード内ではバックスラッシュがそのまま見えるので `escapeMarkdown` は
 * 使わない。表示できる文字が無ければ `fallback` をそのまま返す。
 */
function formatValue(value: string, fallback: string): string {
  const cleaned = value.replace(CONTROL_CHAR_PATTERN, " ").replaceAll("`", "'").trim();
  if (cleaned === "") {
    return fallback;
  }
  // サロゲートペアを分割しないよう、コードポイント単位で数える。
  const chars = Array.from(cleaned);
  const shortened =
    chars.length > VALUE_MAX_LENGTH
      ? `${chars.slice(0, VALUE_MAX_LENGTH).join("")}…`
      : cleaned;
  return `\`${shortened}\``;
}

/** 日本からのアクセスでなければ `true`(国が分からない場合も含む)。 */
export function isOutsideJapan(country: unknown): boolean {
  return country !== "JP";
}

/**
 * 国コードを「アメリカ合衆国(US)」の形にする。日本語名に変換できなければ
 * コードのまま返す。
 */
export function formatCountry(country: string | null): string {
  if (!country) {
    return UNKNOWN_LABEL;
  }
  try {
    const name = new Intl.DisplayNames(["ja"], {
      type: "region",
      fallback: "none",
    }).of(country);
    return name ? `${name}(${country})` : country;
  } catch {
    // `T1` のように地域コードの形式でない値は RangeError になる。
    return country;
  }
}

function headline(detail: AdminAlertDetail): string {
  switch (detail.type) {
    case "foreign-access":
      return "日本以外からのアクセスがありました";
    case "auth-failures":
      return `認証の失敗が続いています(10分間に${detail.count}回、最後は${AUTH_FAILURE_LABELS[detail.kind]})`;
    case "organizer-login":
      return "主催者ログインがありました";
    case "recovery":
      return "引き継ぎコードでの復旧がありました";
  }
}

function operation(detail: AdminAlertDetail): string {
  switch (detail.type) {
    case "foreign-access":
      return detail.isWrite ? "書き込み" : "ページの表示";
    case "auth-failures":
      return `${AUTH_FAILURE_LABELS[detail.kind]}の入力`;
    case "organizer-login":
      return "主催者ログイン";
    case "recovery":
      return "引き継ぎコードでの復旧";
  }
}

export function buildAdminAlertContent(input: AdminAlertInput): string {
  const actor =
    input.displayName === null
      ? "未登録の人"
      : formatValue(input.displayName, "(名前なし)");
  const organization = formatValue(input.asOrganization ?? "", UNKNOWN_LABEL);
  return truncate(
    [
      `【管理者向け】${headline(input.detail)}`,
      `- イベント: ${formatValue(input.eventTitle, "(名前なし)")}`,
      `- 参加者: ${actor}`,
      `- 日時: ${formatJst(input.at)}(JST)`,
      `- 操作: ${operation(input.detail)}`,
      `- 国: ${escapeMarkdown(formatCountry(input.country))}`,
      `- 回線: ${organization}`,
    ].join("\n"),
  );
}

/** 上限を超えたときに、警告の代わりに1通だけ送る案内。 */
export function buildAdminAlertLimitContent(): string {
  return "【管理者向け】警告が多いため、最大1時間、通知を止めます。Cloudflare の管理画面でアクセス数を確認してください";
}
