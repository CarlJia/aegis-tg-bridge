import type { Env } from "../config";
import { getBlacklist, getSummary } from "../kv/store";
import type { SummaryEntry } from "../kv/store";
import { assertOwner } from "./assert-owner";
import { tgSendMessage } from "../telegram/api";

const DAYS_WINDOW = 7;
const MAX_MESSAGE_LENGTH = 3500;
const BLACKLIST_SECTION_BUDGET = 1200;
const MAX_SNIPPETS_PER_USER = 3;
const MAX_SNIPPET_LENGTH = 100;

interface RuleBlockedRecord {
  ts: number;
  date: string;
  snippet: string;
  ruleHit: string;
  hasMedia: boolean;
}

interface RuleBlockedUser {
  chatId: string;
  username?: string;
  firstName?: string;
  count: number;
  lastTs: number;
  lastDate: string;
  rules: Set<string>;
  records: RuleBlockedRecord[];
}

/** Telegram HTML parse_mode 下，输出动态内容前必须转义，避免 < > & 导致发送失败。 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatDate(base: Date, offsetDays: number): string {
  const d = new Date(base);
  d.setDate(d.getDate() + offsetDays);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/** 生成可点击访问用户资料的 HTML 链接（优先 t.me/@username，降级 tg://user?id=）。 */
function formatUserLink(
  chatId: string,
  username?: string,
  firstName?: string
): string {
  const safeId = escapeHtml(chatId);
  if (username) {
    const url = `https://t.me/${encodeURIComponent(username)}`;
    return `<a href="${url}">@${escapeHtml(username)}</a> (<code>${safeId}</code>)`;
  }
  const label = firstName ? escapeHtml(firstName) : "查看用户";
  return `<a href="tg://user?id=${safeId}">${label}</a> (<code>${safeId}</code>)`;
}

function formatSnippet(record: RuleBlockedRecord): string {
  const normalized = record.snippet.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return record.hasMedia ? "[媒体消息]" : "[空消息]";
  }
  const clipped =
    normalized.length > MAX_SNIPPET_LENGTH
      ? `${normalized.slice(0, MAX_SNIPPET_LENGTH)}…`
      : normalized;
  return escapeHtml(clipped);
}

function aggregateRuleBlocked(
  dailySummaries: { date: string; entries: SummaryEntry[] }[]
): { users: RuleBlockedUser[]; totalHits: number } {
  const map = new Map<string, RuleBlockedUser>();
  let totalHits = 0;

  for (const { date, entries } of dailySummaries) {
    for (const entry of entries) {
      totalHits += 1;
      const record: RuleBlockedRecord = {
        ts: entry.ts,
        date,
        snippet: entry.snippet ?? "",
        ruleHit: entry.rule_hit ?? "",
        hasMedia: Boolean(entry.has_media),
      };
      const existing = map.get(entry.chat_id);
      if (existing) {
        existing.count += 1;
        existing.records.push(record);
        if (entry.ts >= existing.lastTs) {
          existing.lastTs = entry.ts;
          existing.lastDate = date;
          if (entry.username) existing.username = entry.username;
          if (entry.first_name) existing.firstName = entry.first_name;
        } else {
          if (!existing.username && entry.username) existing.username = entry.username;
          if (!existing.firstName && entry.first_name) existing.firstName = entry.first_name;
        }
        if (entry.rule_hit) {
          existing.rules.add(entry.rule_hit);
        }
      } else {
        const rules = new Set<string>();
        if (entry.rule_hit) {
          rules.add(entry.rule_hit);
        }
        map.set(entry.chat_id, {
          chatId: entry.chat_id,
          username: entry.username,
          firstName: entry.first_name,
          count: 1,
          lastTs: entry.ts,
          lastDate: date,
          rules,
          records: [record],
        });
      }
    }
  }

  const users = Array.from(map.values())
    .map((u) => {
      u.records.sort((a, b) => b.ts - a.ts);
      return u;
    })
    .sort((a, b) => b.lastTs - a.lastTs || b.count - a.count);

  return { users, totalHits };
}

/** 逐条累加而非整体 slice，避免截断在 HTML 标签中间导致发送失败。 */
function formatSectionLines(
  items: string[],
  emptyText: string,
  budget: number
): string {
  if (items.length === 0) return emptyText;

  const lines: string[] = [];
  let length = 0;
  let truncated = false;

  for (const line of items) {
    const nextLength = length + (lines.length > 0 ? 1 : 0) + line.length;
    if (lines.length > 0 && nextLength > budget) {
      truncated = true;
      break;
    }
    lines.push(line);
    length = nextLength;
  }

  const tail = truncated ? `\n…（仅显示前 ${lines.length} 人）` : "";
  return `${lines.join("\n")}${tail}`;
}

export async function handleBlacklist(
  message: { chat: { id: number } },
  env: Env,
  ownerChatId?: string | null
): Promise<void> {
  if (!(await assertOwner(message, env, ownerChatId))) return;

  const now = new Date();
  const dates = Array.from({ length: DAYS_WINDOW }, (_, i) =>
    formatDate(now, -i)
  );

  const [blacklist, ...summaries] = await Promise.all([
    getBlacklist(env.STATE),
    ...dates.map((date) => getSummary(env.STATE, date)),
  ]);

  const dailySummaries = dates.map((date, idx) => ({
    date,
    entries: summaries[idx],
  }));
  const { users: ruleUsers, totalHits } = aggregateRuleBlocked(dailySummaries);

  const blacklistHeader = `<b>黑名单</b>（共 ${blacklist.length} 人）`;
  const blacklistItems = blacklist.map(
    (id) => `• ${formatUserLink(id)}`
  );
  const blacklistBody = formatSectionLines(
    blacklistItems,
    "（空）",
    BLACKLIST_SECTION_BUDGET
  );
  const blacklistSection = `${blacklistHeader}\n${blacklistBody}`;

  const ruleHeader = `<b>近 ${DAYS_WINDOW} 天规则拦截</b>（共 ${ruleUsers.length} 人，累计 ${totalHits} 条）`;
  const remainingBudget = Math.max(
    400,
    MAX_MESSAGE_LENGTH - blacklistSection.length - ruleHeader.length - 4
  );
  const ruleItems = ruleUsers.map((u) => {
    const ruleText =
      u.rules.size > 0
        ? `，规则: ${escapeHtml(Array.from(u.rules).sort().join(", "))}`
        : "";
    const head = `• ${formatUserLink(u.chatId, u.username, u.firstName)}（${u.count} 条，最近 ${u.lastDate}${ruleText}）`;
    const shownRecords = u.records.slice(0, MAX_SNIPPETS_PER_USER);
    const snippetLines = shownRecords.map(
      (r) => `  ↳ 原文: ${formatSnippet(r)}`
    );
    const hiddenCount = u.records.length - shownRecords.length;
    if (hiddenCount > 0) {
      snippetLines.push(`  …（另有 ${hiddenCount} 条未展开）`);
    }
    return `${head}\n${snippetLines.join("\n")}`;
  });
  const ruleBody = formatSectionLines(ruleItems, "（无）", remainingBudget);
  const ruleSection = `${ruleHeader}\n${ruleBody}`;

  await tgSendMessage(
    env,
    message.chat.id,
    `${blacklistSection}\n\n${ruleSection}`,
    { disableWebPagePreview: true }
  );
}
