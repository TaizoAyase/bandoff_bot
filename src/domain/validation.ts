/**
 * 各フォームの入力検証。DB に触れない純粋関数。
 * 文言はすべて日本語。エラーはフィールド名をキーにした Record で返す。
 */

import { DURATION_MINUTES_OPTIONS } from "./duration";
import type { ScoreUrlInput } from "./score-urls";
import { STARTS_TIME_OPTIONS } from "./starts-time";
import { parseJstDateTimeLocal } from "./time";

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: Record<string, string> };

type FieldResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** 計画で定めた入力上限・件数上限。 */
export const LIMITS = {
  DISPLAY_NAME_MAX: 30,
  // イベントタイトルの上限は計画に明記がないため、曲名と同じ100文字を採用する。
  EVENT_TITLE_MAX: 100,
  SONG_TITLE_MAX: 100,
  ARTIST_MAX: 100,
  REF_URL_MAX: 500,
  /** 譜面URL1本の文字数上限。参考URLと同じ長さに揃える。 */
  SCORE_URL_MAX: 500,
  /** 譜面URL1本に付ける名前の文字数上限。曲カードに横並びで出るので短くする。 */
  SCORE_URL_LABEL_MAX: 20,
  SONG_KEY_MAX: 20,
  NOTES_MAX: 500,
  JOIN_CODE_MIN: 1,
  JOIN_CODE_MAX: 32,
  INSTRUMENT_NAME_MAX: 20,
  SLOT_NOTE_MAX: 50,
  REGION_MAX: 20,
  PLACE_MAX: 100,
  MAX_TAKES_PER_SONG: 5,
  MAX_SLOTS_PER_TAKE: 20,
  MAX_SONGS_PER_EVENT: 200,
  /**
   * イベント全体の枠(Slot)の総数の上限。曲一覧は表示とポーリングのたびに
   * 全枠を読むが、個別の上限だけだと最大20,000枠(200曲×5×20)になり、
   * 毎回読むには多すぎる。
   */
  MAX_SLOTS_PER_EVENT: 1000,
  /** 1曲に登録できる譜面URLの件数上限。 */
  MAX_SCORE_URLS_PER_SONG: 10,
} as const;

/**
 * 改行(`\r\n`/`\r`/`\n`)を含む C0 制御文字全般(`\x00`–`\x1F`、
 * `\x7F`)を半角スペースに置換する。
 *
 * `<input type="text">` に対応する単一行フィールド(表示名・曲名・楽器名・
 * イベント名・地域・場所など)にだけ適用すること。`notes` のような
 * textarea 由来の複数行フィールドにこれを通してはいけない(改行がその
 * フィールドの正当な内容のため)。
 *
 * 改行を落とす理由: これらの値は Discord 通知本文(1件1行のプレーン
 * テキスト、`src/domain/notify-message.ts` 参照)にそのまま埋め込まれる。
 * ブラウザの `<input type="text">` は改行入力を防ぐが、CSRF 検査は
 * Origin の一致しか見ていないため、生の HTTP POST を投げれば改行を含む
 * 値を送信できてしまう。表示名に改行を仕込むことで、2行目以降が別の
 * 正規の通知行に見える偽の通知を作れる(通知側でも同じ理由で潰している
 * が、DB に保存される値そのものからも落としておく)。
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字そのものを検出して潰すための意図的な正規表現。
const CONTROL_CHAR_PATTERN = /[\x00-\x1F\x7F]/g;

function stripControlChars(value: string): string {
  return value.replace(CONTROL_CHAR_PATTERN, " ");
}

function requiredText(value: string, max: number, label: string): FieldResult<string> {
  const trimmed = value.trim();
  if (trimmed === "") {
    return { ok: false, error: `${label}を入力してください` };
  }
  if (trimmed.length > max) {
    return { ok: false, error: `${label}は${max}文字以内で入力してください` };
  }
  return { ok: true, value: trimmed };
}

function optionalText(value: string, max: number, label: string): FieldResult<string> {
  const trimmed = value.trim();
  if (trimmed.length > max) {
    return { ok: false, error: `${label}は${max}文字以内で入力してください` };
  }
  return { ok: true, value: trimmed };
}

/** 表示名(参加者・主催者の名前)を検証する。 */
export function validateDisplayName(value: string): FieldResult<string> {
  return requiredText(stripControlChars(value), LIMITS.DISPLAY_NAME_MAX, "表示名");
}

/** イベントタイトルを検証する。 */
export function validateEventTitle(value: string): FieldResult<string> {
  return requiredText(stripControlChars(value), LIMITS.EVENT_TITLE_MAX, "イベント名");
}

