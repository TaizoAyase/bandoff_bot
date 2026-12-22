import { env } from "cloudflare:test";
import { eq, like, ne } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { createDb } from "../../src/db/client";
import { adminAlert, authFailure, event as eventTable } from "../../src/db/schema";
import {
  createEvent,
  createTestClient,
  joinAsViewer,
  loginAsOrganizer,
  registerParticipant,
  type TestClient,
} from "../helpers";

/**
 * 管理者への DM 警告。全体の送信数の上限はファイル内で共有されるため、
 * `beforeEach` で `admin_alert` と `auth_failure` を空にする。
 */
const BOT_TOKEN = "test-bot-token";
const ADMIN_USER_ID = "700000000000000001";
const DM_CHANNEL_ID = "600000000000000002";
const PUBLIC_CHANNEL_ID = "123456789012345678";

const API = "https://discord.com/api/v10";
const OPEN_DM_URL = `${API}/users/@me/channels`;
const DM_URL = `${API}/channels/${DM_CHANNEL_ID}/messages`;
const PUBLIC_URL = `${API}/channels/${PUBLIC_CHANNEL_ID}/messages`;

const WRONG_KEY = "0000-0000-0000";

/** テストで固定する現在時刻(2026/12/22 19:00 JST)。 */
const NOW = Date.UTC(2026, 11, 22, 10, 0) / 1000;

interface CapturedRequest {
  url: string;
  body: string;
}

let requests: CapturedRequest[];
let fetchSpy: Mock<typeof fetch>;
let openDm: () => Response;
let postDm: () => Response;
let original: {
  botToken: string;
  channelId: string;
  adminUserId: string;
};

beforeEach(async () => {
  original = {
    botToken: env.DISCORD_BOT_TOKEN,
    channelId: env.DISCORD_CHANNEL_ID,
    adminUserId: env.DISCORD_ADMIN_USER_ID,
  };
  env.DISCORD_BOT_TOKEN = BOT_TOKEN;
  env.DISCORD_CHANNEL_ID = PUBLIC_CHANNEL_ID;
  env.DISCORD_ADMIN_USER_ID = ADMIN_USER_ID;

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);

  requests = [];
  openDm = () => Response.json({ id: DM_CHANNEL_ID });
  postDm = () => Response.json({});
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    requests.push({ url, body: String(init?.body ?? "") });
    if (url === OPEN_DM_URL) return openDm();
    if (url === DM_URL) return postDm();
    return new Response(null, { status: 204 });
  });

  const db = createDb(env.DB);
  await db.delete(adminAlert);
  await db.delete(authFailure);
});

