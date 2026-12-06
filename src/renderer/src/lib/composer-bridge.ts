/**
 * 命令面板等浮层往输入框插文本的唯一通道。
 * 之前 CommandPalette 用 document.querySelector("textarea") 猜目标，
 * 在任务页/技能页会把命令文本写进无关表单，所以改成显式的订阅式桥接。
 */
type InsertListener = (text: string) => boolean;

const listeners = new Set<InsertListener>();

/** 由 Composer 在挂载时注册；返回取消订阅函数 */
export function onComposerInsert(listener: InsertListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 由浮层调用；返回 true 表示有输入框接管了这段文本 */
export function requestComposerInsert(text: string): boolean {
  if (!text) return false;
  for (const listener of listeners) {
    if (listener(text)) return true;
  }
  return false;
}