/** 地域(必須)を検証する。 */
export function validateRegion(value: string): FieldResult<string> {
  return requiredText(stripControlChars(value), LIMITS.REGION_MAX, "地域");
}

/** 開催場所を検証する。 */
export function validatePlace(value: string): FieldResult<string> {
  return requiredText(stripControlChars(value), LIMITS.PLACE_MAX, "場所");
}

/** 曲名を検証する。 */
export function validateSongTitle(value: string): FieldResult<string> {
  return requiredText(stripControlChars(value), LIMITS.SONG_TITLE_MAX, "曲名");
}

/** アーティスト名(任意)を検証する。 */
export function validateArtist(value: string): FieldResult<string> {
  return optionalText(stripControlChars(value), LIMITS.ARTIST_MAX, "アーティスト");
}

/** キー(任意)を検証する。 */
export function validateSongKey(value: string): FieldResult<string> {
  return optionalText(stripControlChars(value), LIMITS.SONG_KEY_MAX, "キー");
}

/**
 * 備考(任意)を検証する。曲・イベント共通。textarea 由来の複数行
 * フィールドなので、`stripControlChars` を通さず改行を保持する。
 */
export function validateNotes(value: string): FieldResult<string> {
  return optionalText(value, LIMITS.NOTES_MAX, "備考");
}

/** 枠のメモ(任意)を検証する。 */
export function validateSlotNote(value: string): FieldResult<string> {
  return optionalText(stripControlChars(value), LIMITS.SLOT_NOTE_MAX, "メモ");
}

/**
 * http/https の URL(任意)を検証する共通ヘルパ。空文字は許可し、
 * 上限文字数とエラー文言に出すラベルを呼び出し側から渡す。
 */
function httpUrl(value: string, max: number, label: string): FieldResult<string> {
  const trimmed = value.trim();
  if (trimmed === "") {
    return { ok: true, value: "" };
  }
  if (trimmed.length > max) {
    return { ok: false, error: `${label}は${max}文字以内で入力してください` };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `${label}の形式が正しくありません` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error: `${label}はhttpまたはhttpsのURLを入力してください`,
    };
  }
  return { ok: true, value: trimmed };
}

/** 参考URL(任意)を検証する。http/https のみ許可する。 */
export function validateRefUrl(value: string): FieldResult<string> {
  return httpUrl(value, LIMITS.REF_URL_MAX, "参考URL");
}

/** 合言葉の照合・保存用の正規化。NFKC 正規化 + 前後空白除去。大文字小文字は区別する。 */
export function normalizeJoinCode(value: string): string {
  return value.normalize("NFKC").trim();
}

/** 合言葉を検証する(1〜32文字)。 */
export function validateJoinCode(value: string): FieldResult<string> {
  const normalized = normalizeJoinCode(value);
  if (
    normalized.length < LIMITS.JOIN_CODE_MIN ||
    normalized.length > LIMITS.JOIN_CODE_MAX
  ) {
    return {
      ok: false,
      error: `合言葉は${LIMITS.JOIN_CODE_MIN}〜${LIMITS.JOIN_CODE_MAX}文字で入力してください`,
    };
  }
  return { ok: true, value: normalized };
}

const STARTS_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * 開催日(`<input type="date">` の値)を検証する。`YYYY-MM-DD` 形式であることに
 * 加え、実在する日付であることを確認する。`Date.UTC` は月日がロールオーバー
 * する(例: 2026-02-30 → 2026-03-02)ため、生成した `Date` の各フィールドを
 * 読み戻して入力値と一致するかまで確認する。
 */
export function validateStartsDate(value: string): FieldResult<string> {
  const trimmed = value.trim();
  if (trimmed === "") {
    return { ok: false, error: "開催日を入力してください" };
  }
  const match = STARTS_DATE_PATTERN.exec(trimmed);
  if (!match) {
    return { ok: false, error: "開催日の形式が正しくありません" };
  }
  const [, yearStr, monthStr, dayStr] = match;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const date = new Date(Date.UTC(year, month - 1, day));
  const rolledOver =
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day;
  if (rolledOver) {
    return { ok: false, error: "開催日の形式が正しくありません" };
  }
  return { ok: true, value: trimmed };
}

/**
 * 開始時刻(`<select>` の値)を検証する。`<select>` の値は改竄されうるため、
 * 15分刻み96択の許可リストと厳密に照合する。この許可リストが唯一の防御であり、
 * `datetime-local` 時代に作られた15分刻みでない値(旧データ)を主催者が
 * 選び直さずに送信した場合も、ここで拒否する
 * (旧データの扱いは `src/domain/starts-time.ts` を参照)。
 */
