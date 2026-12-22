import { env } from "cloudflare:test";
import { asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createDb } from "../../src/db/client";
import { deleteTake } from "../../src/db/queries/songs";
import { take } from "../../src/db/schema";
import {
  createEvent,
  createSong,
  createTake,
  extractSongId,
  findFirstSongSlotIds,
  joinAsViewer,
  registerParticipant,
} from "../helpers";

/**
 * Take 削除の判定(他の Take が残っているか・主催者以外は空か)と削除を
 * 1文にまとめていることの検証。確認してから無条件に削除すると、同時に
 * 2件消したときに最後の1件まで消えてしまう。
 */

async function takeIdsOf(songId: string): Promise<string[]> {
  const db = createDb(env.DB);
  const rows = await db
    .select({ id: take.id })
    .from(take)
    .where(eq(take.songId, songId))
    .orderBy(asc(take.sortOrder));
  return rows.map((r) => r.id);
}

/** 曲を作り、Take を `takeCount` 件にして、その曲の id と Take の id を返す。 */
async function songWithTakes(
  created: Awaited<ReturnType<typeof createEvent>>,
  takeCount: number,
): Promise<{ songId: string; takeIds: string[] }> {
  const response = await createSong(created.client, created.slug, {
    title: "Take削除の競合",
  });
  const songId = extractSongId(response);
  for (let i = 1; i < takeCount; i += 1) {
    await createTake(created.client, created.slug, songId);
  }
  return { songId, takeIds: await takeIdsOf(songId) };
}

describe("deleteTake(クエリ層)", () => {
  it("Promise.all で2件の Take を同時に消しても1件は残る", async () => {
    const created = await createEvent();
    const db = createDb(env.DB);
    for (let i = 0; i < 10; i += 1) {
      const { songId, takeIds } = await songWithTakes(created, 2);
      const [a, b] = takeIds;
      if (!a || !b) throw new Error("expected 2 takes");

      const results = await Promise.all([
        deleteTake(db, a, { requireEmpty: false }),
        deleteTake(db, b, { requireEmpty: false }),
      ]);

      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await takeIdsOf(songId)).toHaveLength(1);
    }
  });

  it("最後の1件は主催者向け(requireEmpty: false)でも消えず false を返す", async () => {
    const created = await createEvent();
    const db = createDb(env.DB);
    const { songId, takeIds } = await songWithTakes(created, 1);
    const [only] = takeIds;
    if (!only) throw new Error("expected a take");

    expect(await deleteTake(db, only, { requireEmpty: false })).toBe(false);
    expect(await takeIdsOf(songId)).toEqual([only]);
  });

  it("存在しない Take は false を返す", async () => {
    const db = createDb(env.DB);
    expect(await deleteTake(db, "no-such-take", { requireEmpty: false })).toBe(false);
  });

  it("requireEmpty: true は枠にエントリーがあると消さず、空なら消す", async () => {
    const created = await createEvent();
    const db = createDb(env.DB);
    const { songId, takeIds } = await songWithTakes(created, 3);
    const [first, second, third] = takeIds;
    if (!first || !second || !third) throw new Error("expected 3 takes");

    // Take1 の最初の枠にエントリーさせる。
    const [slotId] = await findFirstSongSlotIds(created.slug);
    if (!slotId) throw new Error("expected a slot");
    const member = await joinAsViewer(created.slug, created.joinCode);
    await registerParticipant(member, created.slug, { displayName: "参加者" });
    await member.post(`/e/${created.slug}/slots/${slotId}/join`);

    expect(await deleteTake(db, first, { requireEmpty: true })).toBe(false);
    expect(await takeIdsOf(songId)).toContain(first);

    expect(await deleteTake(db, second, { requireEmpty: true })).toBe(true);
    expect(await takeIdsOf(songId)).toEqual([first, third]);
  });

  it("requireEmpty: false(主催者)はエントリーがあっても消す", async () => {
    const created = await createEvent();
    const db = createDb(env.DB);
    const { songId, takeIds } = await songWithTakes(created, 2);
    const [first, second] = takeIds;
    if (!first || !second) throw new Error("expected 2 takes");

    const [slotId] = await findFirstSongSlotIds(created.slug);
    if (!slotId) throw new Error("expected a slot");
    const member = await joinAsViewer(created.slug, created.joinCode);
    await registerParticipant(member, created.slug, { displayName: "参加者" });
    await member.post(`/e/${created.slug}/slots/${slotId}/join`);

    expect(await deleteTake(db, first, { requireEmpty: false })).toBe(true);
    expect(await takeIdsOf(songId)).toEqual([second]);
  });
});

describe("POST /takes/:id/delete の同時実行", () => {
  it("主催者が2件の Take を同時に消しても、必ず1件残る(303 と 403 が1つずつ)", async () => {
    const created = await createEvent();
    for (let i = 0; i < 10; i += 1) {
      const { songId, takeIds } = await songWithTakes(created, 2);
      const responses = await Promise.all(
        takeIds.map((id) =>
          created.client.post(`/e/${created.slug}/takes/${id}/delete`),
        ),
      );

      expect(responses.map((r) => r.status).sort()).toEqual([303, 403]);
      expect(await takeIdsOf(songId)).toHaveLength(1);
    }
  });

  it("参加者が2件の空 Take を同時に消しても、必ず1件残る", async () => {
    const created = await createEvent();
    const member = await joinAsViewer(created.slug, created.joinCode);
    await registerParticipant(member, created.slug, { displayName: "参加者" });
    for (let i = 0; i < 10; i += 1) {
      const { songId, takeIds } = await songWithTakes(created, 2);
      const responses = await Promise.all(
        takeIds.map((id) => member.post(`/e/${created.slug}/takes/${id}/delete`)),
      );

      expect(responses.map((r) => r.status).sort()).toEqual([303, 403]);
      expect(await takeIdsOf(songId)).toHaveLength(1);
    }
  });

  it("同じ Take を同時に2回消すと、片方は 404 になり他の Take は残る", async () => {
    const created = await createEvent();
    const { songId, takeIds } = await songWithTakes(created, 3);
    const [target] = takeIds;
    if (!target) throw new Error("expected a take");

    const responses = await Promise.all([
      created.client.post(`/e/${created.slug}/takes/${target}/delete`),
      created.client.post(`/e/${created.slug}/takes/${target}/delete`),
    ]);

    expect(responses.filter((r) => r.status === 303)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 404)).toHaveLength(1);
    expect(await takeIdsOf(songId)).toHaveLength(2);
  });
});
