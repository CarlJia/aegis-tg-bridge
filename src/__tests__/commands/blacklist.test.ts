import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
// @ts-ignore
import { env, createExecutionContext } from "cloudflare:test";
import { handleBlacklist } from "../../commands/blacklist";
import {
  setOwnerChatId,
  addToBlacklist,
  pushSummary,
} from "../../kv/store";
import type { SummaryEntry } from "../../kv/store";

describe("handleBlacklist", () => {
  // @ts-ignore
  const ctx = createExecutionContext();
  const stateKv = env.STATE as KVNamespace;

  // @ts-ignore
  let mockFetch: ReturnType<typeof vi.spyOn>;

  function dateStr(offsetDays: number): string {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  }

  function firstSentBody(): { text?: string; disable_web_page_preview?: boolean } {
    const calls = mockFetch.mock.calls as unknown as [unknown, { body: string }][];
    return JSON.parse((calls[0] as any)[1].body);
  }

  beforeEach(async () => {
    await stateKv.delete("bot:owner_chat_id");
    await stateKv.delete("bot:blacklist");
    for (let i = 0; i <= 8; i++) {
      await stateKv.delete(`bot:summary_queue:${dateStr(-i)}`);
    }
    await setOwnerChatId(stateKv, "999");

    mockFetch = vi.spyOn(globalThis, "fetch") as unknown as ReturnType<typeof vi.spyOn>;
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ ok: true, result: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
  });

  afterEach(() => {
    mockFetch.mockRestore();
  });

  it("ignores non-owner caller", async () => {
    await addToBlacklist(stateKv, "111");
    await handleBlacklist({ chat: { id: 888 } }, env as Parameters<typeof handleBlacklist>[1]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("renders empty sections when both blacklist and 7-day summaries are empty", async () => {
    await handleBlacklist({ chat: { id: 999 } }, env as Parameters<typeof handleBlacklist>[1]);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const body = firstSentBody();
    const text = body.text ?? "";
    expect(body.disable_web_page_preview).toBe(true);
    expect(text).toContain("<b>黑名单</b>（共 0 人）");
    expect(text).toContain("（空）");
    expect(text).toContain("<b>近 7 天规则拦截</b>（共 0 人，累计 0 条）");
    expect(text).toContain("（无）");
  });

  it("lists clickable user links and original snippets for 7-day rule-blocked users", async () => {
    await addToBlacklist(stateKv, "111");
    await addToBlacklist(stateKv, "222");

    const today = dateStr(0);
    const twoDaysAgo = dateStr(-2);
    const eightDaysAgo = dateStr(-8);

    const oldEntry: SummaryEntry = {
      ts: Date.now() - 8 * 86400_000,
      chat_id: "9999",
      snippet: "old spam",
      rule_hit: "keywords",
      has_media: false,
    };
    await pushSummary(stateKv, eightDaysAgo, oldEntry);

    await pushSummary(stateKv, twoDaysAgo, {
      ts: 1000,
      chat_id: "333",
      username: "spammer_bot",
      snippet: "usdt <搬砖> & 返利",
      rule_hit: "keywords",
      has_media: false,
    });
    await pushSummary(stateKv, today, {
      ts: 3000,
      chat_id: "333",
      username: "spammer_bot",
      snippet: "点击 https://scam.example.com",
      rule_hit: "url_blacklist",
      has_media: false,
    });
    await pushSummary(stateKv, today, {
      ts: 2000,
      chat_id: "444",
      first_name: "张三",
      snippet: "",
      rule_hit: "keywords",
      has_media: true,
    });

    await handleBlacklist({ chat: { id: 999 } }, env as Parameters<typeof handleBlacklist>[1]);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const text = firstSentBody().text ?? "";

    expect(text).toContain("<b>黑名单</b>（共 2 人）");
    expect(text).toContain('<a href="tg://user?id=111">查看用户</a> (<code>111</code>)');
    expect(text).toContain('<a href="tg://user?id=222">查看用户</a> (<code>222</code>)');

    expect(text).toContain("<b>近 7 天规则拦截</b>（共 2 人，累计 3 条）");
    expect(text).toContain(
      `• <a href="https://t.me/spammer_bot">@spammer_bot</a> (<code>333</code>)（2 条，最近 ${today}，规则: keywords, url_blacklist）`
    );
    expect(text).toContain("↳ 原文: 点击 https://scam.example.com");
    expect(text).toContain("↳ 原文: usdt &lt;搬砖&gt; &amp; 返利");
    expect(text).toContain(
      `• <a href="tg://user?id=444">张三</a> (<code>444</code>)（1 条，最近 ${today}，规则: keywords）`
    );
    expect(text).toContain("↳ 原文: [媒体消息]");
    expect(text).not.toContain("9999");

    // 333 最近拦截时间 (3000) 晚于 444 (2000)，应排在前面
    expect(text.indexOf("<code>333</code>")).toBeLessThan(text.indexOf("<code>444</code>"));
  });

  it("caps displayed snippets per user and notes hidden count", async () => {
    const today = dateStr(0);
    for (let i = 1; i <= 5; i++) {
      await pushSummary(stateKv, today, {
        ts: i * 1000,
        chat_id: "555",
        snippet: `spam message ${i}`,
        rule_hit: "keywords",
        has_media: false,
      });
    }

    await handleBlacklist({ chat: { id: 999 } }, env as Parameters<typeof handleBlacklist>[1]);

    const text = firstSentBody().text ?? "";
    expect(text).toContain("↳ 原文: spam message 5");
    expect(text).toContain("↳ 原文: spam message 4");
    expect(text).toContain("↳ 原文: spam message 3");
    expect(text).not.toContain("↳ 原文: spam message 2");
    expect(text).toContain("另有 2 条未展开");
  });

  it("truncates long lists cleanly without exceeding Telegram message limits", async () => {
    const ids = Array.from({ length: 150 }, (_, i) => String(100000 + i));
    await stateKv.put("bot:blacklist", JSON.stringify(ids));

    await handleBlacklist({ chat: { id: 999 } }, env as Parameters<typeof handleBlacklist>[1]);

    const text = firstSentBody().text ?? "";
    expect(text.length).toBeLessThan(4096);
    expect(text).toContain("<b>黑名单</b>（共 150 人）");
    expect(text).toContain("仅显示前");
  });
});
