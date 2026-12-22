import { describe, expect, it } from "vitest";
import {
  type AdminAlertInput,
  buildAdminAlertContent,
  buildAdminAlertLimitContent,
  formatCountry,
  isOutsideJapan,
} from "../../src/domain/notify-admin";

const BASE: AdminAlertInput = {
  detail: { type: "foreign-access", isWrite: false },
  eventTitle: "テストオフ会",
  displayName: "山田",
  // 2026/12/22(火) 19:00 JST
  at: Date.UTC(2026, 11, 22, 10, 0) / 1000,
  country: "US",
  asOrganization: "Example ISP",
};

describe("isOutsideJapan", () => {
  it("JP だけが日本", () => {
    expect(isOutsideJapan("JP")).toBe(false);
    for (const country of ["US", "T1", "XX", "", undefined]) {
      expect(isOutsideJapan(country)).toBe(true);
    }
  });
});

describe("formatCountry", () => {
  it("日本語名とコードを並べる", () => {
    expect(formatCountry("US")).toBe("アメリカ合衆国(US)");
  });

  it("変換できない値はコードのまま、無ければ不明", () => {
    expect(formatCountry("T1")).toBe("T1");
    expect(formatCountry("XX")).toBe("XX");
    expect(formatCountry(null)).toBe("不明");
    expect(formatCountry("")).toBe("不明");
  });
});

describe("buildAdminAlertContent", () => {
  it("1行目で何が起きたか分かり、各項目が載る", () => {
    expect(buildAdminAlertContent(BASE)).toBe(
      [
        "【管理者向け】日本以外からのアクセスがありました",
        "- イベント: `テストオフ会`",
        "- 参加者: `山田`",
        "- 日時: 2026/12/22(火) 19:00(JST)",
        "- 操作: ページの表示",
        "- 国: アメリカ合衆国(US)",
        "- 回線: `Example ISP`",
      ].join("\n"),
    );
  });

  it("種類ごとの見出しと操作", () => {
    const lines = (detail: AdminAlertInput["detail"]) =>
      buildAdminAlertContent({ ...BASE, detail }).split("\n");

    expect(lines({ type: "foreign-access", isWrite: true })[4]).toBe(
      "- 操作: 書き込み",
    );
    expect(lines({ type: "auth-failures", kind: "organizer_key", count: 7 })[0]).toBe(
      "【管理者向け】認証の失敗が続いています(10分間に7回、最後は主催者キー)",
    );
    expect(lines({ type: "organizer-login" })[0]).toContain("主催者ログイン");
    expect(lines({ type: "recovery" })[0]).toContain("引き継ぎコードでの復旧");
  });

  it("未登録・国や回線が分からない場合の表記", () => {
    const content = buildAdminAlertContent({
      ...BASE,
      displayName: null,
      country: null,
      asOrganization: null,
    });
    expect(content).toContain("- 参加者: 未登録の人");
    expect(content).toContain("- 国: 不明");
    expect(content).toContain("- 回線: 不明");
  });

  /** 利用者の入力値と回線事業者名を同じ値にして、3行を取り出す。 */
  const valueLines = (value: string) => {
    const content = buildAdminAlertContent({
      ...BASE,
      eventTitle: value,
      displayName: value,
      asOrganization: value,
    });
    const lines = content.split("\n");
    expect(lines).toHaveLength(7);
    return [lines[1], lines[2], lines[6]];
  };

  const coded = (value: string) => [
    `- イベント: \`${value}\``,
    `- 参加者: \`${value}\``,
    `- 回線: \`${value}\``,
  ];

  it.each([
    ["リンク記法", "[文字](https://example.com)", "[文字](https://example.com)"],
    ["素の URL", "https://example.com/a_b", "https://example.com/a_b"],
    ["メンションと装飾", "@everyone **b**", "@everyone **b**"],
    ["バッククォート", "a`b``c", "a'b''c"],
    ["改行", "a\r\n- 国: 日本", "a  - 国: 日本"],
  ])("%s はインラインコードの中に文字どおり出す", (_name, input, shown) => {
    expect(valueLines(input)).toEqual(coded(shown));
  });

  it.each([
    ["空", ""],
    ["制御文字と空白だけ", "\n\t \x00"],
  ])("%s なら代替表記をコードで囲まずに出す", (_name, input) => {
    expect(valueLines(input)).toEqual([
      "- イベント: (名前なし)",
      "- 参加者: (名前なし)",
      "- 回線: 不明",
    ]);
  });

  it("上限の長さは切らず、超えた分は値ごとに切って囲みを閉じる", () => {
    expect(valueLines("あ".repeat(100))).toEqual(coded("あ".repeat(100)));
    expect(valueLines("😀".repeat(3000))).toEqual(coded(`${"😀".repeat(100)}…`));
  });

  it("停止の案内", () => {
    expect(buildAdminAlertLimitContent()).toContain("最大1時間、通知を止めます");
  });
});