export function validateStartsTime(value: string): FieldResult<string> {
  if (value.trim() === "") {
    return { ok: false, error: "開始時刻を選んでください" };
  }
  if (!STARTS_TIME_OPTIONS.includes(value)) {
    return { ok: false, error: "開始時刻を15分刻みで選び直してください" };
  }
  return { ok: true, value };
}

/** 長さ(分、`<select>` の値)を検証する。空文字は未設定(null)を意味する。 */
export function validateDurationMinutes(value: string): FieldResult<number | null> {
  const trimmed = value.trim();
  if (trimmed === "") {
    return { ok: true, value: null };
  }
  const parsed = Number(trimmed);
  // select の値は改竄されうるため、許可リストと厳密に照合する。
  if (!DURATION_MINUTES_OPTIONS.includes(parsed)) {
    return { ok: false, error: "長さの値が不正です" };
  }
  return { ok: true, value: parsed };
}

export interface NewEventFormInput {
  title: string;
  region: string;
  startsDate: string;
  startsTime: string;
  durationMinutes: string;
  place: string;
  notes: string;
  joinCode: string;
  organizerDisplayName: string;
  /**
   * Discord の `/bandoff` コマンドから開けるようにするか。チェックボックスは
   * 未チェックだとキー自体が送られてこないため、呼び出し側(ルート)で
   * `body.discordEnabled === "on"` まで変換してから渡すこと(検証の余地が
   * ないブール値のため、他フィールドと違い形式エラーは発生しない)。
   */
  discordEnabled: boolean;
}

export interface NewEventFormValue {
  title: string;
  region: string;
  startsAt: number;
  durationMinutes: number | null;
  place: string;
  notes: string;
  joinCode: string;
  organizerDisplayName: string;
  discordEnabled: boolean;
}

/** `/new` のイベント作成フォームを検証する。 */
export function validateNewEventForm(
  input: NewEventFormInput,
): ValidationResult<NewEventFormValue> {
  const errors: Record<string, string> = {};

  const title = validateEventTitle(input.title);
  if (!title.ok) errors.title = title.error;

  const region = validateRegion(input.region);
  if (!region.ok) errors.region = region.error;

  const startsDate = validateStartsDate(input.startsDate);
  if (!startsDate.ok) errors.startsDate = startsDate.error;

  const startsTime = validateStartsTime(input.startsTime);
  if (!startsTime.ok) errors.startsTime = startsTime.error;

  const durationMinutes = validateDurationMinutes(input.durationMinutes);
  if (!durationMinutes.ok) errors.durationMinutes = durationMinutes.error;

  const place = validatePlace(input.place);
  if (!place.ok) errors.place = place.error;

  const notes = validateNotes(input.notes);
  if (!notes.ok) errors.notes = notes.error;

  const joinCode = validateJoinCode(input.joinCode);
  if (!joinCode.ok) errors.joinCode = joinCode.error;

  const organizerDisplayName = validateDisplayName(input.organizerDisplayName);
  if (!organizerDisplayName.ok) {
    errors.organizerDisplayName = organizerDisplayName.error;
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  // 上の各 if で ok を確認済みだが、TypeScript の narrowing が
  // オブジェクトプロパティ越しには効かないためここで再度絞り込む。
  if (
    !title.ok ||
    !region.ok ||
    !startsDate.ok ||
    !startsTime.ok ||
    !durationMinutes.ok ||
    !place.ok ||
    !notes.ok ||
    !joinCode.ok ||
    !organizerDisplayName.ok
  ) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      title: title.value,
      region: region.value,
      startsAt: parseJstDateTimeLocal(`${startsDate.value}T${startsTime.value}`),
      durationMinutes: durationMinutes.value,
      place: place.value,
      notes: notes.value,
      joinCode: joinCode.value,
      organizerDisplayName: organizerDisplayName.value,
      discordEnabled: input.discordEnabled,
    },
  };
}

export type EventStatus = "upcoming" | "closed";

function validateEventStatus(value: string): FieldResult<EventStatus> {
  if (value === "upcoming" || value === "closed") {
    return { ok: true, value };
  }
  return { ok: false, error: "募集状況の値が不正です" };
}

export interface EventEditFormInput {
  title: string;
  region: string;
  startsDate: string;
  startsTime: string;
  durationMinutes: string;
  place: string;
  notes: string;
  status: string;
  /** `NewEventFormInput.discordEnabled` と同じく、ルート側で変換済みの値。 */
  discordEnabled: boolean;
}

