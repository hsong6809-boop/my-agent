import { useEffect, useMemo, useRef, useState } from "react";
import { FileText, Image as ImageIcon, ListTodo, Paperclip, RotateCcw, Square, X } from "lucide-react";
import { useApp, modelKey, type PendingAttachment } from "@/store/app-store";
import { useRuntime } from "@/store/runtime-store";
import { cn } from "@/lib/utils";
import { pushEscapeHandler } from "@/lib/escape-stack";
import type { Message } from "@/lib/types";

type MenuItem = { label: string; hint?: string; value: string };
type Menu = { kind: "slash" | "file"; items: MenuItem[]; index: number };

// selector 里不能现造数组，否则触发 React #185
const EMPTY_MESSAGES: Message[] = [];

const DEBOUNCE_MS = 140;
// data URL 会膨胀约 1/3，超过这个大小的文件先拦住
const MAX_FILE_BYTES = 6 * 1024 * 1024;
const ACCEPT = "image/*,application/pdf,text/*";

function readAsAttachment(file: File): Promise<PendingAttachment | null> {
  return new Promise((resolve) => {
    if (file.size > MAX_FILE_BYTES) return resolve(null);
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result ?? "");
      if (!url.startsWith("data:")) return resolve(null);
      resolve({ name: file.name, mime: file.type || "application/octet-stream", url, size: file.size });
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function Composer() {
  const sending = useApp((s) => s.sending);
  // 引擎还在跑（busy）就必须能终止：sending 只代表那一次 POST 还没返回，
  // 长任务里它随时可能先于任务结束被清掉，终止按钮不能跟着消失
  const busy = useApp((s) => (s.sessionId ? s.engine.status[s.sessionId] === "busy" : false));
  const stopping = useApp((s) => (s.sessionId ? s.stopping[s.sessionId] : undefined));
  const running = sending || busy;
  const projectId = useApp((s) => s.projectId);
  const createTask = useRuntime((s) => s.createTask);
  const send = useApp((s) => s.send);
  const abort = useApp((s) => s.abort);
  const sessionId = useApp((s) => s.sessionId);
  // 只认当前会话的那条，切走就不该再显示别的会话的重试入口
  const lastRequest = useApp((s) => (s.sessionId ? s.lastRequests[s.sessionId] : undefined));
  const clearLastRequest = useApp((s) => s.clearLastRequest);
  const runCommand = useApp((s) => s.runCommand);
  const searchFiles = useApp((s) => s.searchFiles);
  const commands = useApp((s) => s.commands);
  const models = useApp((s) => s.models);
  const model = useApp((s) => s.model);
  const selectModel = useApp((s) => s.selectModel);
  const agents = useApp((s) => s.agents);
  const agent = useApp((s) => s.agent);
  const selectAgent = useApp((s) => s.selectAgent);
  const messages = useApp((s) =>
    s.sessionId ? (s.engine.messages[s.sessionId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
  );

  const lastUserText = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.info.role !== "user") continue;
      const text = m.parts
        .filter((p) => p.type === "text")
        .map((p) => (p as { text?: string }).text ?? "")
        .join("");
      if (text.trim()) return text;
    }
    return "";
  }, [messages]);

  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [text, setText] = useState("");
  const [menu, setMenu] = useState<Menu | null>(null);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [hint, setHint] = useState("");
  const [autonomous, setAutonomous] = useState(false);

  useEffect(() => {
    ref.current?.focus();
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  // 补全菜单打开时占住 Esc：只关菜单，不中断任务
  const menuOpen = menu !== null;
  useEffect(() => {
    if (!menuOpen) return;
    return pushEscapeHandler(() => {
      setMenu(null);
      return true;
    });
  }, [menuOpen]);

  const flashHint = (text: string) => {
    setHint(text);
    setTimeout(() => setHint(""), 5000);
  };

  const addFiles = async (files: FileList | File[]) => {
    const incoming = Array.from(files);
    const tooBig = incoming.filter((f) => f.size > MAX_FILE_BYTES);
    if (tooBig.length) flashHint(`${tooBig[0].name} 超过 6 MB，未添加`);

    const accepted = await Promise.all(
      incoming.filter((f) => f.size <= MAX_FILE_BYTES).map(readAsAttachment),
    );
    const ok = accepted.filter((a): a is PendingAttachment => a !== null);
    if (ok.length < incoming.length - tooBig.length) {
      flashHint("有文件读取失败，可能不是受支持的图片 / PDF / 文本");
    }
    if (ok.length) setAttachments((prev) => [...prev, ...ok]);
  };

  const resize = (el: HTMLTextAreaElement) => {
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  };

  /** 根据光标位置决定要不要弹补全菜单 */
  const refreshMenu = (el: HTMLTextAreaElement) => {
    // 上一轮 @ 搜索的防抖先作废，避免输入已经离开 @ 之后旧结果还把菜单弹出来
    if (timerRef.current) clearTimeout(timerRef.current);
    const text = el.value;
    const caret = el.selectionStart ?? 0;

    if (/^\/[^\s]*$/.test(text)) {
      const prefix = text.slice(1).toLowerCase();
      const items = commands
        .filter((c) => c.name.toLowerCase().startsWith(prefix))
        .map((c) => ({ label: `/${c.name}`, hint: c.description ?? c.source, value: c.name }));
      setMenu(items.length ? { kind: "slash", items, index: 0 } : null);
      return;
    }

    const before = text.slice(0, caret);
    const at = /@([^\s@]*)$/.exec(before);
    if (at) {
      const query = at[1];
      timerRef.current = setTimeout(async () => {
        const files = await searchFiles(query);
        if (!ref.current) return;
        setMenu(
          files.length
            ? {
                kind: "file",
                items: files.slice(0, 12).map((f) => ({ label: f, value: f })),
                index: 0,
              }
            : null,
        );
      }, DEBOUNCE_MS);
      return;
    }

    setMenu(null);
  };

  const applyMenu = (el: HTMLTextAreaElement, choice: MenuItem) => {
    if (!menu) return;
    if (menu.kind === "slash") {
      el.value = `/${choice.value} `;
      setText(el.value);
    } else {
      const caret = el.selectionStart ?? el.value.length;
      const before = el.value.slice(0, caret);
      const after = el.value.slice(caret);
      el.value = before.replace(/@[^\s@]*$/, choice.value) + after;
      setText(el.value);
    }
    setMenu(null);
    resize(el);
    el.focus();
  };

  const submit = () => {
    const el = ref.current;
    if (!el) return;
    const text = el.value;
    if ((!text.trim() && !attachments.length) || running) return;

    const slash = /^\/(\S+)\s*([\s\S]*)$/.exec(text.trim());
    if (slash && !attachments.length && commands.some((c) => c.name === slash[1])) {
      el.value = "";
      setText("");
      resize(el);
      setMenu(null);
      void runCommand(slash[1], slash[2] ?? "");
      return;
    }

    if (autonomous && !attachments.length) {
      if (!projectId) {
        flashHint("当前没有项目，无法创建自主任务");
        return;
      }
      el.value = "";
      setText("");
      resize(el);
      setMenu(null);
      void createTask({ projectId, title: text.trim().slice(0, 24), goal: text.trim() }).catch((err) => {
        flashHint(err instanceof Error ? err.message : String(err));
      });
      return;
    }

    const files = attachments;
    el.value = "";
    // textarea 是受控的，只清 DOM 不清 state 会被 React 立刻写回去
    setText("");
    resize(el);
    setMenu(null);
    setAttachments([]);
    void send(text, files).catch((error) => {
      flashHint(`发送失败：${error instanceof Error ? error.message : String(error)}。可点击“重试上一条”。`);
    });
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;

    if (menu) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        setMenu((m) =>
          m ? { ...m, index: (m.index + delta + m.items.length) % m.items.length } : m,
        );
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const choice = menu.items[menu.index];
        if (choice) applyMenu(e.currentTarget, choice);
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
      return;
    }

    // 运行中按 Esc 中断统一由 lib/escape-stack 的最低优先级 fallback 处理

    // 空输入框按 ↑ 召回上一条自己发的话
    if (e.key === "ArrowUp" && !e.currentTarget.value && !running) {
      const last = lastUserText;
      if (last) {
        e.preventDefault();
        e.currentTarget.value = last;
        setText(last);
        resize(e.currentTarget);
      }
    }
  };

  return (
    <div className="shrink-0 px-6 pt-2 pb-3">
      <div
        className="relative mx-auto w-full max-w-[920px]"
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          if (e.dataTransfer.files.length) void addFiles(e.dataTransfer.files);
        }}
      >
        {menu && (
          <div className="absolute bottom-full left-0 z-20 mb-1 w-full overflow-hidden rounded-lg border border-border bg-popover shadow-lg">
            <div className="max-h-64 overflow-y-auto py-1">
              {menu.items.map((item, i) => (
                <button
                  key={item.label}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    if (ref.current) applyMenu(ref.current, item);
                  }}
                  onMouseEnter={() => setMenu((m) => (m ? { ...m, index: i } : m))}
                  className={cn(
                    "flex w-full items-baseline gap-2 px-2.5 py-1.5 text-left text-[12.5px]",
                    i === menu.index ? "bg-accent" : "hover:bg-accent/60",
                  )}
                >
                  <span
                    className={cn(
                      "shrink-0 font-mono",
                      menu.kind === "slash" ? "text-foreground" : "text-muted-foreground",
                    )}
                  >
                    {item.label}
                  </span>
                  {item.hint && (
                    <span className="min-w-0 truncate text-[11.5px] text-muted-foreground">
                      {item.hint}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}

        <div
          className={cn(
            "rounded-2xl border bg-background shadow-sm transition-all focus-within:border-brand/45 focus-within:shadow-md",
            dragging ? "border-brand/60 bg-brand-soft/40" : "border-border",
          )}
        >
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-3 pt-2.5">
              {attachments.map((file, i) => (
                <span
                  key={`${file.name}-${i}`}
                  className="flex max-w-[220px] items-center gap-1.5 rounded-md border border-border bg-muted/50 px-1.5 py-0.5 text-[11.5px]"
                >
                  <span className="shrink-0 opacity-60">
                    {file.mime.startsWith("image/") ? (
                    <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  </span>
                  <span className="min-w-0 truncate font-mono">{file.name}</span>
                  <span className="shrink-0 text-[11px] text-muted-foreground">
                    {formatSize(file.size)}
                  </span>
                  <button
                    onClick={() =>
                      setAttachments((prev) => prev.filter((_, idx) => idx !== i))
                    }
                    className="shrink-0 rounded px-0.5 text-muted-foreground transition-colors hover:text-destructive"
                    title="移除"
                  >
                    <X className="size-3" />
                  </button>
                </span>
              ))}
            </div>
          )}

          <textarea
            ref={ref}
            rows={2}
            placeholder="输入消息，Enter 发送，Shift+Enter 换行；/ 命令，@ 引用文件，可拖入附件"
            value={text}
            onChange={(e) => {
              setText(e.currentTarget.value);
              resize(e.currentTarget);
              refreshMenu(e.currentTarget);
            }}
            onKeyDown={onKeyDown}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files);
              if (files.length) {
                e.preventDefault();
                void addFiles(files);
              }
            }}
            onBlur={() => setTimeout(() => setMenu(null), 120)}
            className="max-h-60 w-full resize-none bg-transparent px-4 pt-3.5 pb-1.5 text-[14px] leading-[1.7] outline-none placeholder:text-muted-foreground"
          />

          {hint && (
            <div className="px-3.5 pb-1 text-[11.5px] text-amber-700 dark:text-amber-400">
              {hint}
            </div>
          )}

          <div className="flex items-center gap-2 px-3 pb-2.5">
            {models.length > 0 && (
              <select
                value={model ? modelKey(model) : ""}
                onChange={(e) => selectModel(e.target.value)}
                title={model ? `${model.providerName} / ${model.modelName}` : "选择模型"}
                className="max-w-[170px] truncate rounded-md border border-border bg-background px-1.5 py-0.5 text-[12px] outline-none"
              >
                {models.map((m) => (
                  <option key={modelKey(m)} value={modelKey(m)}>
                    {m.modelName} · {m.providerName}
                  </option>
                ))}
              </select>
            )}
            {agents.length > 0 && (
              <select
                value={agent ?? ""}
                onChange={(e) => selectAgent(e.target.value)}
                title="Agent 模式"
                className="rounded-md border border-border bg-background px-1.5 py-0.5 text-[12px] outline-none"
              >
                {agents.map((a) => (
                  <option key={a.name} value={a.name}>
                    {a.name}
                  </option>
                ))}
              </select>
            )}

            <button
              onClick={() => setAutonomous((value) => !value)}
              title="切换为自主任务：按目标持续执行，而不是只发送一轮消息"
              className={cn(
                "flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11.5px] transition-colors",
                autonomous
                  ? "border-brand/40 bg-brand-soft text-brand"
                  : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              <ListTodo className="size-3.5" />
              自主任务
            </button>

            <input
              ref={fileRef}
              type="file"
              multiple
              accept={ACCEPT}
              className="hidden"
              onChange={(e) => {
                if (e.target.files) void addFiles(e.target.files);
                e.target.value = "";
              }}
            />
            <button
              onClick={() => fileRef.current?.click()}
              title="添加附件（图片 / PDF / 文本，单文件 6 MB 以内）"
              className="rounded-md border border-border px-1.5 py-0.5 text-[11.5px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <Paperclip className="size-3.5" />
            </button>

            <div className="flex-1" />

            {running ? (
              <button
                onClick={() =>
                  stopping
                    ? undefined
                    : void abort().catch((error) => flashHint(`终止失败：${error instanceof Error ? error.message : String(error)}`))
                }
                disabled={Boolean(stopping)}
                title={stopping ? "已发出终止请求，正在等引擎结束当前步骤" : "终止当前任务（Esc）"}
                className="flex items-center gap-1.5 rounded-lg border border-destructive/30 bg-destructive/5 px-2.5 py-1 text-[12.5px] text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-60"
              >
                <Square className="size-3" />
                {stopping ? "正在停止…" : "终止"}
              </button>
            ) : (
              <>
                {lastRequest && (
                  <button
                    onClick={() => {
                      const request = lastRequest;
                      clearLastRequest(sessionId ?? undefined);
                      void send(request.text, request.attachments).catch((error) => {
                        flashHint(`重试失败：${error instanceof Error ? error.message : String(error)}`);
                      });
                    }}
                    title="重新发送本会话的上一条请求"
                    className="flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <RotateCcw className="size-3" />重试上一条
                  </button>
                )}
                <button
                  onClick={submit}
                  disabled={!text.trim() && attachments.length === 0}
                  className="rounded-lg bg-primary px-3 py-1 text-[12.5px] text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {autonomous ? "创建任务" : "发送"}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
</div>
  );
}