afterEach(() => {
  env.DISCORD_BOT_TOKEN = original.botToken;
  env.DISCORD_CHANNEL_ID = original.channelId;
  env.DISCORD_ADMIN_USER_ID = original.adminUserId;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function advance(seconds: number): void {
  vi.setSystemTime(Date.now() + seconds * 1000);
}

/** Cloudflare が付ける `request.cf` を模す。 */
function withCf(
  cf: Record<string, unknown> = {
    country: "US",
    asn: 64500,
    asOrganization: "Example ISP",
  },
): RequestInit {
  return { cf } as RequestInit;
}

function contents(url: string): string[] {
  return requests
    .filter((request) => request.url === url)
    .map((request) => (JSON.parse(request.body) as { content: string }).content);
}

const dms = () => contents(DM_URL);

function clearRequests(): void {
  requests = [];
  fetchSpy.mockClear();
}

async function setup(title = "警告テスト会") {
  const created = await createEvent({ title });
  const viewer = await joinAsViewer(created.slug, created.joinCode);
  const rows = await createDb(env.DB)
    .select()
    .from(eventTable)
    .where(eq(eventTable.slug, created.slug));
  const eventId = rows[0]?.id;
  if (!eventId) throw new Error("event not found");
  clearRequests();
  return { ...created, viewer, eventId };
}

function failJoin(slug: string, client: TestClient = createTestClient()) {
  return client.post(`/e/${slug}/join`, { joinCode: "machigai" });
}

/** 抑止の行(全体の送信数の行は除く)。 */
function suppressionRows() {
  return createDb(env.DB).select().from(adminAlert).where(ne(adminAlert.key, "quota"));
}

describe("送り先", () => {
  it("日本以外からのアクセスは、管理者の DM にだけ送る", async () => {
    const { viewer, slug } = await setup();

    await viewer.get(`/e/${slug}/`, withCf());

    expect(requests.map((r) => r.url)).toEqual([OPEN_DM_URL, DM_URL]);
    expect(JSON.parse(requests[0]?.body ?? "")).toEqual({
      recipient_id: ADMIN_USER_ID,
    });
    expect(JSON.parse(requests[1]?.body ?? "")).toMatchObject({
      allowed_mentions: { parse: [] },
      flags: 4,
    });
    expect(dms()[0]).toContain("日本以外からのアクセス");
    expect(dms()[0]).toContain("- 参加者: 未登録の人");
    expect(dms()[0]).toContain("- 日時: 2026/12/22(火) 19:00(JST)");
    expect(dms()[0]).toContain("- 国: アメリカ合衆国(US)");
    expect(dms()[0]).toContain("- 回線: `Example ISP`");
    expect(contents(PUBLIC_URL)).toEqual([]);
  });

  it("認証の失敗・主催者ログイン・復旧も DM にだけ送る", async () => {
    const { viewer, slug, organizerKey, recoveryKey } = await setup();

    for (let i = 0; i < 5; i++) await failJoin(slug);
    await loginAsOrganizer(viewer, slug, organizerKey);
    await viewer.post(`/e/${slug}/recover`, { recoveryKey });

    expect(dms()).toHaveLength(3);
    expect(dms()[0]).toContain("認証の失敗が続いています(10分間に5回、最後は合言葉)");
    expect(dms()[1]).toContain("主催者ログインがありました");
    expect(dms()[1]).toContain("- 参加者: 未登録の人");
    expect(dms()[1]).toContain("- 国: 不明");
    expect(dms()[2]).toContain("引き継ぎコードでの復旧がありました");
    expect(dms()[2]).toContain("- 参加者: `主催者`");
    expect(contents(PUBLIC_URL)).toEqual([]);
  });

  it("DISCORD_CHANNEL_ID が無くても送る", async () => {
    const { viewer, slug } = await setup();
    env.DISCORD_CHANNEL_ID = "";

    await viewer.get(`/e/${slug}/`, withCf());

    expect(dms()).toHaveLength(1);
  });

  it("成功のたびに送る(抑止しない)", async () => {
    const { viewer, slug, organizerKey } = await setup();

    await loginAsOrganizer(viewer, slug, organizerKey);
    await loginAsOrganizer(viewer, slug, organizerKey);

    expect(dms()).toHaveLength(2);
  });

  it("主催者ログイン時に参加者がいれば、その表示名を載せる", async () => {
    const { viewer, slug, organizerKey } = await setup();
    await registerParticipant(viewer, slug, { displayName: "鈴木" });
    clearRequests();

    await loginAsOrganizer(viewer, slug, organizerKey);

    expect(dms()[0]).toContain("- 参加者: `鈴木`");
  });
});

describe("日本以外からのアクセスの判定", () => {
  it("JP・cf なし・未ログインでは送らず、D1 にも書かない", async () => {
    const { viewer, slug } = await setup();

    await viewer.get(`/e/${slug}/`, withCf({ country: "JP", asn: 64500 }));
    await viewer.get(`/e/${slug}/`);
    await createTestClient().get(`/e/${slug}/`, withCf());
    await createTestClient().get(`/e/${slug}/join`, withCf());

    expect(requests).toEqual([]);
    expect(await suppressionRows()).toEqual([]);
  });

  it.each([
    ["T1", { country: "T1" }, "- 国: T1"],
    ["XX", { country: "XX" }, "- 国: XX"],
    ["country なし", { asn: 64500 }, "- 国: 不明"],
  ])("%s は送る", async (_name, cf, expected) => {
    const { viewer, slug } = await setup();

    await viewer.get(`/e/${slug}/`, withCf(cf));

    expect(dms()).toHaveLength(1);
    expect(dms()[0]).toContain(expected);
  });

  it("操作は GET/HEAD がページの表示、それ以外が書き込み", async () => {
    const { viewer, slug } = await setup();

    await viewer.request(`/e/${slug}/`, { ...withCf(), method: "HEAD" });
    await viewer.post(
      `/e/${slug}/participants`,
      { displayName: "佐藤", instruments: "", slot: "" },
      withCf({ country: "FR", asn: 64501 }),
    );

    expect(dms()[0]).toContain("- 操作: ページの表示");
    expect(dms()[1]).toContain("- 操作: 書き込み");
  });
});

describe("日本以外からのアクセスの抑止", () => {
  it("同じ人・国・回線では24時間に1通で、抑止中は行が変わらない", async () => {
    const { viewer, slug } = await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await viewer.get(`/e/${slug}/`, withCf());
    const before = await suppressionRows();
    advance(24 * 60 * 60 - 1);
    await viewer.get(`/e/${slug}/`, withCf());

    expect(dms()).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
    expect(await suppressionRows()).toEqual(before);
    expect(before[0]?.expiresAt).toBe(NOW + 24 * 60 * 60);

    advance(1);
    await viewer.get(`/e/${slug}/`, withCf());
    expect(dms()).toHaveLength(2);
  });

  it("国・ASN・参加者が違えば別に送る", async () => {
    const { viewer, slug } = await setup();

    await viewer.get(`/e/${slug}/`, withCf({ country: "US", asn: 1 }));
    await viewer.get(`/e/${slug}/`, withCf({ country: "FR", asn: 1 }));
    await viewer.get(`/e/${slug}/`, withCf({ country: "US", asn: 2 }));
    await registerParticipant(viewer, slug, { displayName: "高橋" });
    await viewer.get(`/e/${slug}/`, withCf({ country: "US", asn: 1 }));

    expect(dms()).toHaveLength(4);
    expect(dms()[3]).toContain("- 参加者: `高橋`");
  });

  it("並行して届いても1通だけ", async () => {
    const { viewer, slug } = await setup();

    await Promise.all(
      Array.from({ length: 5 }, () => viewer.get(`/e/${slug}/`, withCf())),
    );

    expect(dms()).toHaveLength(1);
  });

  it("権利を取ったときに期限切れの行を掃除する", async () => {
    const { viewer, slug } = await setup();
    await createDb(env.DB)
      .insert(adminAlert)
      .values({ key: "stale", count: 1, expiresAt: NOW - 1 });

    await viewer.get(`/e/${slug}/`, withCf());

    const rows = await createDb(env.DB)
      .select()
      .from(adminAlert)
      .where(like(adminAlert.key, "stale"));
    expect(rows).toEqual([]);
  });
});

describe("認証の失敗", () => {
  it("4回では送らず、5回目で送る。以後10分は送らない", async () => {
    const { slug } = await setup();

    for (let i = 0; i < 4; i++) await failJoin(slug);
    expect(dms()).toEqual([]);
    await failJoin(slug);
    expect(dms()).toHaveLength(1);
    await failJoin(slug);
    expect(dms()).toHaveLength(1);

    advance(10 * 60 + 1);
    for (let i = 0; i < 5; i++) await failJoin(slug);
    expect(dms()).toHaveLength(2);
  });

  it("主催者キーと引き継ぎコードの失敗も合算し、最後の種類を載せる", async () => {
    const { viewer, slug } = await setup();

    await failJoin(slug);
    await failJoin(slug);
    await loginAsOrganizer(viewer, slug, WRONG_KEY);
    await loginAsOrganizer(viewer, slug, WRONG_KEY);
    await viewer.post(`/e/${slug}/recover`, { recoveryKey: WRONG_KEY });

    expect(dms()).toHaveLength(1);
    expect(dms()[0]).toContain("10分間に5回、最後は引き継ぎコード");
  });

  it("別のイベントの失敗は数えない", async () => {
    const a = await setup("A会");
    const b = await setup("B会");

    for (let i = 0; i < 3; i++) await failJoin(a.slug);
    for (let i = 0; i < 2; i++) await failJoin(b.slug);

    expect(dms()).toEqual([]);
  });

  it("10分より前の失敗は数えない", async () => {
    const { slug } = await setup();

    for (let i = 0; i < 4; i++) await failJoin(slug);
    advance(10 * 60 + 1);
    await failJoin(slug);

    expect(dms()).toEqual([]);
  });

  it("並行した失敗でも送る", async () => {
    const { slug } = await setup();

    await Promise.all(Array.from({ length: 5 }, () => failJoin(slug)));

    expect(dms()).toHaveLength(1);
  });
});

describe("全体の上限", () => {
  it("1時間に20通まで。21通目は案内、以後は止め、時間が経てば再開する", async () => {
    const { viewer, slug, organizerKey } = await setup();
    const login = () => loginAsOrganizer(viewer, slug, organizerKey);

    for (let i = 0; i < 20; i++) await login();
    expect(dms()).toHaveLength(20);
    expect(dms()[19]).toContain("主催者ログイン");

    await login();
    expect(dms()).toHaveLength(21);
    expect(dms()[20]).toContain("最大1時間、通知を止めます");

    clearRequests();
    advance(60 * 60 - 1);
    await login();
    await login();
    expect(requests).toEqual([]);

    advance(1);
    await login();
    expect(dms()).toHaveLength(1);
    expect(dms()[0]).toContain("主催者ログイン");
  });

  it("上限で届かなかった警告の抑止は5分に縮む", async () => {
    const { viewer, slug, organizerKey } = await setup();
    for (let i = 0; i < 21; i++) {
      await loginAsOrganizer(viewer, slug, organizerKey);
    }
    clearRequests();

    await viewer.get(`/e/${slug}/`, withCf());

    expect(requests).toEqual([]);
    expect((await suppressionRows())[0]?.expiresAt).toBe(NOW + 5 * 60);
  });

  it("停止の案内に差し替わった警告の抑止も5分に縮む", async () => {
    const { viewer, slug, organizerKey } = await setup();
    for (let i = 0; i < 20; i++) {
      await loginAsOrganizer(viewer, slug, organizerKey);
    }

    await viewer.get(`/e/${slug}/`, withCf());

    expect(dms()[20]).toContain("最大1時間、通知を止めます");
    expect((await suppressionRows())[0]?.expiresAt).toBe(NOW + 5 * 60);
  });

  it.each([
    ["エラー応答", () => new Response(null, { status: 500 })],
    [
      "例外",
      (): Response => {
        throw new Error("network");
      },
    ],
  ])(
    "停止の案内の送信に失敗(%s)したら、次の警告で1通だけ送り直す",
    async (_name, failure) => {
      const { viewer, slug, organizerKey } = await setup();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const login = () => loginAsOrganizer(viewer, slug, organizerKey);
      for (let i = 0; i < 20; i++) await login();

      postDm = failure;
      await login();
      postDm = () => Response.json({});
      clearRequests();

      await login();
      expect(dms()).toHaveLength(1);
      expect(dms()[0]).toContain("最大1時間、通知を止めます");

      clearRequests();
      await login();
      expect(requests).toEqual([]);
      expect(warn).toHaveBeenLastCalledWith("admin alert not delivered", {
        reason: "rate limit",
        type: "organizer-login",
      });
    },
  );

  it("抑止で送らなかった分は数えない", async () => {
    const { viewer, slug } = await setup();

    for (let i = 0; i < 3; i++) await viewer.get(`/e/${slug}/`, withCf());

    const quota = await createDb(env.DB)
      .select()
      .from(adminAlert)
      .where(eq(adminAlert.key, "quota"));
    expect(quota[0]?.count).toBe(1);
  });
});

describe("送信の失敗", () => {
  const failures: [string, () => void][] = [
    [
      "DM を開けない(403)",
      () => {
        openDm = () => new Response(null, { status: 403 });
      },
    ],
    [
      "DM を開く応答の id が不正",
      () => {
        openDm = () => Response.json({ id: "../x" });
      },
    ],
    [
      "DM を開く応答が JSON でない",
      () => {
        openDm = () => new Response("oops");
      },
    ],
    [
      "投稿の失敗",
      () => {
        postDm = () => new Response(null, { status: 500 });
      },
    ],
    [
      "例外",
      () => {
        openDm = () => {
          throw new Error("network");
        };
      },
    ],
  ];

  it.each(failures)("%s: 応答は変わらず、抑止は5分に縮む", async (_name, breakSend) => {
    const { viewer, slug } = await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    breakSend();

    const response = await viewer.get(`/e/${slug}/`, withCf());

    expect(response.status).toBe(200);
    expect((await suppressionRows())[0]?.expiresAt).toBe(NOW + 5 * 60);
    expect(warn).toHaveBeenCalledWith("admin alert not delivered", {
      reason: "send failed",
      type: "foreign-access",
    });
    // ログには値を出さない。
    const logged = JSON.stringify(warn.mock.calls);
    for (const secret of [BOT_TOKEN, ADMIN_USER_ID, DM_CHANNEL_ID, "警告テスト会"]) {
      expect(logged).not.toContain(secret);
    }

    openDm = () => Response.json({ id: DM_CHANNEL_ID });
    postDm = () => Response.json({});
    clearRequests();
    advance(5 * 60 - 1);
    await viewer.get(`/e/${slug}/`, withCf());
    expect(requests).toEqual([]);
    advance(1);
    await viewer.get(`/e/${slug}/`, withCf());
    expect(dms()).toHaveLength(1);
  });

  it("主催者ログインと認証の失敗の応答も変わらない", async () => {
    const { viewer, slug, organizerKey } = await setup();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    openDm = () => {
      throw new Error("network");
    };

    expect((await loginAsOrganizer(viewer, slug, organizerKey)).status).toBe(200);
    for (let i = 0; i < 5; i++) {
      expect((await failJoin(slug)).status).toBe(401);
    }
  });
});

describe("本文に載せないもの", () => {
  it("IP・slug・URL・パス・合言葉・キー・コード・トークン・入力値を載せない", async () => {
    const created = await setup();
    const { slug, joinCode, organizerKey, recoveryKey, token } = created;
    const ip = "203.0.113.77";
    const client = createTestClient();
    const init = (): RequestInit => ({
      ...withCf(),
      headers: { "cf-connecting-ip": ip },
    });

    for (let i = 0; i < 5; i++) {
      await client.post(`/e/${slug}/join`, { joinCode: "nyuuryoku-chi" }, init());
    }
    await client.post(`/e/${slug}/join`, { joinCode }, init());
    await client.get(`/e/${slug}/`, init());
    await client.post(`/e/${slug}/organizer/login`, { organizerKey }, init());
    await client.post(`/e/${slug}/recover`, { recoveryKey }, init());

    expect(dms().length).toBeGreaterThanOrEqual(4);
    const all = dms().join("\n");
    for (const secret of [
      ip,
      slug,
      joinCode,
      organizerKey,
      recoveryKey,
      token,
      "nyuuryoku-chi",
      "http",
      "/e/",
    ]) {
      expect(all).not.toContain(secret);
    }
  });
});

describe("設定が揃っていないとき", () => {
  it.each(["DISCORD_BOT_TOKEN", "DISCORD_ADMIN_USER_ID"] as const)(
    "%s が無ければ DM を送らず D1 にも書かない",
    async (name) => {
      const { viewer, slug, organizerKey, recoveryKey } = await setup();
      env[name] = "";
      env.DISCORD_CHANNEL_ID = "";

      await viewer.get(`/e/${slug}/`, withCf());
      for (let i = 0; i < 5; i++) await failJoin(slug);
      await loginAsOrganizer(viewer, slug, organizerKey);
      await viewer.post(`/e/${slug}/recover`, { recoveryKey });

      expect(requests).toEqual([]);
      expect(await createDb(env.DB).select().from(adminAlert)).toEqual([]);
    },
  );
});