export interface EventEditFormValue {
  title: string;
  region: string;
  startsAt: number;
  durationMinutes: number | null;
  place: string;
  notes: string;
  status: EventStatus;
  discordEnabled: boolean;
}

/** 主催者画面(`/organizer/event`)のイベント編集フォームを検証する。 */
export function validateEventEditForm(
  input: EventEditFormInput,
): ValidationResult<EventEditFormValue> {
  const errors: Record<string, string> = {};

  const title = validateEventTitle(input.title);
  if (!title.ok) errors.title = title.error;

  const region = validateRegion(input.region);
  if (!region.ok) errors.region = region.error;

  const startsDate = validateStartsDate(input.startsDate);
  if (!startsDate.ok) errors.startsDate = startsDate.error;

  const startsTime = validateStartsTime(input.startsTime);
  if (!startsTime.ok) errors.startsTime = startsTime.error;

  const durationMinutes = validateDurationMinutes(input.durationMinutes);
  if (!durationMinutes.ok) errors.durationMinutes = durationMinutes.error;

  const place = validatePlace(input.place);
  if (!place.ok) errors.place = place.error;

  const notes = validateNotes(input.notes);
  if (!notes.ok) errors.notes = notes.error;

  const status = validateEventStatus(input.status);
  if (!status.ok) errors.status = status.error;

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  if (
    !title.ok ||
    !region.ok ||
    !startsDate.ok ||
    !startsTime.ok ||
    !durationMinutes.ok ||
    !place.ok ||
    !notes.ok ||
    !status.ok
  ) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      title: title.value,
      region: region.value,
      startsAt: parseJstDateTimeLocal(`${startsDate.value}T${startsTime.value}`),
      durationMinutes: durationMinutes.value,
      place: place.value,
      notes: notes.value,
      status: status.value,
      discordEnabled: input.discordEnabled,
    },
  };
}

export interface SongFormInput {
  title: string;
  artist: string;
  refUrl: string;
  songKey: string;
  notes: string;
}

export interface SongFormValue {
  title: string;
  artist: string;
  refUrl: string;
  songKey: string;
  notes: string;
}

/** 曲の登録・編集フォームを検証する。 */
export function validateSongForm(
  input: SongFormInput,
): ValidationResult<SongFormValue> {
  const errors: Record<string, string> = {};

  const title = validateSongTitle(input.title);
  if (!title.ok) errors.title = title.error;

  const artist = validateArtist(input.artist);
  if (!artist.ok) errors.artist = artist.error;

  const refUrl = validateRefUrl(input.refUrl);
  if (!refUrl.ok) errors.refUrl = refUrl.error;

  const songKey = validateSongKey(input.songKey);
  if (!songKey.ok) errors.songKey = songKey.error;

  const notes = validateNotes(input.notes);
  if (!notes.ok) errors.notes = notes.error;

  if (!title.ok || !artist.ok || !refUrl.ok || !songKey.ok || !notes.ok) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      title: title.value,
      artist: artist.value,
      refUrl: refUrl.value,
      songKey: songKey.value,
      notes: notes.value,
    },
  };
}

export interface ParticipantFormInput {
  displayName: string;
}

export interface ParticipantFormValue {
  displayName: string;
}

/** 参加者登録・プロフィール編集フォームの表示名部分を検証する。 */
export function validateParticipantForm(
  input: ParticipantFormInput,
): ValidationResult<ParticipantFormValue> {
  const displayName = validateDisplayName(input.displayName);
  if (!displayName.ok) {
    return { ok: false, errors: { displayName: displayName.error } };
  }
  return { ok: true, value: { displayName: displayName.value } };
}

/**
 * 曲登録時のパート構成(複数枠の楽器名)を検証する。
 * 空欄の行は無視する(クライアント側の増減操作で空行が紛れ込んでも無害にする)。
 */
export function validateSongSlots(
  rawInstruments: string[],
): ValidationResult<string[]> {
  const trimmed = rawInstruments
    .map((v) => stripControlChars(v).trim())
    .filter((v) => v !== "");

  if (trimmed.length === 0) {
    return { ok: false, errors: { instruments: "パートを1つ以上追加してください" } };
  }
  if (trimmed.length > LIMITS.MAX_SLOTS_PER_TAKE) {
    return {
      ok: false,
      errors: { instruments: `パートは${LIMITS.MAX_SLOTS_PER_TAKE}個までです` },
    };
  }
  for (const instrument of trimmed) {
    if (instrument.length > LIMITS.INSTRUMENT_NAME_MAX) {
      return {
        ok: false,
        errors: {
          instruments: `楽器名は${LIMITS.INSTRUMENT_NAME_MAX}文字以内で入力してください`,
        },
      };
    }
  }
  return { ok: true, value: trimmed };
}

