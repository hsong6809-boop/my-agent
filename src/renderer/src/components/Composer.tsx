import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FileText,
  Image as ImageIcon,
  ListChecks,
  ListPlus,
  ListTodo,
  Paperclip,
  RotateCcw,
  Square,
  X,
} from "lucide-react";
import { useApp, modelKey, sessionTitleOf, type PendingAttachment } from "@/store/app-store";
import { useRuntime } from "@/store/runtime-store";
import { onComposerInsert } from "@/lib/composer-bridge";
import { cn } from "@/lib/utils";
import { pushEscapeHandler } from "@/lib/escape-stack";
import type { Message } from "@/lib/types";

type MenuItem = { label: string; hint?: string; value: string };
type Menu = { kind: "slash" | "file"; items: MenuItem[]; index: number };

/** 一个会话的输入态：正文与附件一起存，切会话时整体切换 */
export interface ComposerDraft {
  text: string;
  attachments: PendingAttachment[];
}

/** 运行中按 Enter 攒下的待发内容，本轮结束（engine.status 转空闲）后依次放出 */
export interface QueuedTurn {
  text: string;
  attachments: PendingAttachment[];
}

export type DraftMap = Record<string, ComposerDraft>;
export type QueueMap = Record<string, QueuedTurn[]>;

// selector 里不能现造数组，否则触发 React #185
const EMPTY_MESSAGES: Message[] = [];
const EMPTY_ATTACHMENTS: PendingAttachment[] = [];
const EMPTY_DRAFT: ComposerDraft = { text: "", attachments: EMPTY_ATTACHMENTS };
const EMPTY_QUEUE: QueuedTurn[] = [];

/** 引擎会话还没建出来时，输入先落在这一格，不会和任何会话混 */
export const NO_SESSION_KEY = "__no-session__";

const DEBOUNCE_MS = 140;
// data URL 会膨胀约 1/3，超过这个大小的文件先拦住
const MAX_FILE_BYTES = 6 * 1024 * 1024;
const ACCEPT = "image/*,application/pdf,text/*";

export function draftKeyOf(sessionId: string | null | undefined): string {
  return sessionId ?? NO_SESSION_KEY;
}

export function readDraft(drafts: DraftMap, key: string): ComposerDraft {
  return drafts[key] ?? EMPTY_DRAFT;
}

export function writeDraft(drafts: DraftMap, key: string, patch: Partial<ComposerDraft>): DraftMap {
  const prev = readDraft(drafts, key);
  const next: ComposerDraft = {
    text: patch.text ?? prev.text,
    attachments: patch.attachments ?? prev.attachments,
  };
  if (next.text === prev.text && next.attachments === prev.attachments) return drafts;
  return { ...drafts, [key]: next };
}

export function queuedTurns(queues: QueueMap, key: string): QueuedTurn[] {
  return queues[key] ?? EMPTY_QUEUE;
}

export function enqueueTurn(queues: QueueMap, key: string, turn: QueuedTurn): QueueMap {
  return { ...queues, [key]: [...queuedTurns(queues, key), turn] };
}

/** 一次只放一条：本轮刚结束就发一条，剩下的等下一次空闲，仍然保持一条一条的节奏 */
export function takeQueuedTurn(
  queues: QueueMap,
  key: string,
): { queues: QueueMap; turn: QueuedTurn | null } {
  const list = queuedTurns(queues, key);
  if (!list.length) return { queues, turn: null };
  const [turn, ...rest] = list;
  const next = { ...queues };
  if (rest.length) next[key] = rest;
  else delete next[key];
  return { queues: next, turn };
}

export function dropQueue(queues: QueueMap, key: string): QueueMap {
  if (!queues[key]?.length) return queues;
  const next = { ...queues };
  delete next[key];
  return next;
}

/** 按钮上的数字是「点下去之后队列里有几条」，让人知道自己在排第几位 */
export function queueCountLabel(queuedCount: number, hasPending: boolean): string {
  return `加入队列（${queuedCount + (hasPending ? 1 : 0)}）`;
}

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

