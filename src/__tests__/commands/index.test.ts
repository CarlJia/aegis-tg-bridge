import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
// @ts-ignore
import { env, createExecutionContext } from "cloudflare:test";
import { dispatch } from "../../commands/index";
import {
  setOwnerChatId,
  addToBlacklist,
  getBlacklist,
  getWhitelist,
} from "../../kv/store";

describe("dispatch", () => {
  // ctx created before use so KV proxies are initialized
  // @ts-ignore
  const ctx = createExecutionContext();
  // @ts-ignore
  let stateKv: KVNamespace;

  // @ts-ignore
  let mockFetch: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    // @ts-ignore
    stateKv = env.STATE as KVNamespace;
    await stateKv.delete("bot:owner_chat_id");
    await stateKv.delete("bot:blacklist");
    await stateKv.delete("bot:whitelist");
    await (env.RULES as KVNamespace).delete("bot:rules");
    mockFetch = vi.spyOn(globalThis, "fetch") as unknown as ReturnType<typeof vi.spyOn>;
    // Fresh Response per call — /start now issues two calls (menu + welcome).
    mockFetch.mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true, result: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
  });

  afterEach(() => {
    mockFetch.mockRestore();
  });

  it("unknown command is silently ignored (no reply)", async () => {
    await setOwnerChatId(stateKv, "999");
    const msg = { chat: { id: 999 }, text: "/foo" };
    await dispatch(msg, env as Parameters<typeof dispatch>[1]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("/start from owner invokes start handler", async () => {
    await setOwnerChatId(stateKv, "999");
    const msg = { chat: { id: 999 }, text: "/start" };
    await dispatch(msg, env as Parameters<typeof dispatch>[1]);
    expect(mockFetch).toHaveBeenCalledTimes(2); // setMyCommands + sendMessage
    const calls = mockFetch.mock.calls as unknown as [string, { body: string }][];
    const sent = calls
      .map((c) => JSON.parse(c[1].body))
      .find((b) => typeof b.text === "string");
    expect(sent?.text).toContain("欢迎");
  });

  it("/start from a non-owner is silently ignored when an owner exists", async () => {
    await setOwnerChatId(stateKv, "999");
    const msg = { chat: { id: 888 }, text: "/start" };
    await dispatch(msg, env as Parameters<typeof dispatch>[1]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("/start with no owner bootstraps ownership", async () => {
    const msg = { chat: { id: 888 }, text: "/start" };
    await dispatch(msg, env as Parameters<typeof dispatch>[1]);
    expect(mockFetch).toHaveBeenCalledTimes(2); // setMyCommands + sendMessage
  });

  it("/block from owner invokes block handler and writes blacklist", async () => {
    await setOwnerChatId(stateKv, "999");
    const msg = { chat: { id: 999 }, text: "/block 123" };
    await dispatch(msg, env as Parameters<typeof dispatch>[1]);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const calls = mockFetch.mock.calls as unknown as [unknown, { body: string }][];
    const body = JSON.parse((calls[0] as any)[1].body);
    expect(body.text).toContain("已加入黑名单");

    const list = await getBlacklist(stateKv);
    expect(list).toContain("123");
  });

  it("/block from non-owner is silently ignored", async () => {
    const msg = { chat: { id: 888 }, text: "/block 123" };
    await dispatch(msg, env as Parameters<typeof dispatch>[1]);
    expect(mockFetch).not.toHaveBeenCalled();
    const list = await getBlacklist(stateKv);
    expect(list).not.toContain("123");
  });

  it("/unblock from owner removes the target from the blacklist", async () => {
    await setOwnerChatId(stateKv, "999");
    await addToBlacklist(stateKv, "123");

    const msg = { chat: { id: 999 }, text: "/unblock 123" };
    await dispatch(msg, env as Parameters<typeof dispatch>[1]);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(await getBlacklist(stateKv)).not.toContain("123");
  });

  it("/unblock from non-owner is silently ignored", async () => {
    await setOwnerChatId(stateKv, "999");
    await addToBlacklist(stateKv, "123");

    const msg = { chat: { id: 888 }, text: "/unblock 123" };
    await dispatch(msg, env as Parameters<typeof dispatch>[1]);

    expect(mockFetch).not.toHaveBeenCalled();
    expect(await getBlacklist(stateKv)).toContain("123");
  });

  it("a pre-read owner id is honored without another KV read", async () => {
    // KV 里没有 owner,但调用方已经确认过身份 —— 说明 dispatch 用的是传入值。
    const msg = { chat: { id: 999 }, text: "/block 123" };
    await dispatch(msg, env as Parameters<typeof dispatch>[1], "999");

    expect(await getBlacklist(stateKv)).toContain("123");
  });

  it("/whitelist from owner adds to whitelist", async () => {
    await setOwnerChatId(stateKv, "999");
    const msg = { chat: { id: 999 }, text: "/whitelist 456" };
    await dispatch(msg, env as Parameters<typeof dispatch>[1]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const list = await getWhitelist(stateKv);
    expect(list).toContain("456");
  });

  it("/rules from owner adds a keyword to RULES", async () => {
    await setOwnerChatId(stateKv, "999");
    const msg = { chat: { id: 999 }, text: "/rules add 关键词" };
    await dispatch(msg, env as Parameters<typeof dispatch>[1]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const rules = await (env.RULES as KVNamespace).get("bot:rules");
    expect(rules).toContain("关键词");
  });

  it("/rules from non-owner is silently ignored", async () => {
    const msg = { chat: { id: 888 }, text: "/rules add 关键词" };
    await dispatch(msg, env as Parameters<typeof dispatch>[1]);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(await (env.RULES as KVNamespace).get("bot:rules")).toBeNull();
  });

  it("/blacklist from owner lists blocked users", async () => {
    await setOwnerChatId(stateKv, "999");
    await addToBlacklist(stateKv, "123");
    const msg = { chat: { id: 999 }, text: "/blacklist" };
    await dispatch(msg, env as Parameters<typeof dispatch>[1]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const calls = mockFetch.mock.calls as unknown as [unknown, { body: string }][];
    const body = JSON.parse((calls[0] as any)[1].body);
    expect(body.text).toContain("黑名单");
    expect(body.text).toContain("123");
  });

  it("/blacklist from non-owner is silently ignored", async () => {
    await setOwnerChatId(stateKv, "999");
    await addToBlacklist(stateKv, "123");
    const msg = { chat: { id: 888 }, text: "/blacklist" };
    await dispatch(msg, env as Parameters<typeof dispatch>[1]);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
