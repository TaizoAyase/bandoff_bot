import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createDb } from "../../src/db/client";
import { loadEventTree } from "../../src/db/queries/songs";
import {
  assignment,
  event as eventTable,
  participant,
  slot,
  song,
  take,
} from "../../src/db/schema";
import { newId } from "../../src/domain/ids";
import { LIMITS } from "../../src/domain/validation";
import {
  createEvent,
  createSlot,
  createSong,
  createTake,
  editSong,
  extractSongId,
  joinAsViewer,
  registerParticipant,
} from "../helpers";

/**
 * D1 は1クエリのバインド変数が100個まで。曲・Take・枠の合計が100を超える
 * イベントでも画面が動くこと、およびイベント全体の枠の総数の上限を検証する。
 * 大量のデータは HTTP を叩かず、変数が100を超えないよう分割して直接入れる。
 */

type Created = Awaited<ReturnType<typeof createEvent>>;

function chunks<T>(rows: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < rows.length; i += size) {
    result.push(rows.slice(i, i + size));
  }
  return result;
}

async function eventAndOrganizer(
  slug: string,
): Promise<{ eventId: string; organizerId: string }> {
  const db = createDb(env.DB);
  const [ev] = await db.select().from(eventTable).where(eq(eventTable.slug, slug));
  if (!ev) throw new Error("event not found");
  const [org] = await db
    .select()
    .from(participant)
    .where(eq(participant.eventId, ev.id));
  if (!org) throw new Error("organizer participant not found");
  return { eventId: ev.id, organizerId: org.id };
}

/**
 * `slotCounts` の要素1つにつき「Take を1つだけ持つ曲」を作り、その Take に
 * 指定の数の枠を入れる。曲の created_at は作成順に1秒ずつずらす。
 */
async function seedSongs(
  slug: string,
  slotCounts: number[],
): Promise<{ songId: string; takeId: string }[]> {
  const db = createDb(env.DB);
  const { eventId, organizerId } = await eventAndOrganizer(slug);
  const base = Math.floor(Date.now() / 1000);
  const songs = slotCounts.map((_, i) => ({
    id: newId(),
    eventId,
    title: `大量曲${i}`,
    proposedBy: organizerId,
    createdAt: base + i,
  }));
  const takes = songs.map((s) => ({
    id: newId(),
    songId: s.id,
    sortOrder: 1,
    createdBy: organizerId,
    createdAt: base,
  }));
  const slots = takes.flatMap((t, i) =>
    Array.from({ length: slotCounts[i] ?? 0 }, (_, k) => ({
      id: newId(),
      takeId: t.id,
      instrument: "Gt",
      sortOrder: k + 1,
      createdBy: organizerId,
      createdAt: base,
    })),
  );
  // 1文あたりのバインド変数が100以下になるよう、列数から行数を決める。
  for (const part of chunks(songs, 10)) await db.insert(song).values(part);
  for (const part of chunks(takes, 16)) await db.insert(take).values(part);
  for (const part of chunks(slots, 14)) await db.insert(slot).values(part);
  return songs.map((s, i) => ({ songId: s.id, takeId: takes[i]?.id ?? "" }));
}

async function eventSlotCount(slug: string): Promise<number> {
  const { eventId } = await eventAndOrganizer(slug);
  const tree = await loadEventTree(createDb(env.DB), eventId);
  return tree.reduce((n, s) => n + s.takes.reduce((m, t) => m + t.slots.length, 0), 0);
}

/** 参加者(主催者ではない)を1人登録したクライアントを返す。 */
async function registerMember(created: Created, displayName: string) {
  const client = await joinAsViewer(created.slug, created.joinCode);
  await registerParticipant(client, created.slug, { displayName });
  return client;
}

describe("合計が100を超えるイベントの表示", () => {
  it("20枠×6曲(枠120)でも各画面が200で返り、全曲・全枠が出る", async () => {
    const created = await createEvent();
    await seedSongs(created.slug, [20, 20, 20, 20, 20, 20]);
    const member = await registerMember(created, "参加者");
    const base = `/e/${created.slug}`;

    for (const path of [`${base}/`, `${base}/fragments/songs`, `${base}/me`]) {
      const response = await member.get(path);
      expect(response.status, path).toBe(200);
    }
    const settings = await member.get(`${base}/settings`);
    expect(settings.status).toBe(200);

    for (const path of [`${base}/participants`, `${base}/export.json`]) {
      const response = await created.client.get(path);
      expect(response.status, path).toBe(200);
    }

    const exported = (await (
      await created.client.get(`${base}/export.json`)
    ).json()) as {
      songs: { takes: { slots: unknown[] }[] }[];
    };
    expect(exported.songs).toHaveLength(6);
    expect(exported.songs.flatMap((s) => s.takes.flatMap((t) => t.slots))).toHaveLength(
      120,
    );
  });

  it("曲だけが100を超えても(120曲)表示でき、曲は作成順に並ぶ", async () => {
    const created = await createEvent();
    await seedSongs(
      created.slug,
      Array.from({ length: 120 }, () => 1),
    );
    const { eventId } = await eventAndOrganizer(created.slug);

    const tree = await loadEventTree(createDb(env.DB), eventId);
    expect(tree.map((s) => s.title)).toEqual(
      Array.from({ length: 120 }, (_, i) => `大量曲${i}`),
    );
    const response = await created.client.get(`/e/${created.slug}/`);
    expect(response.status).toBe(200);
  });

  it("主催者以外の取りやめ(POST /settings/withdraw)が動く", async () => {
    const created = await createEvent();
    await seedSongs(created.slug, [20, 20, 20, 20, 20, 20]);
    const member = await registerMember(created, "取りやめる人");

    const response = await member.post(`/e/${created.slug}/settings/withdraw`);
    expect(response.status).toBe(200);
  });
});