/**
 * 曲の譜面URL(複数)とその任意の名前を検証する。空行は無視し、任意項目
 * なので0件も許可する。
 *
 * URLの配列と名前の配列を別々に受け取らず、ペア済みの配列
 * (`ScoreUrlInput[]`)を受け取るのは行のずれを構造的に防ぐため。生の2配列を
 * 受け取ると、それぞれを `filter` で詰めた瞬間に n 番目同士の対応が崩れる
 * (片方だけ空行が落ちる)。組にしてから渡す形なら、以降どう絞り込んでも
 * URL と名前が離れようがない。組にする責務は `zipScoreUrlRows` の1箇所に閉じる。
 *
 * 重複除去は **`(url, label)` の組の完全一致** でのみ行う(先勝ち)。以前は
 * 「ラベルを持たないため同じURLが複数行あっても情報が増えない」を根拠に URL
 * 単独で除去していたが、名前を持てるようになった今は同じURLに別の名前を付ける
 * のが意味のある入力(例: 1つのPDFに「ギター」と「ベース」の2行)なので、
 * 組が完全に一致する行だけを落とす。`new URL()` による正規化をせず、
 * ユーザーの入力を黙って書き換えないのは従来どおり。
 *
 * エラーは view 側(`<FieldError message={errors.scoreUrls} />`)に合わせて
 * すべて `scoreUrls` の1キーに集約する。
 */
export function validateScoreUrls(
  rows: readonly ScoreUrlInput[],
): ValidationResult<ScoreUrlInput[]> {
  // url は既存のURL項目と揃えて trim のみ(`stripControlChars` は通さない)。
  // label は `<input type="text">` 由来の単一行フィールドなので、
  // `validateSlotNote` 等と同じく `stripControlChars` を通してから trim する。
  const normalized = rows.map((row) => ({
    url: row.url.trim(),
    label: stripControlChars(row.label).trim(),
  }));

  if (normalized.some((row) => row.url === "" && row.label !== "")) {
    return {
      ok: false,
      errors: { scoreUrls: "名前を入力した行には譜面URLも入力してください" },
    };
  }

  // url が空の行を落とす。この時点で名前も空であることは上で確認済みなので、
  // フォームの起点の空行(両方空)だけが黙って消える。
  const filled = normalized.filter((row) => row.url !== "");

  const deduped: ScoreUrlInput[] = [];
  for (const row of filled) {
    const duplicated = deduped.some(
      (kept) => kept.url === row.url && kept.label === row.label,
    );
    if (!duplicated) {
      deduped.push(row);
    }
  }

  // 件数上限は重複除去後の件数で数える。各行の中身の検証より前に置くのは、
  // 11行送ったときに「10件までです」を先に返すため(1行目が不正URLでも
  // 件数超過の方を優先する)。
  if (deduped.length > LIMITS.MAX_SCORE_URLS_PER_SONG) {
    return {
      ok: false,
      errors: {
        scoreUrls: `譜面URLは${LIMITS.MAX_SCORE_URLS_PER_SONG}件までです`,
      },
    };
  }

  for (const row of deduped) {
    const urlResult = httpUrl(row.url, LIMITS.SCORE_URL_MAX, "譜面URL");
    if (!urlResult.ok) {
      return { ok: false, errors: { scoreUrls: urlResult.error } };
    }
    const labelResult = optionalText(
      row.label,
      LIMITS.SCORE_URL_LABEL_MAX,
      "譜面の名前",
    );
    if (!labelResult.ok) {
      return { ok: false, errors: { scoreUrls: labelResult.error } };
    }
  }

  return { ok: true, value: deduped };
}

export interface SlotFormInput {
  instrument: string;
  note: string;
}

export interface SlotFormValue {
  instrument: string;
  note: string;
}

/** 枠の追加フォームを検証する。 */
export function validateSlotForm(
  input: SlotFormInput,
): ValidationResult<SlotFormValue> {
  const errors: Record<string, string> = {};

  const instrument = requiredText(
    stripControlChars(input.instrument),
    LIMITS.INSTRUMENT_NAME_MAX,
    "楽器",
  );
  if (!instrument.ok) errors.instrument = instrument.error;

  const note = validateSlotNote(input.note);
  if (!note.ok) errors.note = note.error;

  if (!instrument.ok || !note.ok) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: { instrument: instrument.value, note: note.value },
  };
}
