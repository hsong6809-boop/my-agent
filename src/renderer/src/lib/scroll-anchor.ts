/**
 * 消息列表「滚到哪」的决策全部收在这里，组件只负责把结论落到 virtualizer 上。
 *
 * 虚拟化的行高是估出来的（折叠块 240、助手 168、用户 72），真实高度要等挂载后
 * 才测得到；所以「什么时候定位、定位到哪」必须和「什么时候可以写 offset」
 * 分开判断，否则就会用上一帧的下标去滚，落点总是差一截。
 */

export type AnchorDecision =
  /** 不产生定位请求：数据没就绪 / 已经定位过 */
  | { kind: "none" }
  /** 保持当前位置，只露出「回到底部」 */
  | { kind: "keep"; pinned: false }
  /** 已吸底：跟随新内容（允许节流） */
  | { kind: "follow"; pinned: true }
  /** 定位到末条并吸底 */
  | { kind: "end"; index: number; pinned: true };

export const NO_ANCHOR: AnchorDecision = { kind: "none" };

export interface InitialAnchorInput {
  /** 当前这批消息所属的会话；数据还没落地时是 null */
  sessionKey: string | null;
  /** 该会话的历史是否已经落到界面上 */
  ready: boolean;
  /** 当前行数（含 busy 时那一行状态行） */
  rowCount: number;
  /** 上一次已经定位过的会话 */
  anchoredForKey: string | null;
}

/**
 * 进入一个会话（首帧、切换、新建后第一条消息）该停在哪。
 *
 * 数据没就绪就返回 none：此时 `rowCount` 要么是 0，要么还是上一个会话的残迹，
 * 拿它当目标只会滚到一个和内容无关的位置。等 `ready` 变 true 的那一帧再定位，
 * 目标一定是当时真实的末条。
 */
export function resolveInitialAnchor(input: InitialAnchorInput): AnchorDecision {
  const { sessionKey, ready, rowCount, anchoredForKey } = input;
  if (!sessionKey || !ready || rowCount <= 0) return NO_ANCHOR;
  if (anchoredForKey === sessionKey) return NO_ANCHOR;
  return { kind: "end", index: rowCount - 1, pinned: true };
}

export interface AfterSendInput {
  sessionKey: string | null;
  previousSessionKey: string | null;
  /** 最新一条用户消息 id；没有用户消息时为 null */
  lastUserId: string | null;
  previousUserId: string | null;
  rowCount: number;
  /** 当前是否处于吸底跟随 */
  pinned: boolean;
}

/**
 * 一次消息变化之后该停在哪。
 *
 * 三条约定：
 * - 换会话不是「又发了一条」，位置归 resolveInitialAnchor 管，这里返回 none，免得两次定位打架；
 * - 自己发的消息必须吸底，哪怕刚才正在上翻读历史；
 * - 别人（引擎/流式）带来的新内容，在用户上翻时一个像素都不动，只露出「回到底部」。
 */
export function resolveAfterSend(input: AfterSendInput): AnchorDecision {
  const { sessionKey, previousSessionKey, lastUserId, previousUserId, rowCount, pinned } = input;
  if (!sessionKey || rowCount <= 0) return NO_ANCHOR;
  if (sessionKey !== previousSessionKey) return NO_ANCHOR;
  if (lastUserId !== null && lastUserId !== previousUserId) {
    return { kind: "end", index: rowCount - 1, pinned: true };
  }
  if (!pinned) return { kind: "keep", pinned: false };
  return { kind: "follow", pinned: true };
}

/** 决策要不要写 offset（keep / none 都不写） */
export function anchorWritesOffset(decision: AnchorDecision): boolean {
  return decision.kind === "end" || decision.kind === "follow";
}

/** 决策之后「回到底部」按钮该不该出现 */
export function anchorShowsJump(decision: AnchorDecision): boolean {
  return decision.kind === "keep";
}