describe("曲・Take の作成と枠の一括 insert", () => {
  it("20枠の曲を作成でき、その Take を追加すると20枠が複製される", async () => {
    const created = await createEvent();
    const member = await registerMember(created, "参加者");
    const instruments = Array.from({ length: 20 }, () => "Gt");

    const response = await createSong(member, created.slug, {
      title: "20枠の曲",
      instruments,
    });
    expect(response.status).toBe(303);
    const songId = extractSongId(response);

    const takeResponse = await createTake(member, created.slug, songId);
    expect(takeResponse.status).toBe(303);

    const { eventId } = await eventAndOrganizer(created.slug);
    const tree = await loadEventTree(createDb(env.DB), eventId);
    const found = tree.find((s) => s.id === songId);
    expect(found?.takes.map((t) => t.slots.length)).toEqual([20, 20]);
  });
});

describe("イベント全体の枠の総数の上限", () => {
  const MAX = LIMITS.MAX_SLOTS_PER_EVENT;

  it("上限の値は1000", () => {
    expect(MAX).toBe(1000);
  });

  it("POST /songs: ちょうど上限になる登録は通り、1つでも超えると400で入力を保つ", async () => {
    const created = await createEvent();
    const member = await registerMember(created, "参加者");
    // 既存 MAX - 5 枠 + 新しい曲の5枠 = ちょうど上限。
    await seedSongs(created.slug, fullSlots(MAX - 5));

    const ok = await createSong(member, created.slug, { title: "ちょうど上限" });
    expect(ok.status).toBe(303);
    expect(await eventSlotCount(created.slug)).toBe(MAX);

    const over = await createSong(member, created.slug, {
      title: "上限超えの曲",
      artist: "保持されるアーティスト",
      instruments: ["Gt", "Ba"],
    });
    expect(over.status).toBe(400);
    const html = await over.text();
    expect(html).toContain(`イベント全体の枠は${MAX}個まで`);
    expect(html).toContain("上限超えの曲");
    expect(html).toContain("保持されるアーティスト");
    expect(await eventSlotCount(created.slug)).toBe(MAX);
  });

  it("POST /songs/:id/takes: Take1 の枠数を足してちょうど上限なら通り、超えると400", async () => {
    const created = await createEvent();
    const member = await registerMember(created, "参加者");
    // 5枠の曲を1つ作り、残りを埋めて MAX - 5 の状態にする。
    const songId = extractSongId(await createSong(member, created.slug));
    await seedSongs(created.slug, fullSlots(MAX - 10));

    const ok = await createTake(member, created.slug, songId);
    expect(ok.status).toBe(303);
    expect(await eventSlotCount(created.slug)).toBe(MAX);

    const over = await createTake(member, created.slug, songId);
    expect(over.status).toBe(400);
    expect(await over.text()).toContain(`イベント全体の枠は${MAX}個まで`);
    expect(await eventSlotCount(created.slug)).toBe(MAX);
  });

  it("POST /takes/:id/slots: 1つ足してちょうど上限なら通り、超えると400", async () => {
    const created = await createEvent();
    const member = await registerMember(created, "参加者");
    const [target] = await seedSongs(created.slug, [1]);
    if (!target) throw new Error("expected a seeded song");
    await seedSongs(created.slug, fullSlots(MAX - 2));

    const ok = await createSlot(member, created.slug, target.takeId, {
      instrument: "Pf",
    });
    expect(ok.status).toBe(303);
    expect(await eventSlotCount(created.slug)).toBe(MAX);

    const over = await createSlot(member, created.slug, target.takeId, {
      instrument: "Sax",
      note: "保持されるメモ",
    });
    expect(over.status).toBe(400);
    const html = await over.text();
    expect(html).toContain(`イベント全体の枠は${MAX}個まで`);
    expect(html).toContain('value="Sax"');
    expect(html).toContain('value="保持されるメモ"');
    expect(await eventSlotCount(created.slug)).toBe(MAX);
  });

  it("POST /takes/:id/slots: Take の枠の上限を超えると400で入力を保つ", async () => {
    const created = await createEvent();
    const member = await registerMember(created, "参加者");
    const [target] = await seedSongs(created.slug, [LIMITS.MAX_SLOTS_PER_TAKE]);
    if (!target) throw new Error("expected a seeded song");

    const over = await createSlot(member, created.slug, target.takeId, {
      instrument: "Sax",
      note: "保持されるメモ",
    });
    expect(over.status).toBe(400);
    const html = await over.text();
    expect(html).toContain(`枠は${LIMITS.MAX_SLOTS_PER_TAKE}個までです`);
    expect(html).toContain('value="Sax"');
    expect(html).toContain('value="保持されるメモ"');
    expect(await eventSlotCount(created.slug)).toBe(LIMITS.MAX_SLOTS_PER_TAKE);
  });

  it("上限を超えている既存イベントでも、表示・編集・エントリー・枠と曲の削除ができる", async () => {
    const created = await createEvent();
    const member = await registerMember(created, "参加者");
    const [editTarget, joinTarget, deleteTarget] = await seedSongs(
      created.slug,
      [3, 3, 3],
    );
    if (!editTarget || !joinTarget || !deleteTarget) throw new Error("seed failed");
    await seedSongs(created.slug, fullSlots(MAX + 40));
    expect(await eventSlotCount(created.slug)).toBeGreaterThan(MAX);
    const db = createDb(env.DB);
    const base = `/e/${created.slug}`;

    // 表示
    const list = await created.client.get(`${base}/`);
    expect(list.status).toBe(200);
    expect(await list.text()).toContain("大量曲0");
    const exported = await created.client.get(`${base}/export.json`);
    expect(exported.status).toBe(200);
    const data = (await exported.json()) as { songs: unknown[] };
    expect(data.songs.length).toBeGreaterThan(3);

    // 曲の編集
    const edit = await editSong(created.client, created.slug, editTarget.songId, {
      title: "上限超えで編集した曲",
    });
    expect(edit.status).toBe(303);
    const [edited] = await db.select().from(song).where(eq(song.id, editTarget.songId));
    expect(edited?.title).toBe("上限超えで編集した曲");

    // 空き枠へのエントリー
    const joinSlots = await db
      .select()
      .from(slot)
      .where(eq(slot.takeId, joinTarget.takeId));
    const [slotToJoin, slotToDelete] = joinSlots;
    if (!slotToJoin || !slotToDelete) throw new Error("expected slots");
    const join = await member.post(`${base}/slots/${slotToJoin.id}/join`);
    expect(join.status).toBe(303);
    const joined = await db
      .select()
      .from(assignment)
      .where(eq(assignment.slotId, slotToJoin.id));
    expect(joined).toHaveLength(1);

    // 枠の削除
    const removeSlot = await created.client.post(
      `${base}/slots/${slotToDelete.id}/delete`,
    );
    expect(removeSlot.status).toBe(303);
    expect(
      await db.select().from(slot).where(eq(slot.id, slotToDelete.id)),
    ).toHaveLength(0);

    // 曲の削除
    const removeSong = await created.client.post(
      `${base}/songs/${deleteTarget.songId}/delete`,
    );
    expect(removeSong.status).toBe(303);
    expect(
      await db.select().from(song).where(eq(song.id, deleteTarget.songId)),
    ).toHaveLength(0);
  });
});

