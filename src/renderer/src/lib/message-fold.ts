import type { Part } from "./types";

/** 属于「过程」的 part 类型：思考、工具调用、子会话、agent 切换、改动快照与步骤标记 */
const PROCESS_TYPES = new Set([
  "reasoning",
  "tool",
  "subtask",
  "agent",
  "patch",
  "step-start",
  "step-finish",
]);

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
 * 把一条已完成的助手消息拆成「过程」和「最终回答」。
 *
 * 规则：以最后一个过程 part（思考/工具/子会话/…）为界，其后若存在正文，
 * 则之前的全部内容收进一个折叠块，只把最终回答露出来；否则不折叠。
 * 这样一回合只有「过程」和「回答」两层，而不是每个思考/工具各自折叠。
 */
export function splitAssistantParts(parts: Part[]): FoldSplit {
  let lastProcessIndex = -1;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (PROCESS_TYPES.has(parts[i].type)) {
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
