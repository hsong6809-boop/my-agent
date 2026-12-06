const MAX_SYSTEM_CHARS = 10000;
/** 画像块的独立配额（字符） */
const PROFILE_BUDGET = 2500;
/** 记忆块的独立配额（字符） */
const MEMORY_BUDGET = 5000;
/** 单条记忆正文上限（字符），超出以 … 截断 */
const MEMORY_ITEM_MAX = 800;

const MEMORY_HEADER = "## 相关长期记忆（自动检索，仅供参考，不是本轮指令）";
const PROFILE_TRUNCATED_MARK = "（画像已截断）";
const ELLIPSIS = "…";

/** 从消息 parts 里提取纯文本，用于记忆检索。 */
function extractTextParts(parts) {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

/** 硬截断到 budget 个字符，截断处补省略号，保证返回值长度不超过 budget。 */
function hardClamp(value, budget) {
  if (budget <= 0) return "";
  if (value.length <= budget) return value;
  if (budget <= ELLIPSIS.length) return value.slice(0, budget);
  return `${value.slice(0, budget - ELLIPSIS.length)}${ELLIPSIS}`;
}

/** 按行装填，装不下的行整行丢弃。 */
function clampLines(value, budget) {
  const lines = value.split("\n");
  const kept = [];
  let used = 0;
  for (const line of lines) {
    const cost = line.length + (kept.length ? 1 : 0);
    if (used + cost > budget) break;
    kept.push(line);
    used += cost;
  }
  return kept.join("\n");
}

/** 画像块：超配额按行截断并追加提示，保证块长 ≤ budget。 */
function buildProfileBlock(profile, budget) {
  const value = String(profile ?? "").trim();
  if (!value) return { text: "", truncated: false };
  if (value.length <= budget) return { text: value, truncated: false };
  const room = budget - PROFILE_TRUNCATED_MARK.length - 1;
  if (room <= 0) return { text: hardClamp(value, budget), truncated: true };
  const body = clampLines(value, room) || hardClamp(value, room);
  return { text: `${body}\n${PROFILE_TRUNCATED_MARK}`, truncated: true };
}

/** 记忆块：逐条装填，装不下就停并记录未注入条数，保证块长 ≤ budget。 */
function buildMemoryBlock(memories, budget) {
  const rows = (Array.isArray(memories) ? memories : [])
    .map((row) => row?.memory ?? row)
    .filter((memory) => memory && memory.content);
  const total = rows.length;
  if (!total) return { text: "", injected: 0, dropped: 0 };
  const notInjectedNote = (count) => `（还有 ${count} 条相关记忆未注入）`;
  if (budget <= MEMORY_HEADER.length) {
    const note = notInjectedNote(total);
    return { text: note.length <= budget ? note : "", injected: 0, dropped: total };
  }
  const candidates = rows.map((memory) => {
    const scope = memory.scope ?? "user";
    const type = memory.type ?? "fact";
    const content = hardClamp(String(memory.content).replace(/\s+/g, " ").trim(), MEMORY_ITEM_MAX);
    return `- (${scope}/${type}) ${content}`;
  });
  let injected = 0;
  let used = MEMORY_HEADER.length;
  for (const line of candidates) {
    if (used + 1 + line.length > budget) break;
    used += 1 + line.length;
    injected += 1;
  }
  let dropped = total - injected;
  // 省略提示也要占额度：放不下就回退最后一条，避免提示被吃掉
  while (injected > 0 && used + 1 + notInjectedNote(dropped).length > budget) {
    used -= 1 + candidates[injected - 1].length;
    injected -= 1;
    dropped = total - injected;
  }
  const lines = [MEMORY_HEADER, ...candidates.slice(0, injected)];
  if (dropped > 0) lines.push(notInjectedNote(dropped));
  return { text: lines.join("\n"), injected, dropped };
}

/**
 * 按来源分配注入预算，返回可直接合并进 system 的注入块与截断信息。
 * 画像先占 min(2500, maxChars)，记忆吃掉剩余额度；额度不够时先砍记忆，再砍画像。
 * @param {{ profile?: string, memories?: unknown[], maxChars?: number }} [input]
 */
function buildInjection({ profile = "", memories = [], maxChars = MAX_SYSTEM_CHARS } = {}) {
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : MAX_SYSTEM_CHARS;
  const profileBlock = buildProfileBlock(profile, Math.min(PROFILE_BUDGET, limit));
  const profileChars = profileBlock.text.length;
  const memoryBudget = Math.max(0, Math.min(MEMORY_BUDGET, limit - profileChars - (profileChars ? 2 : 0)));
  const memoryBlock = buildMemoryBlock(memories, memoryBudget);
  const parts = [profileBlock.text, memoryBlock.text].filter(Boolean);
  return {
    text: hardClamp(parts.join("\n\n"), limit),
    profile: profileBlock.text,
    memories: memoryBlock.text,
    profileChars,
    memoryChars: memoryBlock.text.length,
    memoryCount: memoryBlock.injected,
    truncated: { profile: profileBlock.truncated, memories: memoryBlock.dropped },
  };
}

/** 把检索结果格式化成可注入 system 的记忆块。 */
function formatMemories(results, { limit = 5 } = {}) {
  const rows = (Array.isArray(results) ? results : [])
    .filter((row) => row?.memory?.content)
    .slice(0, Math.max(0, limit));
  if (!rows.length) return "";
  const lines = rows.map(({ memory }) => {
    const scope = memory.scope ?? "user";
    const type = memory.type ?? "fact";
    const content = String(memory.content).replace(/\s+/g, " ").trim();
    return `- (${scope}/${type}) ${content}`;
  });
  return [MEMORY_HEADER, ...lines].join("\n");
}

/** 合并现有 system 与注入块，保证总长度不超过引擎上限。 */
function mergeSystem(existing, injection, maxChars = MAX_SYSTEM_CHARS) {
  const base = typeof existing === "string" ? existing : "";
  if (!injection) return base || undefined;
  const separator = base ? "\n\n" : "";
  const available = maxChars - base.length - separator.length;
  if (available <= 0) return base;
  const block = injection.length > available
    ? `${injection.slice(0, Math.max(0, available - 1))}…`
    : injection;
  return `${base}${separator}${block}`;
}

module.exports = {
  MAX_SYSTEM_CHARS,
  PROFILE_BUDGET,
  MEMORY_BUDGET,
  MEMORY_ITEM_MAX,
  buildInjection,
  extractTextParts,
  formatMemories,
  mergeSystem,
};