describe("イベントの曲数の上限", () => {
  const MAX = LIMITS.MAX_SONGS_PER_EVENT;

  it("POST /songs: 上限に達していると400で、入力した内容を保つ", async () => {
    const created = await createEvent();
    const member = await registerMember(created, "参加者");
    await seedSongs(
      created.slug,
      Array.from({ length: MAX }, () => 1),
    );

    const over = await createSong(member, created.slug, {
      title: "曲数超えの曲名",
      artist: "曲数超えのアーティスト",
      refUrl: "https://example.com/over-limit-ref",
      songKey: "OverLimitKey",
      notes: "曲数超えのメモ",
      instruments: ["Marimba"],
      scoreUrls: ["https://example.com/over-limit-score"],
      scoreUrlLabels: ["曲数超えの譜面名"],
    });
    expect(over.status).toBe(400);
    const html = await over.text();
    expect(html).toContain(`曲は${MAX}曲までです`);
    expect(html).toContain('value="曲数超えの曲名"');
    expect(html).toContain('value="曲数超えのアーティスト"');
    expect(html).toContain('value="https://example.com/over-limit-ref"');
    expect(html).toContain('value="OverLimitKey"');
    expect(html).toContain("曲数超えのメモ</textarea>");
    expect(html).toContain('value="Marimba"');
    expect(html).toContain('value="https://example.com/over-limit-score"');
    expect(html).toContain('value="曲数超えの譜面名"');
    const { eventId } = await eventAndOrganizer(created.slug);
    const tree = await loadEventTree(createDb(env.DB), eventId);
    expect(tree).toHaveLength(MAX);
  });
});

/** 合計が `total` 枠になるよう、1 Take あたり 20 枠以下の曲の枠数列を作る。 */
function fullSlots(total: number): number[] {
  const counts: number[] = [];
  let rest = total;
  while (rest > 0) {
    const n = Math.min(rest, LIMITS.MAX_SLOTS_PER_TAKE);
    counts.push(n);
    rest -= n;
  }
  return counts;
}
