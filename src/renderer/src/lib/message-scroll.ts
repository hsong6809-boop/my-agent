/**
 * Cmd+K 要把列表滚动到某条消息，但虚拟滚动下目标行可能还没渲染。
 * 用一个小小的中转站解耦：命令面板发请求，持有 MessageList ref 的地方响应。
 */
type Handler = (messageId: string) => boolean;

let handler: Handler | null = null;

export function registerMessageScroller(fn: Handler | null) {
  handler = fn;
}

/** 返回是否成功定位（false 表示目标消息不在当前会话里） */
export function requestScrollToMessage(messageId: string): boolean {
  return handler?.(messageId) ?? false;
}
