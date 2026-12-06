import type { Message, Part } from "./types";

/**
 * 能当「过程与回答的分界线」的 part：思考、工具调用、子会话、agent 切换、改动快照。
 *
 * 注意不能把 step-start / step-finish 算进分界：引擎每条消息都以 step-finish 结尾，
 * 拿它当边界的话边界永远在最后一个 part 上，后面没有正文，整轮就折不起来。
 */
const BOUNDARY_TYPES = new Set(["reasoning", "tool", "subtask", "agent", "patch"]);

export function isBoundary(part: Part): boolean {
  return BOUNDARY_TYPES.has(part.type);
}

/** 折叠块标题上那句摘要：主会话和子代理面板共用，别让两处文案漂移 */
export function summarizeProcessParts(parts: Part[]): { reasoning: number; tools: number; label: string } {
  let reasoning = 0;
  let tools = 0;
  for (const part of parts) {
    if (part.type === "reasoning") reasoning += 1;
    else if (part.type === "tool") tools += 1;
  }
  const label =
    [reasoning ? `${reasoning} 段思考` : null, tools ? `${tools} 次工具调用` : null]
      .filter(Boolean)
      .join(" · ") || `${parts.length} 个步骤`;
  return { reasoning, tools, label };
}

export interface FoldSplit {
  /** 折叠区内的过程 parts（思考 + 工具调用等） */
  processParts: Part[];
  /** 最终回答及其后的 parts，保持正常渲染 */
  visibleParts: Part[];
  /** 是否应把过程合并成一个折叠块 */
  folding: boolean;
}

function hasText(part: Part): boolean {
  return part.type === "text" && Boolean((part as { text?: string }).text?.trim());
}

/**
 * 把一条已完成的助手消息拆成「过程和最终回答」。
 *
 * 规则：以最后一个过程 part（思考/工具/子会话/…）为界，其后若存在正文，
 * 则之前的全部内容收进一个折叠块，只把最终回答露出来；否则不折叠。
 * 这样一回合只有「过程」和「回答」两层，而不是每个思考/工具各自折叠。
 */
export function splitAssistantParts(parts: Part[]): FoldSplit {
  let lastProcessIndex = -1;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (isBoundary(parts[i])) {
      lastProcessIndex = i;
      break;
    }
  }
  if (lastProcessIndex < 0) {
    return { processParts: [], visibleParts: parts, folding: false };
  }
  const visibleParts = parts.slice(lastProcessIndex + 1);
  if (!visibleParts.some(hasText)) {
    return { processParts: [], visibleParts: parts, folding: false };
  }
  return { processParts: parts.slice(0, lastProcessIndex + 1), visibleParts, folding: true };
}

/* ------------------------- 跨消息的一回合折叠 ------------------------- */

/**
 * 引擎每跑一次工具就单独产出一条 assistant 消息，所以「本轮的过程」散在好几条消息里。
 * 只按单条消息折叠的话，除最后一条外全都折不起来，界面上仍是一堆展开的思考和工具卡。
 */
export interface FoldedTurn {
  kind: "folded";
  /** 用本轮第一条助手消息的 id 做稳定 key */
  id: string;
  /** 收进「过程」块的全部 parts（前面几条消息 + 最终回答消息里正文之前的部分） */
  processParts: Part[];
  /** 最终回答所在的消息 */
  answer: Message;
  /** 最终回答消息里需要显示的部分（从第一条正文开始） */
  answerParts: Part[];
  /** 被并进过程块的助手消息 id，用于定位和调试 */
  hiddenIds: string[];
}

export type MessageRow =
  | { kind: "message"; message: Message }
  | FoldedTurn;

/**
 * 已完成的一轮折出来以后内容不会再变，缓存住引用，
 * 否则每次流式片段都会生成新对象，把 memo 的行全部打回重渲染。
 */
const foldCache = new Map<string, FoldedTurn>();
const FOLD_CACHE_LIMIT = 500;

function buildFold(turn: Message[]): FoldedTurn | null {
  // 以整轮「最后一个过程 part」为界：它之前的全部收进折叠块，之后才是最终回答。
  // 边界之后的内容可能还横跨后面几条消息（模型常在工具调用后单独发一条纯正文），
  // 这些也一并算进最终回答，所以不能用「最后一条消息里的第一段正文」当界。
  let boundaryMessage = -1;
  let boundaryPart = -1;
  for (let m = turn.length - 1; m >= 0 && boundaryMessage < 0; m -= 1) {
    const parts = turn[m].parts;
    for (let p = parts.length - 1; p >= 0; p -= 1) {
      if (isBoundary(parts[p])) {
        boundaryMessage = m;
        boundaryPart = p;
        break;
      }
    }
  }
  if (boundaryMessage < 0) return null;

  const answer = turn[boundaryMessage];
  const answerParts = [
    ...answer.parts.slice(boundaryPart + 1),
    ...turn.slice(boundaryMessage + 1).flatMap((message) => message.parts),
  ];
  // 界后面没有正文就说明这一轮还没说出最终结论，整段保持原样
  if (!answerParts.some(hasText)) return null;

  const cacheKey = `${turn[0].info.id}:${turn.length}:${boundaryMessage}:${boundaryPart}`;
  const cached = foldCache.get(cacheKey);
  if (cached) return cached;

  const processParts = [
    ...turn.slice(0, boundaryMessage).flatMap((message) => message.parts),
    ...answer.parts.slice(0, boundaryPart + 1),
  ];
  if (!processParts.length) return null;

  const folded: FoldedTurn = {
    kind: "folded",
    id: turn[0].info.id,
    processParts,
    answer,
    answerParts,
    // 除边界消息外，其余助手消息的内容都并进了这一行
    hiddenIds: turn.filter((_, index) => index !== boundaryMessage).map((message) => message.info.id),
  };
  if (foldCache.size > FOLD_CACHE_LIMIT) foldCache.clear();
  foldCache.set(cacheKey, folded);
  return folded;
}

/**
 * 把消息列表整理成渲染行：一回合（连续多条助手消息）合并成一行。
 * foldingDisabled 只应该作用于正在进行的那一轮——流式期间保持展开。
 */
export function foldMessages(
  messages: Message[],
  { foldingDisabled = false }: { foldingDisabled?: boolean } = {},
): MessageRow[] {
  const rows: MessageRow[] = [];
  let index = 0;
  while (index < messages.length) {
    const current = messages[index];
    if (current.info.role !== "assistant") {
      rows.push({ kind: "message", message: current });
      index += 1;
      continue;
    }
    let end = index;
    while (end < messages.length && messages[end].info.role === "assistant") end += 1;
    const turn = messages.slice(index, end);
    const isLastTurn = end >= messages.length;
    const folded = isLastTurn && foldingDisabled ? null : buildFold(turn);
    if (folded) rows.push(folded);
    else for (const message of turn) rows.push({ kind: "message", message });
    index = end;
  }
  return rows;
}
