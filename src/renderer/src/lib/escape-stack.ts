/**
 * Esc 的唯一监听点。
 *
 * 浮层和「中断任务」都挂在 window 上时，各监听各的，stopPropagation 拦不住兄弟监听器，
 * 于是关面板会连带中断任务。这里改成显式分层：打开的浮层压栈（后打开的优先），
 * 只有整栈都没消费时才落到最低优先级的 fallback。
 */
type EscapeHandler = () => boolean;

interface Entry {
  handler: EscapeHandler;
  active: boolean;
}

const entries: Entry[] = [];
let fallback: (() => void) | null = null;
let listening = false;

function onKeyDown(event: KeyboardEvent): void {
  if (event.key !== "Escape" && event.key !== "Esc") return;
  // 输入法组字时的 Esc 归输入法，不参与分层消费
  if (event.isComposing) return;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry?.active) continue;
    if (entry.handler()) {
      event.preventDefault();
      return;
    }
  }
  fallback?.();
}

function listen(): void {
  if (listening || typeof window === "undefined") return;
  window.addEventListener("keydown", onKeyDown, true);
  listening = true;
}

/** 压入一个处理器（返回 true 表示已消费）。返回的释放函数可重复调用。 */
export function pushEscapeHandler(handler: EscapeHandler): () => void {
  const entry: Entry = { handler, active: true };
  entries.push(entry);
  listen();
  return () => {
    if (!entry.active) return;
    entry.active = false;
    const index = entries.indexOf(entry);
    if (index >= 0) entries.splice(index, 1);
  };
}

/** 注册最低优先级的行为（如中断当前任务）；整栈未消费时才会被调用。 */
export function setEscapeFallback(handler: (() => void) | null): void {
  fallback = handler;
  if (handler) listen();
}