/** 轻量专家推荐：按中文 bigram / 英文词与专家名称、描述的重合度打分，只推一个高置信结果。 */
function recommendExpert(text: string, experts: Array<{ id: string; name: string; description: string; category: string; enabled: boolean }>) {
  const value = text.trim().toLowerCase();
  if (value.length < 4) return null;
  const terms = new Set<string>(value.match(/[a-z0-9_]{2,}/g) ?? []);
  const cjk = value.replace(/[^\u4e00-\u9fff]/g, "");
  for (let index = 0; index < cjk.length - 1; index += 1) terms.add(cjk.slice(index, index + 2));
  let best: { expert: (typeof experts)[number]; score: number } | null = null;
  for (const expert of experts) {
    if (!expert.enabled) continue;
    const haystack = `${expert.name} ${expert.description} ${expert.category}`.toLowerCase();
    let score = 0;
    for (const term of terms) if (haystack.includes(term)) score += 1;
    if (score >= 2 && (!best || score > best.score)) best = { expert, score };
  }
  return best?.expert ?? null;
}

/** 输入框按内容增高，上限跟着视口走：写长文时框要能长起来，固定 240px 会把整段话压成一条缝 */
function resizeTextarea(el: HTMLTextAreaElement) {
  el.style.height = "auto";
  const cap = Math.max(240, Math.round(window.innerHeight * 0.45));
  el.style.height = `${Math.min(el.scrollHeight, cap)}px`;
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
  const experts = useApp((s) => s.experts);
  const expert = useApp((s) => s.expert);
  const selectExpert = useApp((s) => s.selectExpert);
  const teams = useApp((s) => s.teams);
  const team = useApp((s) => s.team);
  const selectTeam = useApp((s) => s.selectTeam);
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

  // 草稿与队列都按会话存：切会话切到对应那一份，A 会话的内容不会被带进 B
  const [drafts, setDrafts] = useState<DraftMap>({});
  const [queues, setQueues] = useState<QueueMap>({});
  const draftKey = draftKeyOf(sessionId);
  const draft = readDraft(drafts, draftKey);
  const text = draft.text;
  const attachments = draft.attachments;
  const queued = queuedTurns(queues, draftKey);
  const hasPending = Boolean(text.trim()) || attachments.length > 0;
  const recommendedExpert = useMemo(
    () => (expert || team ? null : recommendExpert(text, experts)),
    [text, experts, expert, team],
  );

  const [menu, setMenu] = useState<Menu | null>(null);
  const [dragging, setDragging] = useState(false);
  const [hint, setHint] = useState("");
  const [draftNotice, setDraftNotice] = useState("");
  const [autonomous, setAutonomous] = useState(false);

  const patchDraft = useCallback((key: string, patch: Partial<ComposerDraft>) => {
    setDrafts((all) => writeDraft(all, key, patch));
  }, []);

  const setText = (value: string) => patchDraft(draftKey, { text: value });

  const updateAttachments = (updater: (prev: PendingAttachment[]) => PendingAttachment[]) => {
    setDrafts((all) => writeDraft(all, draftKey, { attachments: updater(readDraft(all, draftKey).attachments) }));
  };

  const flashHint = (value: string) => {
    setHint(value);
    setTimeout(() => setHint(""), 5000);
  };

  const resize = resizeTextarea;

  useEffect(() => {
    ref.current?.focus();
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  // 切会话后按新草稿的行数重算高度，别沿用上一个会话的框高
  useEffect(() => {
    const el = ref.current;
    if (el) resizeTextarea(el);
  }, [draftKey]);

  // 高度上限跟视口挂钩，窗口变矮时得重新收一次，否则框会顶出可视区
  useEffect(() => {
    const onResize = () => {
      const el = ref.current;
      if (el) resizeTextarea(el);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // 切会话时保留提示：上一个会话还有没发出去的内容，明确告诉用户它没丢
  // drafts 走 ref 读，免得每敲一个字就把上一条提示的定时器清掉
  const draftsRef = useRef<DraftMap>(drafts);
  useEffect(() => {
    draftsRef.current = drafts;
  }, [drafts]);
  const prevSessionRef = useRef<string | null>(sessionId);
  useEffect(() => {
    const prev = prevSessionRef.current;
    if (prev === sessionId) return;
    prevSessionRef.current = sessionId;
    if (prev) {
      const kept = readDraft(draftsRef.current, draftKeyOf(prev));
      if (kept.text.trim() || kept.attachments.length) {
        const title = sessionTitleOf(useApp.getState().allSessions, prev);
        setDraftNotice(`「${title}」草稿已保留，切回该会话可继续编辑`);
      }
    }
    const timer = setTimeout(() => setDraftNotice(""), 8000);
    return () => clearTimeout(timer);
  }, [sessionId]);

  // 命令面板插入文本的唯一入口。只注册一次（空依赖），回调里再取当前会话，
  // 所以切换会话之后这条通道依然写着新会话的草稿。
  useEffect(() => {
    return onComposerInsert((inserted) => {
      const el = ref.current;
      if (!el) return false;
      patchDraft(draftKeyOf(useApp.getState().sessionId), { text: inserted });
      setMenu(null);
      requestAnimationFrame(() => {
        const node = ref.current;
        if (!node) return;
        if (node.value !== inserted) node.value = inserted;
        node.focus();
        node.setSelectionRange(inserted.length, inserted.length);
        resize(node);
      });
      return true;
    });
  }, [patchDraft]);

  // 本轮结束（engine.status 转回空闲）后自动放出队列里的一条
  useEffect(() => {
    // 没有可用模型时先别动队列：留在队列里比发不出去又丢掉强
    if (running || !sessionId || !model) return;
    const { queues: next, turn } = takeQueuedTurn(queues, sessionId);
    if (!turn) return;
    setQueues(next);
    void send(turn.text, turn.attachments).catch((error) => {
      flashHint(`队列发送失败：${error instanceof Error ? error.message : String(error)}`);
    });
  }, [running, sessionId, model, queues, send]);

  // 补全菜单打开时占住 Esc：只关菜单，不中断任务
  const menuOpen = menu !== null;
  useEffect(() => {
    if (!menuOpen) return;
    return pushEscapeHandler(() => {
      setMenu(null);
      return true;
    });
  }, [menuOpen]);

  const addFiles = async (files: FileList | File[]) => {
    const incoming = Array.from(files);
    // 读文件是异步的：钉住落进来的那个会话，中途切会话也别把附件塞进别人的草稿
    const key = draftKey;
    const tooBig = incoming.filter((f) => f.size > MAX_FILE_BYTES);
    if (tooBig.length) flashHint(`${tooBig[0].name} 超过 6 MB，未添加`);

    const accepted = await Promise.all(
      incoming.filter((f) => f.size <= MAX_FILE_BYTES).map(readAsAttachment),
    );
    const ok = accepted.filter((a): a is PendingAttachment => a !== null);
    if (ok.length < incoming.length - tooBig.length) {
      flashHint("有文件读取失败，可能不是受支持的图片 / PDF / 文本");
    }
    if (ok.length) {
      setDrafts((all) => writeDraft(all, key, {
        attachments: [...readDraft(all, key).attachments, ...ok],
      }));
    }
  };

  /** 根据光标位置决定要不要弹补全菜单 */
  const refreshMenu = (el: HTMLTextAreaElement) => {
    // 上一轮 @ 搜索的防抖先作废，避免输入已经离开 @ 之后旧结果还把菜单弹出来
    if (timerRef.current) clearTimeout(timerRef.current);
    const raw = el.value;
    const caret = el.selectionStart ?? 0;

    if (/^\/[^\s]*$/.test(raw)) {
      const prefix = raw.slice(1).toLowerCase();
      const items = commands
        .filter((c) => c.name.toLowerCase().startsWith(prefix))
        .map((c) => ({ label: `/${c.name}`, hint: c.description ?? c.source, value: c.name }));
      setMenu(items.length ? { kind: "slash", items, index: 0 } : null);
      return;
    }

    const before = raw.slice(0, caret);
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

  const clearInput = (el: HTMLTextAreaElement) => {
    el.value = "";
    // textarea 是受控的，只清 DOM 不清 state 会被 React 立刻写回去
    setText("");
    updateAttachments(() => EMPTY_ATTACHMENTS);
    resize(el);
    setMenu(null);
  };

  const submit = () => {
    const el = ref.current;
    if (!el) return;
    // 以当前会话的草稿为准，不读 DOM：切会话那一瞬间的 DOM 残余不该被发出去
    const value = text;
    const files = attachments;
    if (!value.trim() && !files.length) return;

    const slash = /^\/(\S+)\s*([\s\S]*)$/.exec(value.trim());
    if (slash && !files.length && commands.some((c) => c.name === slash[1])) {
      if (running) {
        // 斜杠命令排队后会变成普通消息，语义就错了：原样留在输入框，什么都不丢
        flashHint("运行中不能执行斜杠命令，输入已保留");
        return;
      }
      clearInput(el);
      void runCommand(slash[1], slash[2] ?? "");
      return;
    }

    if (autonomous && !files.length) {
      if (!projectId) {
        flashHint("当前没有项目，无法创建自主任务");
        return;
      }
      clearInput(el);
      void createTask({ projectId, title: value.trim().slice(0, 24), goal: value.trim() }).catch((err) => {
        flashHint(err instanceof Error ? err.message : String(err));
      });
      return;
    }

    clearInput(el);

    // 运行中按 Enter 不再默默丢弃：攒进本会话的队列，本轮结束自动发出
    if (running) {
      setQueues((all) => enqueueTurn(all, draftKey, { text: value, attachments: files }));
      return;
    }

    void send(value, files).catch((error) => {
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
      {(queued.length > 0 || draftNotice) && (
        <div className="mx-auto mb-1 flex w-full max-w-[920px] flex-wrap items-center gap-x-3 gap-y-1 text-caption text-muted-foreground">
          {queued.length > 0 && (
            <span className="flex items-center gap-1.5">
              <ListChecks className="size-3.5 shrink-0 text-info" />
              已排队 {queued.length} 条，本轮结束后自动发出
              <button
                onClick={() => setQueues((all) => dropQueue(all, draftKey))}
                className="rounded px-1 underline decoration-dotted transition-colors hover:text-foreground"
              >
                取消队列
              </button>
            </span>
          )}
          {draftNotice && <span className="min-w-0 truncate">{draftNotice}</span>}
        </div>
      )}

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
                    "flex w-full items-baseline gap-2 px-2.5 py-1.5 text-left text-body",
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
                    <span className="min-w-0 truncate text-caption text-muted-foreground">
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
                  className="flex max-w-[220px] items-center gap-1.5 rounded-md border border-border bg-muted/50 px-1.5 py-0.5 text-caption"
                >
                  <span className="shrink-0 opacity-60">
                    {file.mime.startsWith("image/") ? (
                    <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  </span>
                  <span className="min-w-0 truncate font-mono">{file.name}</span>
                  <span className="shrink-0 text-caption text-muted-foreground">
                    {formatSize(file.size)}
                  </span>
                  <button
                    onClick={() => updateAttachments((prev) => prev.filter((_, idx) => idx !== i))}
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
            className="w-full resize-none whitespace-pre-wrap break-words bg-transparent px-4 pt-3.5 pb-1.5 text-title leading-[1.7] outline-none placeholder:text-muted-foreground [tab-size:2]"
          />

          {hint && (
            <div className="px-3.5 pb-1 text-caption text-warning">
              {hint}
            </div>
          )}

          {recommendedExpert && !running && (
            <div className="px-3.5 pb-1 text-meta text-muted-foreground">
              推荐专家：
              <button
                onClick={() => selectExpert(recommendedExpert.id)}
                className="text-brand hover:underline"
                title={recommendedExpert.description}
              >
                {recommendedExpert.name}
              </button>
            </div>
          )}

          <div className="flex items-center gap-2 px-3 pb-2.5">
            {models.length > 0 && (
              <select
                value={model ? modelKey(model) : ""}
                onChange={(e) => selectModel(e.target.value)}
                title={model ? `${model.providerName} / ${model.modelName}` : "选择模型"}
                className="max-w-[170px] truncate rounded-md border border-border bg-background px-1.5 py-0.5 text-caption outline-none"
              >
                {models.map((m) => (
                  <option key={modelKey(m)} value={modelKey(m)}>
                    {m.modelName} · {m.providerName}
                  </option>
                ))}
              </select>
            )}
            {(agents.length > 0 || experts.length > 0 || teams.length > 0) && (
              <select
                value={team ? `team:${team}` : expert ? `expert:${expert}` : `agent:${agent ?? ""}`}
                onChange={(e) => {
                  const value = e.target.value;
                  if (value.startsWith("team:")) selectTeam(value.slice("team:".length));
                  else if (value.startsWith("expert:")) selectExpert(value.slice("expert:".length));
                  else selectAgent(value.slice("agent:".length));
                }}
                title="选择专家、团队或 Agent 模式"
                className="max-w-[160px] truncate rounded-md border border-border bg-background px-1.5 py-0.5 text-caption outline-none"
              >
                {teams.some((item) => item.enabled) && (
                  <optgroup label="专家团队">
                    {teams.filter((item) => item.enabled).map((item) => (
                      <option key={item.id} value={`team:${item.id}`}>
                        {item.name}
                      </option>
                    ))}
                  </optgroup>
                )}
                {experts.some((item) => item.enabled) && (
                  <optgroup label="专家">
                    {experts.filter((item) => item.enabled).map((item) => (
                      <option key={item.id} value={`expert:${item.id}`}>
                        {item.name}
                      </option>
                    ))}
                  </optgroup>
                )}
                {agents.length > 0 && (
                  <optgroup label="Agent 模式">
                    {agents.map((a) => (
                      <option key={a.name} value={`agent:${a.name}`}>
                        {a.name}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            )}

            <button
              onClick={() => setAutonomous((value) => !value)}
              title="切换为自主任务：按目标持续执行，而不是只发送一轮消息"
              className={cn(
                "flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-caption transition-colors",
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
              className="rounded-md border border-border px-1.5 py-0.5 text-caption text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <Paperclip className="size-3.5" />
            </button>

            <div className="flex-1" />

            {running ? (
              <>
                <button
                  onClick={submit}
                  disabled={!hasPending}
                  title="本轮结束后自动发出；Esc 仍可终止当前任务"
                  className="flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-body text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ListPlus className="size-3.5" />
                  {queueCountLabel(queued.length, hasPending)}
                </button>
                <button
                  onClick={() =>
                    stopping
                      ? undefined
                      : void abort().catch((error) => flashHint(`终止失败：${error instanceof Error ? error.message : String(error)}`))
                  }
                  disabled={Boolean(stopping)}
                  title={stopping ? "已发出终止请求，正在等引擎结束当前步骤" : "终止当前任务（Esc）"}
                  className="flex items-center gap-1.5 rounded-lg border border-destructive/30 bg-destructive/5 px-2.5 py-1 text-body text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-60"
                >
                  <Square className="size-3" />
                  {stopping ? "正在停止…" : "终止"}
                </button>
              </>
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
                    className="flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-caption text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <RotateCcw className="size-3" />重试上一条
                  </button>
                )}
                <button
                  onClick={submit}
                  disabled={!hasPending}
                  className="rounded-lg bg-primary px-3 py-1 text-body text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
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
