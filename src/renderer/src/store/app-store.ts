import { create } from "zustand";
import {
  applyEvent,
  initialEngineState,
  replaceMessages,
  type EngineState,
} from "./adapter";
import type {
  AgentDefinition,
  CommandDefinition,
  EngineEvent,
  ExpertSummary,
  ExpertTeamSummary,
  ExpertUsageMap,
  Message,
  SessionDiffEntry,
  SessionInfo,
  TodoItem,
} from "@/lib/types";
import type { ProjectRecord } from "@/lib/agent";
import { useRuntime } from "./runtime-store";
import {
  clearInterruptedRuns,
  failInterruptedSubagents,
  interruptedSessionIds,
} from "./runtime-adapter";
import { useInspector } from "./inspector";
import { useApproval, type ApprovalRequest } from "./approval";
import { useChains } from "./chain-store";
import { collectInterruptedTurnIds } from "@/lib/message-fold";
import type { RuntimeEvent } from "@/lib/runtime-types";

export interface ModelChoice {
  providerID: string;
  providerName: string;
  modelID: string;
  modelName: string;
  /** 上下文窗口大小，来自 provider 的 limit.context */
  contextLimit?: number;
  /** 单次最大输出，来自 limit.output */
  outputLimit?: number;
}

export type PermissionReply = "once" | "always" | "reject";
export type ThemeMode = "light" | "dark" | "system";
export type AppMode = "agent" | "chain";

/** 待发送的附件：url 是 data URL */
export interface PendingAttachment {
  name: string;
  mime: string;
  url: string;
  size: number;
}

export interface AppState {
  projectDir: string;
  projectId: string | null;
  projects: ProjectRecord[];
  projectSwitcherOpen: boolean;
  dev: boolean;
  booted: boolean;
  bootError: string | null;

  sessionId: string | null;
  sessionList: SessionInfo[];
  /** 全部项目的会话（未按目录过滤），侧边栏树用 */
  allSessions: SessionInfo[];
  models: ModelChoice[];
  model: ModelChoice | null;
  agents: AgentDefinition[];
  agent: string | null;
  experts: ExpertSummary[];
  /** 当前选中的专家 id；null 表示使用默认 Agent（Lian） */
  expert: string | null;
  teams: ExpertTeamSummary[];
  /** 当前选中的专家团队 id */
  team: string | null;
  expertUsage: ExpertUsageMap;
  /** sessionId -> agentName，用于会话列表展示专家/团队标识 */
  sessionAgents: Record<string, string>;
  commands: CommandDefinition[];

  engine: EngineState;
  sending: boolean;
  sessionBusy: Record<string, boolean>;
  /** 已发出终止请求、等引擎真正停下的会话：值=请求时间戳 */
  stopping: Record<string, number>;
  /** 被引擎中断的回合：值为该回合最后一条助手消息 id，消息区据此把中断轮折成一块 */
  interruptedTurns: Record<string, true>;
  notice: string | null;
  /** 每个会话各自记住最后一条待重发内容，切换会话互不影响 */
  lastRequests: Record<string, { text: string; attachments?: PendingAttachment[] }>;
  theme: ThemeMode;
  mode: AppMode;

  setMode(mode: AppMode): void;
  boot(): Promise<void>;
  loadProjectData(focusSessionId?: string | null): Promise<void>;
  /**
   * 项目切换的唯一重建入口：事件与 activate 快照双路都走它，内部自行去重。
   * focusSessionId：undefined=默认（上次会话）/ string=直达该会话 / null=落在新会话
   */
  applyProjectChange(
    project: ProjectRecord | null,
    focusSessionId?: string | null,
  ): Promise<void>;
  /** 一步直达：跨项目先切项目再开会话；同项目直接切会话 */
  openSessionIn(projectId: string, sessionId?: string | null): Promise<void>;
  /** 在指定项目里开新会话（跨项目先切过去，落在空白新会话） */
  newSessionIn(projectId: string): Promise<void>;
  refreshProjects(): Promise<void>;
  refreshSessions(): Promise<void>;
  resync(): Promise<void>;
  handleEvent(event: EngineEvent): void;
  selectSession(id: string): Promise<void>;
  /** 只把某个会话的历史装进 store，不切换当前会话（右侧子代理面板用） */
  loadSessionMessages(id: string, options?: { force?: boolean }): Promise<void>;
  newSession(): void;
  renameSession(id: string, title: string): Promise<void>;
  deleteSession(id: string): Promise<void>;
  revertTo(messageID: string): Promise<void>;
  unrevert(): Promise<void>;
  summarize(): Promise<void>;
  pickAndSwitchProject(): Promise<void>;
  closeProjectSwitcher(): void;
  activateProject(id: string): Promise<void>;
  openProjectDir(dir: string): Promise<void>;
  pickProjectDir(): Promise<void>;
  toggleProjectPin(id: string): Promise<void>;
  removeProject(id: string): Promise<void>;
  editAndResend(messageID: string, text: string): Promise<void>;
  clearError(): void;
  clearLastRequest(sessionId?: string): void;
  selectModel(key: string): void;
  selectAgent(name: string): void;
  selectExpert(id: string | null): void;
  selectTeam(id: string | null): void;
  refreshExperts(): Promise<void>;
  refreshTeams(): Promise<void>;
  refreshExpertUsage(): Promise<void>;
  refreshSessionAgents(): Promise<void>;
  setTheme(mode: ThemeMode): void;
  send(text: string, attachments?: PendingAttachment[]): Promise<void>;
  runCommand(name: string, args: string): Promise<void>;
  searchFiles(query: string): Promise<string[]>;
  abort(): Promise<void>;
  replyPermission(id: string, reply: PermissionReply): Promise<void>;
}

const MODEL_KEY = "lian.model";
const LEGACY_MODEL_KEY = "myAgent.model";

function readPref(key: string, legacyKey: string): string | null {
  try {
    return localStorage.getItem(key) ?? localStorage.getItem(legacyKey);
  } catch {
    return null;
  }
}

function writePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

function removePref(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {}
}

/** 当前会话存在时，把专家/团队/默认 Agent 绑定到会话；发送时也会再兜底绑定一次。 */
function bindCurrentSession(agentName: string | null) {
  const sessionId = useApp.getState().sessionId;
  if (!sessionId || typeof window.agent.bindSessionAgent !== "function") return;
  useApp.setState((state) => {
    const sessionAgents = { ...state.sessionAgents };
    if (agentName) sessionAgents[sessionId] = agentName;
    else delete sessionAgents[sessionId];
    return { sessionAgents };
  });
  void window.agent.bindSessionAgent(sessionId, agentName).catch(() => {});
}

function resetAgentSelection() {
  removePref("lian.expert");
  removePref("lian.team");
  const state = useApp.getState();
  const fallback = state.agents.find((item) => item.name === "lian")?.name ?? state.agents[0]?.name ?? null;
  useApp.setState({ expert: null, team: null, agent: fallback });
  bindCurrentSession(null);
}

const modelKey = (m: ModelChoice) => `${m.providerID}/${m.modelID}`;

/** 流式事件合并窗口：把一个窗口内的 delta 合成一次 set，避免每个片段都重渲染整棵树 */
const STREAM_FLUSH_MS = 16;
/** 单批上限，防止一次性堆积过多事件时卡住主线程 */
const MAX_EVENT_BATCH = 400;

let pendingEngineEvents: EngineEvent[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * 每个会话最近一次收到引擎事件的时间。放在 store 外面：流式期间事件密集，
 * 每次 set 一遍会让整棵树重渲染，而它只用来算「多久没动静」。
 */
export const lastEngineEventAt: Record<string, number> = {};

function flushEngineEvents() {
  if (!pendingEngineEvents.length) return;
  const batch = pendingEngineEvents.splice(0, MAX_EVENT_BATCH);
  useApp.setState((s) => {
    let engine = s.engine;
    for (const event of batch) engine = applyEvent(engine, event);
    return { engine };
  });
  // 还有剩余说明这一窗口收到的太多，下一窗口继续
  if (pendingEngineEvents.length) scheduleEngineFlush();
}

function scheduleEngineFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushEngineEvents();
  }, STREAM_FLUSH_MS);
}

/** 切项目/退出前清空队列，别把上一个项目的事件套到新状态上 */
function dropPendingEngineEvents() {
  pendingEngineEvents = [];
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
}

const normPath = (p?: string) =>
  (p ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/**
 * StrictMode 下 boot 会被调两次，事件订阅必须只挂一次——
 * 挂两份的话同一条 message.part.delta 会被应用两遍，流式文本直接翻倍。
 */
let stopEngineEvents: (() => void) | null = null;

/** 切换去重：事件与 activate 快照两条路都会触发重建，同一目标只重建一次 */
let switchTargetId: string | null = null;
/** 序号防串台：快速连切时，旧一轮的收尾不允许覆盖新一轮的状态 */
let switchSeq = 0;
/** 在途重建，去重路径 await 它，保证调用方拿到的是一致状态 */
let switchInflight: Promise<void> = Promise.resolve();
/** 跨项目直达的目标会话：undefined=未指定 / string=指定会话 / null=落在新会话 */
let pendingFocus: string | null | undefined = undefined;

export const useApp = create<AppState>()((set, get) => ({
  projectDir: "",
  projectId: null,
  projects: [],
  projectSwitcherOpen: false,
  dev: false,
  booted: false,
  bootError: null,

  sessionId: null,
  sessionList: [],
  allSessions: [],
  models: [],
  model: null,
  agents: [],
  agent: null,
  experts: [],
  expert: null,
  teams: [],
  team: null,
  expertUsage: {},
  sessionAgents: {},
  commands: [],

  engine: initialEngineState,
  sending: false,
  sessionBusy: {},
  stopping: {},
  interruptedTurns: {},
  notice: null,
  lastRequests: {},
  theme: (readPref("lian.theme", "myAgent.theme") as ThemeMode) || "system",
  mode: (readPref("lian.mode", "myAgent.mode") as AppMode) || "agent",

  setMode(mode) {
    writePref("lian.mode", mode);
    set({ mode });
  },

  async boot() {
    try {
      const meta = await window.agent.meta();
      set({ projectDir: meta.projectDir, projectId: meta.projectId ?? null, dev: meta.dev });

      // 先订阅再等引擎：项目切换和连接状态事件要在引擎起来之前就挂好
      if (!stopEngineEvents) {
        stopEngineEvents = window.agent.onEvent((payload) =>
          get().handleEvent(payload as EngineEvent),
        );
      }

      const ready = await window.agent.ready();
      if (!ready.ok) {
        // 保持未 booted：由 StartupPanel 展示失败阶段并提供「重试启动」，成功后重新走 boot()
        set({ bootError: `引擎启动失败：${ready.error ?? "未知原因"}` });
        return;
      }
      set({ bootError: null });

      await get().refreshProjects();
      void useRuntime.getState().hydrate().catch((err) => {
        set({ notice: `任务加载失败：${err instanceof Error ? err.message : String(err)}` });
      });
      const active = get().projects.find((p) => p.id === get().projectId) ?? null;
      await get().applyProjectChange(active, active?.lastSessionId);
      set({ booted: true });
    } catch (err) {
      // 任何一步失败都不能让界面卡死在空白启动面板：暴露错误，StartupPanel 可重试
      set({ bootError: `启动初始化失败：${err instanceof Error ? err.message : String(err)}` });
    }
  },

  /** 项目切换的唯一重建入口。事件与 activate 快照两条路都往这里走，靠 switchTargetId 去重 */
  async applyProjectChange(project, focusSessionId) {
    const targetId = project?.id ?? null;
    if (switchTargetId === targetId) {
      // 同目标去重：焦点意图并给在途那一轮，并等它完成再返回
      if (focusSessionId !== undefined) pendingFocus = focusSessionId;
      await switchInflight;
      // 在途那轮可能没吃到后到的焦点意图，这里补一刀
      const focus = pendingFocus;
      pendingFocus = undefined;
      if (focus === null) set({ sessionId: null });
      else if (focus && focus !== get().sessionId) await get().selectSession(focus);
      return;
    }
    switchTargetId = targetId;
    const seq = ++switchSeq;
    dropPendingEngineEvents();

    set({
      projectId: targetId,
      projectDir: project?.path ?? "",
      sessionId: null,
      sessionList: [],
      engine: initialEngineState,
      interruptedTurns: {},
      booted: false,
      bootError: null,
      notice: null,
      projectSwitcherOpen: false,
    });

    switchInflight = (async () => {
      try {
        if (!project) return;
        const focus =
          focusSessionId === undefined ? project.lastSessionId : focusSessionId;
        await get().loadProjectData(focus);
      } catch (err) {
        if (seq !== switchSeq) return;
        set({
          bootError: `项目加载失败：${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        // 旧一轮的收尾不许动新一轮的状态
        if (seq === switchSeq) set({ booted: true });
      }
    })();
    await switchInflight;
  },

  /** 树形侧边栏点会话：同项目直接切会话，跨项目先切项目再落到目标会话 */
  async openSessionIn(projectId, sessionId) {
    const project = get().projects.find((p) => p.id === projectId) ?? null;
    if (!project) return;

    if (projectId === get().projectId) {
      if (sessionId && sessionId !== get().sessionId) await get().selectSession(sessionId);
      return;
    }

    set({ notice: "正在切换项目…", projectSwitcherOpen: false });
    try {
      // 先让主进程切 sidecar；project.changed 事件会被 applyProjectChange 去重
      await window.agent.activateProject(projectId);
    } catch (err) {
      set({
        notice: `切换失败：${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    await get().applyProjectChange(project, sessionId ?? undefined);
  },

  /** 在指定项目开新会话：跨项目先切过去，落在空白新会话而不是上次会话 */
  async newSessionIn(projectId) {
    const project = get().projects.find((p) => p.id === projectId) ?? null;
    if (!project) return;

    if (projectId === get().projectId) {
      get().newSession();
      return;
    }

    set({ notice: "正在切换项目…", projectSwitcherOpen: false });
    try {
      await window.agent.activateProject(projectId);
    } catch (err) {
      set({
        notice: `切换失败：${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    await get().applyProjectChange(project, null);
  },

  /** 活跃项目的引擎数据：模型、Agent、命令、会话、上次停留的会话 */
  async loadProjectData(lastSessionId) {
    const providersRes = await window.agent.get<any>("/config/providers");
    if (providersRes.ok) {
      const connected = new Set<string>(providersRes.data?.connected ?? []);
      const defaults = providersRes.data?.default ?? {};
      const list: ModelChoice[] = [];
      for (const provider of providersRes.data?.providers ?? []) {
        if (connected.size && !connected.has(provider.id)) continue;
        for (const [modelID, model] of Object.entries<any>(provider.models ?? {})) {
          list.push({
            providerID: provider.id,
            providerName: provider.name ?? provider.id,
            modelID,
            modelName: model?.name ?? modelID,
            contextLimit: model?.limit?.context,
            outputLimit: model?.limit?.output,
          });
        }
      }
      const saved = readPref(MODEL_KEY, LEGACY_MODEL_KEY);
      const fallbackKey = defaults["opencode-go"]
        ? `opencode-go/${defaults["opencode-go"]}`
        : null;
      const picked =
        list.find((m) => modelKey(m) === saved) ??
        (fallbackKey ? list.find((m) => modelKey(m) === fallbackKey) : undefined) ??
        list.find((m) => m.providerID === "opencode-go") ??
        list[0] ??
        null;
      set({ models: list, model: picked, bootError: null });
    } else {
      set({ bootError: "模型列表加载失败，引擎可能没起来" });
    }

    const INTERNAL_AGENTS = new Set(["compaction", "summary", "title"]);
    const agentRes = await window.agent.get<AgentDefinition[]>("/agent");
    let preferredAgent: string | null = null;
    if (agentRes.ok) {
      // 专家也注册成 primary agent（expert-<id>）；从普通 Agent 下拉里剔除，改由专家选择器入口进入。
      const usable = (agentRes.data ?? []).filter(
        (a) => a.mode !== "subagent" && !INTERNAL_AGENTS.has(a.name) && !a.name.startsWith("expert-"),
      );
      const preferred = ["lian", "build"]
        .map((name) => usable.find((a) => a.name === name))
        .find(Boolean);
      preferredAgent = preferred?.name ?? usable[0]?.name ?? null;
      set({ agents: usable });
    }
    // 专家/团队列表与当前选择；旧 preload 没有这些方法时保持默认 Agent，不影响启动。
    if (typeof window.agent.listExperts === "function") {
      try {
        const [experts, teams, expertUsage, sessionAgents] = await Promise.all([
          window.agent.listExperts(),
          typeof window.agent.listExpertTeams === "function" ? window.agent.listExpertTeams() : Promise.resolve([]),
          typeof window.agent.getExpertUsage === "function" ? window.agent.getExpertUsage() : Promise.resolve({}),
          typeof window.agent.listSessionAgents === "function" ? window.agent.listSessionAgents() : Promise.resolve({}),
        ]);
        const savedExpert = readPref("lian.expert", "");
        const savedTeam = readPref("lian.team", "");
        const pickedExpert = savedExpert ? experts.find((item) => item.id === savedExpert && item.enabled) : undefined;
        const pickedTeam = !pickedExpert && savedTeam ? teams.find((item) => item.id === savedTeam && item.enabled) : undefined;
        if (savedExpert && !pickedExpert) removePref("lian.expert");
        if (savedTeam && !pickedTeam) removePref("lian.team");
        set({
          experts,
          teams,
          expertUsage,
          sessionAgents,
          expert: pickedExpert?.id ?? null,
          team: pickedTeam?.id ?? null,
          agent: pickedExpert
            ? `expert-${pickedExpert.id}`
            : pickedTeam
              ? `expert-team-${pickedTeam.id}`
              : preferredAgent,
        });
      } catch {
        set({ agent: preferredAgent });
      }
    } else {
      set({ agent: preferredAgent });
    }

    const commandRes = await window.agent.get<CommandDefinition[]>("/command");
    if (commandRes.ok) set({ commands: commandRes.data ?? [] });

    await get().refreshSessions();
    // 焦点意图：后到的 pendingFocus 优先；null=留在新会话，undefined=默认上次会话
    const focus = pendingFocus !== undefined ? pendingFocus : lastSessionId;
    pendingFocus = undefined;
    if (focus === null) {
      set({ sessionId: null });
      return;
    }
    const target =
      (focus ? get().sessionList.find((s) => s.id === focus) : undefined) ??
      get().sessionList[0];
    if (target) await get().selectSession(target.id);
    else set({ sessionId: null });
  },

  async refreshProjects() {
    const res = await window.agent.listProjects();
    if (res && Array.isArray(res.projects)) {
      set((s) => ({
        projects: res.projects,
        projectId: res.activeProjectId ?? s.projectId,
        engine: { ...s.engine, connected: Boolean(res.connected) },
      }));
    }
  },
  handleEvent(event) {
    if (event.type === "tool.approval-request") {
      const request = event.properties as unknown as ApprovalRequest;
      // 主进程的审批事件不带会话：按收到时正在跑的会话归属，切走之后这条审批就只属于那个会话
      const eventSessionId = typeof request.sessionId === "string" ? request.sessionId.trim() : "";
      const sessionId = eventSessionId || get().sessionId || undefined;
      useApproval.getState().push({ ...request, sessionId });
      return;
    }
    if (event.type === "browser.open") {
      const url = event.properties?.url;
      // 纵深防御：主进程已 normalize，这里再挡一次非 http 协议
      if (typeof url === "string" && /^https?:\/\//i.test(url)) {
        useInspector.getState().openBrowser(url);
      }
      return;
    }
    if (event.type === "browser.close") {
      useInspector.getState().closeBrowser();
      return;
    }
    if (event.type === "tool.approval-expired") {
      const id = event.properties?.id;
      if (typeof id === "string") useApproval.getState().expire(id);
      return;
    }
    if (event.type?.startsWith("chain.")) {
      const projectId = event.properties?.projectId;
      if (typeof projectId === "string" && projectId !== get().projectId) return;
      useChains.getState().handleEvent(event);
      return;
    }
    if (event.type === "runtime.event") {
      const payload = event.properties?.event as RuntimeEvent | undefined;
      if (payload?.type?.startsWith("chain.")) {
        const properties = (payload.properties ?? payload) as unknown as Record<string, unknown>;
        const projectId = event.properties?.projectId ?? properties.projectId;
        if (typeof projectId === "string" && projectId !== get().projectId) return;
        useChains.getState().handleEvent({ type: payload.type, properties });
        return;
      }
      if (payload) useRuntime.getState().handleEvent(payload);
      return;
    }
    if (["task.updated", "task.removed", "subagent.created", "subagent.updated", "subagent.succeeded", "subagent.failed", "subagent.cancelled", "subagent.retried", "memory.updated", "memory.removed", "metrics.updated"].includes(event.type)) {
      useRuntime.getState().handleEvent(event as RuntimeEvent);
      return;
    }
    // 主进程按项目给事件流打了标，只处理当前活跃项目的引擎事件
    if (event.type === "engine.connection") {
      const projectId = event.properties?.projectId as string | undefined;
      if (projectId && projectId !== get().projectId) return;
      const connected = Boolean(event.properties?.connected);
      const wasConnected = get().engine.connected;
      set((s) => ({ engine: { ...s.engine, connected } }));
      if (!wasConnected && connected) {
        // 重连后会重拉快照，积压的流式片段必须作废，
        // 否则它们会在快照之后追加一遍，表现为文本重复
        dropPendingEngineEvents();
        void get().resync();
      }
      return;
    }

    if (event.type === "engine.degraded") {
      const projectId = event.properties?.projectId as string | undefined;
      if (projectId && projectId !== get().projectId) return;
      // 事件流丢过数据，状态可能停在运行中：作废积压并重拉一次
      dropPendingEngineEvents();
      set((s) => ({ engine: { ...s.engine, status: {} } }));
      void get().resync();
      return;
    }

    if (event.type === "engine.interrupted" || event.type === "engine.restarted") {
      const projectId = event.properties?.projectId as string | undefined;
      if (projectId && projectId !== get().projectId) return;
      // 引擎进程没了 / 换了一个：上一轮确实已经不存在了，运行态必须整体作废。
      // 不这么做就永远等不到 session.idle，界面会一直显示「思考中」。
      // interrupted 是停掉旧进程就发的（救命信号），restarted 是新进程就绪后补的一刀。
      const sessionIds = interruptedSessionIds(event.properties);
      const reason = typeof event.properties?.reason === "string" ? event.properties.reason : "";
      set((s) => {
        const runs = clearInterruptedRuns(
          {
            sessionId: s.sessionId,
            status: s.engine.status,
            sessionBusy: s.sessionBusy,
            stopping: s.stopping,
            sending: s.sending,
          },
          sessionIds,
        );
        return {
          engine: { ...s.engine, status: runs.status },
          sessionBusy: runs.sessionBusy,
          stopping: runs.stopping,
          sending: runs.sending,
          // 中断时没有任何收尾标记，记下每一轮的末条助手消息，折叠才能认出「这轮被中断」
          interruptedTurns: {
            ...s.interruptedTurns,
            ...collectInterruptedTurnIds(s.engine.messages, sessionIds),
          },
          notice:
            event.type === "engine.interrupted"
              ? `引擎已中断（${reason || "进程停止"}），上一轮被中断，可以重新发送`
              : "引擎进程已重启，上一轮被中断，可以重新发送",
        };
      });
      // 把该会话下仍在飞的子代理就地置失败并写回投影：重启后不再显示运行中
      useRuntime.setState((state) =>
        failInterruptedSubagents(state, { sessionIds, reason, at: Date.now() }),
      );
      if (event.type === "engine.restarted") void get().resync();
      return;
    }

    if (event.type === "engine.event") {
      const projectId = event.properties?.projectId as string | undefined;
      if (projectId && projectId !== get().projectId) return;
      const payload = event.properties?.event as EngineEvent | undefined;
      if (!payload) return;
      const eventSessionId = payload.properties?.sessionID as string | undefined;
      if (eventSessionId) lastEngineEventAt[eventSessionId] = Date.now();
      // 引擎已经报错：这一轮就不会再继续了，运行态立刻收掉，别让它挂在「思考中」
      if (payload.type === "session.error" || payload.type === "message.error") {
        const sid = payload.properties?.sessionID as string | undefined;
        if (sid) {
          set((s) => {
            const stopping = { ...s.stopping };
            delete stopping[sid];
            return {
              engine: { ...s.engine, status: { ...s.engine.status, [sid]: "idle" } },
              stopping,
            };
          });
        }
      }
      // 引擎确认这一轮结束了：终止态就地收掉，别让「正在停止」一直挂着
      if (payload.type === "session.idle" || payload.type === "session.status") {
        const sid = payload.properties?.sessionID as string | undefined;
        const statusType = (payload.properties?.status as { type?: string } | undefined)?.type;
        const idle = payload.type === "session.idle" || statusType !== "busy";
        if (idle && sid && get().stopping[sid]) {
          set((s) => {
            const stopping = { ...s.stopping };
            delete stopping[sid];
            return { stopping };
          });
        }
      }
      // 流式片段先入队，由合并窗口一次写入，减少渲染次数
      pendingEngineEvents.push(payload);
      scheduleEngineFlush();
      return;
    }

    if (event.type === "project.changed") {
      // 主进程主动切项目（删项目兜底、别处触发的切换）也统一走重建入口
      const project = event.properties?.project as ProjectRecord | null;
      void get().applyProjectChange(project ?? null);
      return;
    }

    if (event.type === "project.updated") {
      const project = event.properties?.project as ProjectRecord | undefined;
      if (!project) return;
      set((s) => ({
        projects: s.projects.map((p) => (p.id === project.id ? project : p)),
      }));
    }
  },

  /** 重连或切项目后，把会话列表与当前会话的消息/待办/改动全部重拉 */
  async resync() {
    await get().refreshSessions();
    const id = get().sessionId;
    if (id) await get().selectSession(id);
  },

  clearError() {
    const id = get().sessionId;
    if (!id) return;
    set((s) => {
      const errors = { ...s.engine.errors };
      delete errors[id];
      return { engine: { ...s.engine, errors } };
    });
  },

  clearLastRequest(sessionId) {
    const id = sessionId ?? get().sessionId;
    if (!id) return;
    set((s) => {
      if (!s.lastRequests[id]) return s;
      const next = { ...s.lastRequests };
      delete next[id];
      return { lastRequests: next };
    });
  },

  async renameSession(id, title) {
    const next = title.trim();
    if (!next) return;
    const res = await window.agent.request("PATCH", `/session/${id}`, { title: next });
    if (!res.ok) {
      set({ notice: `重命名失败（${res.status}）` });
      return;
    }
    await get().refreshSessions();
  },

  async deleteSession(id) {
    const res = await window.agent.del(`/session/${id}`);
    if (!res.ok) {
      set({ notice: `删除失败（${res.status}）` });
      return;
    }
    if (get().sessionId === id) set({ sessionId: null });
    await get().refreshSessions();
  },

  /** 回滚到某条消息之前的状态（撤销 agent 的改动） */
  async revertTo(messageID) {
    const id = get().sessionId;
    if (!id) return;
    set({ sending: true, notice: null });
    try {
      const res = await window.agent.post(`/session/${id}/revert`, { messageID });
      if (!res.ok) {
        set({ notice: `撤销失败（${res.status}）` });
        return;
      }
      await get().selectSession(id);
    } finally {
      set({ sending: false });
    }
  },

  async unrevert() {
    const id = get().sessionId;
    if (!id) return;
    set({ sending: true, notice: null });
    try {
      const res = await window.agent.post(`/session/${id}/unrevert`, {});
      if (!res.ok) {
        set({ notice: `恢复失败（${res.status}）` });
        return;
      }
      await get().selectSession(id);
    } finally {
      set({ sending: false });
    }
  },

  /** 压缩上下文（长会话撞上限之前主动做一次） */
  async summarize() {
    const id = get().sessionId;
    const model = get().model;
    if (!id || !model) return;
    set({ sending: true, notice: null });
    try {
      const res = await window.agent.post(`/session/${id}/summarize`, {
        providerID: model.providerID,
        modelID: model.modelID,
      });
      if (!res.ok) {
        set({ notice: `压缩失败（${res.status}）` });
        return;
      }
      await get().selectSession(id);
    } finally {
      set({ sending: false });
    }
  },

  /** 侧栏和顶栏都调用它：打开应用内项目搜索器，不再弹原生目录框 */
  async pickAndSwitchProject() {
    set({ projectSwitcherOpen: true });
  },

  closeProjectSwitcher() {
    set({ projectSwitcherOpen: false });
  },

  async activateProject(id) {
    if (id === get().projectId) {
      set({ projectSwitcherOpen: false });
      return;
    }
    set({ projectSwitcherOpen: false });
    await get().openSessionIn(id, null);
  },

  async openProjectDir(dir) {
    set({ notice: "正在打开项目…", projectSwitcherOpen: false });
    try {
      // 主进程失败走抛错（invoke reject），成功返回快照
      const res = await window.agent.openProject(dir);
      // 主进程已切好 sidecar 并发过事件，这里用快照收尾；重复到达会被去重
      await get().applyProjectChange(res.project ?? null);
    } catch (err) {
      set({
        notice: `打开失败：${err instanceof Error ? err.message : String(err)}`,
        booted: true,
      });
    }
  },

  async pickProjectDir() {
    const picked = await window.agent.pickProjectDir();
    if (picked.ok && picked.dir) await get().openProjectDir(picked.dir);
  },

  async toggleProjectPin(id) {
    const project = get().projects.find((p) => p.id === id);
    if (!project) return;
    await window.agent.updateProject(id, { pinned: !project.pinned });
    await get().refreshProjects();
  },

  async removeProject(id) {
    await window.agent.removeProject(id);
    await get().refreshProjects();
  },

  /** 改上一条用户消息再重发：先回滚到它之前，再用新内容重发 */
  async editAndResend(messageID, text) {
    const id = get().sessionId;
    const trimmed = text.trim();
    if (!id || !trimmed || get().sending) return;

    set({ sending: true, notice: null });
    try {
      const res = await window.agent.post(`/session/${id}/revert`, { messageID });
      if (!res.ok) {
        set({ notice: `回滚失败（${res.status}）` });
        return;
      }
      // 重选会话要放在 sending=true 的保护里，否则中间的空档能被再次点发送
      await get().selectSession(id);
    } finally {
      set({ sending: false });
    }
    // 与上面的 set({ sending: false }) 之间没有 await，send 的同步段立刻把
    // sending 翻回 true，不存在重入窗口
    await get().send(trimmed);
  },

  async selectSession(id) {
    // 只在真的换会话时清提示：重连/重拉是同一个会话，把错误信息清掉会让用户错过原因
    set((s) => ({
      sessionId: id,
      sending: Boolean(s.sessionBusy[id]),
      notice: s.sessionId === id ? s.notice : null,
    }));
    // 每个会话有自己的专家/团队绑定；没有绑定的历史会话回到默认 Agent。
    if (typeof window.agent.getSessionAgent === "function") {
      try {
        const bound = await window.agent.getSessionAgent(id);
        const teamId = bound?.startsWith("expert-team-") ? bound.slice("expert-team-".length) : null;
        const expertId = bound && !teamId && bound.startsWith("expert-") ? bound.slice("expert-".length) : null;
        const boundTeam = teamId ? get().teams.find((item) => item.id === teamId && item.enabled) : undefined;
        const boundExpert = expertId ? get().experts.find((item) => item.id === expertId && item.enabled) : undefined;
        const sessionAgents = { ...get().sessionAgents };
        if (boundTeam || boundExpert) sessionAgents[id] = bound as string;
        else delete sessionAgents[id];
        if (boundTeam) {
          set({ agent: bound, team: boundTeam.id, expert: null, sessionAgents });
        } else if (boundExpert) {
          set({ agent: bound, expert: boundExpert.id, team: null, sessionAgents });
        } else {
          const fallback = get().agents.find((item) => item.name === "lian")?.name ?? get().agents[0]?.name ?? null;
          set({ agent: fallback, expert: null, team: null, sessionAgents });
        }
      } catch {
        // 绑定读取失败不影响会话历史加载，保持当前选择。
      }
    }
    const projectId = get().projectId;
    if (projectId) void window.agent.markProjectSession(projectId, id);

    // 待办和改动文件都只有事件推送，切到历史会话时不会重放，必须主动拉一次
    const [messagesRes, todoRes, diffRes] = await Promise.all([
      window.agent.get<Message[]>(`/session/${id}/message`),
      window.agent.get<TodoItem[]>(`/session/${id}/todo`),
      window.agent.get<SessionDiffEntry[]>(`/session/${id}/diff`),
    ]);

    if (!messagesRes.ok) {
      // 只报错不修状态会留下永久的「思考中」：这里至少把能从错误里拿到的原因说清楚，
      // 并把「本轮是否真的跑完」交给下面的快照推断；拿不到快照就不动 busy（宁可保留终止按钮）
      const detail =
        typeof messagesRes.data === "string" && messagesRes.data
          ? messagesRes.data
          : (messagesRes.data as any)?.message;
      set({
        notice: `历史加载失败（${messagesRes.status}）${detail ? `：${detail}` : ""}`,
      });
      return;
    }

    const snapshot = messagesRes.data ?? [];
    // 快照能证明上一轮是否已经收尾：丢了 session.idle 时靠这里纠正，别让状态永远停在 busy
    const last = snapshot[snapshot.length - 1];
    const settled = Boolean(
      last && last.info.role === "assistant" && (last.info.time?.completed || last.info.error),
    );

    // 快照会覆盖整段消息，先把队列里还没落地的片段作废，避免重复追加
    dropPendingEngineEvents();
    set((s) => {
      const stopping = { ...s.stopping };
      if (settled) delete stopping[id];
      return {
        engine: {
          ...replaceMessages(s.engine, id, snapshot),
          status: settled ? { ...s.engine.status, [id]: "idle" } : s.engine.status,
          todos: {
            ...s.engine.todos,
            [id]: todoRes.ok && Array.isArray(todoRes.data) ? todoRes.data : [],
          },
          diffs: {
            ...s.engine.diffs,
            [id]: diffRes.ok && Array.isArray(diffRes.data) ? diffRes.data : [],
          },
        },
        ...(settled ? { stopping } : {}),
      };
    });
  },

  newSession() {
    set({ sessionId: null, sending: false, notice: null });
    const projectId = get().projectId;
    if (projectId) void window.agent.markProjectSession(projectId, null);
  },

  async loadSessionMessages(id, options) {
    if (!id) return;
    // 有缓存就不重复拉；force 留给「刷新」按钮
    if (!options?.force && get().engine.messages[id]?.length) return;
    const res = await window.agent.get<Message[]>(`/session/${id}/message`);
    if (!res.ok || !Array.isArray(res.data)) return;
    const snapshot = res.data;
    dropPendingEngineEvents();
    set((s) => ({ engine: replaceMessages(s.engine, id, snapshot) }));
  },

  selectModel(key) {
    const next = get().models.find((m) => modelKey(m) === key);
    if (!next) return;
    writePref(MODEL_KEY, key);
    set({ model: next });
  },

  selectAgent(name) {
    removePref("lian.expert");
    removePref("lian.team");
    set({ agent: name, expert: null, team: null });
    bindCurrentSession(name === "lian" ? null : name);
  },

  selectExpert(id) {
    if (!id) {
      const { agents } = get();
      const fallback = agents.find((item) => item.name === "lian")?.name ?? agents[0]?.name ?? null;
      removePref("lian.expert");
      set({ expert: null, team: null, agent: fallback });
      bindCurrentSession(null);
      return;
    }
    const target = get().experts.find((item) => item.id === id && item.enabled);
    if (!target) return;
    writePref("lian.expert", id);
    removePref("lian.team");
    const sessionId = get().sessionId;
    const hasHistory = Boolean(sessionId && (get().engine.messages[sessionId]?.length ?? 0) > 0);
    set({
      expert: id,
      team: null,
      agent: `expert-${id}`,
      ...(hasHistory ? { notice: "已切换专家；已有上下文可能带有上一角色的语气，建议新开会话。" } : {}),
    });
    bindCurrentSession(`expert-${id}`);
  },

  selectTeam(id) {
    if (!id) {
      resetAgentSelection();
      return;
    }
    const target = get().teams.find((item) => item.id === id && item.enabled);
    if (!target) return;
    writePref("lian.team", id);
    removePref("lian.expert");
    const sessionId = get().sessionId;
    const hasHistory = Boolean(sessionId && (get().engine.messages[sessionId]?.length ?? 0) > 0);
    set({
      team: id,
      expert: null,
      agent: `expert-team-${id}`,
      ...(hasHistory ? { notice: "已切换到专家团队；已有上下文可能带有上一角色的语气，建议新开会话。" } : {}),
    });
    bindCurrentSession(`expert-team-${id}`);
  },

  async refreshExperts() {
    if (typeof window.agent.listExperts !== "function") return;
    const [experts, teams, expertUsage] = await Promise.all([
      window.agent.listExperts(),
      typeof window.agent.listExpertTeams === "function" ? window.agent.listExpertTeams() : Promise.resolve(get().teams),
      typeof window.agent.getExpertUsage === "function" ? window.agent.getExpertUsage() : Promise.resolve(get().expertUsage),
    ]);
    const currentExpert = get().expert;
    const currentTeam = get().team;
    const stillExpert = currentExpert ? experts.find((item) => item.id === currentExpert && item.enabled) : undefined;
    const stillTeam = currentTeam ? teams.find((item) => item.id === currentTeam && item.enabled) : undefined;
    set({ experts, teams, expertUsage });
    if (currentExpert && !stillExpert) {
      if (stillTeam) get().selectTeam(stillTeam.id);
      else resetAgentSelection();
    } else if (currentTeam && !stillTeam) {
      resetAgentSelection();
    }
  },

  async refreshTeams() {
    if (typeof window.agent.listExpertTeams !== "function") return;
    const teams = await window.agent.listExpertTeams();
    const current = get().team;
    const stillValid = current ? teams.find((item) => item.id === current && item.enabled) : undefined;
    set({ teams });
    if (current && !stillValid) resetAgentSelection();
  },

  async refreshExpertUsage() {
    if (typeof window.agent.getExpertUsage !== "function") return;
    set({ expertUsage: await window.agent.getExpertUsage() });
  },

  async refreshSessionAgents() {
    if (typeof window.agent.listSessionAgents !== "function") return;
    set({ sessionAgents: await window.agent.listSessionAgents() });
  },

  setTheme(mode) {
    writePref("lian.theme", mode);
    set({ theme: mode });
    const dark =
      mode === "dark" ||
      (mode === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    // 窗口底色和标题栏按钮颜色归主进程管，主题一变就得同步过去
    window.agent.setTheme(dark).catch(() => {});
  },

  async searchFiles(query) {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const res = await window.agent.get<string[]>(
      `/find/file?query=${encodeURIComponent(trimmed)}`,
    );
    return res.ok && Array.isArray(res.data) ? res.data : [];
  },

  /** 斜杠命令走独立端点，不产生用户消息气泡 */
  async runCommand(name, args) {
    if (get().sending) return;
    let sessionId = get().sessionId;

    set({ sending: true, notice: null });
    try {
      if (!sessionId) {
        const created = await window.agent.post<SessionInfo>("/session", {
          title: `/${name}`,
        });
        if (!created.ok || !created.data?.id) {
          set({ notice: `创建会话失败（${created.status}）` });
          return;
        }
        sessionId = created.data.id;
        set({ sessionId });
        await get().refreshSessions();
      }

      const res = await window.agent.post(`/session/${sessionId}/command`, {
        command: name,
        arguments: args ?? "",
      });
      if (!res.ok) {
        set({ notice: `命令 ${name} 执行失败（${res.status}）` });
      }
      await get().refreshSessions();
    } finally {
      set({ sending: false });
    }
  },

  async send(text: string, attachments?: PendingAttachment[]) {
    const trimmed = text.trim();
    const files = attachments ?? [];
    if (!trimmed && !files.length) return;
    const model = get().model;
    if (!model) {
      set({ notice: "没有可用模型，检查 opencode 的 provider 配置" });
      return;
    }
    if (get().sending || (get().sessionId && get().sessionBusy[get().sessionId!])) return;

    const parts: unknown[] = [];
    if (trimmed) parts.push({ type: "text", text: trimmed });
    for (const f of files) {
      parts.push({ type: "file", mime: f.mime, filename: f.name, url: f.url });
    }

    let sessionId = get().sessionId;
    if (!sessionId) {
      if (get().sending) return;
      set({ sending: true, notice: null });
      try {
        const created = await window.agent.post<SessionInfo>("/session", {
          title: (trimmed || files[0]?.name || "附件").slice(0, 24),
        });
        if (!created.ok || !created.data?.id) {
          set({ notice: `创建会话失败（${created.status}）` });
          return;
        }
        sessionId = created.data.id;
        const agentName = get().agent;
        set({
          sessionId,
          ...(agentName ? { sessionAgents: { ...get().sessionAgents, [sessionId]: agentName } } : {}),
        });
        if (agentName && typeof window.agent.bindSessionAgent === "function") {
          void window.agent.bindSessionAgent(sessionId, agentName).catch(() => {});
        }
        await get().refreshSessions();
      } finally {
        set((s) => ({ sending: s.sessionId ? Boolean(s.sessionBusy[s.sessionId]) : false }));
      }
    }
    if (!sessionId || get().sessionBusy[sessionId]) return;
    const selectedAgent = get().agent;
    if (selectedAgent && typeof window.agent.bindSessionAgent === "function") {
      set({ sessionAgents: { ...get().sessionAgents, [sessionId]: selectedAgent } });
      void window.agent.bindSessionAgent(sessionId, selectedAgent).catch(() => {});
    }

    set((s) => {
      const stopping = { ...s.stopping };
      delete stopping[sessionId!];
      return {
        sessionBusy: { ...s.sessionBusy, [sessionId!]: true },
        sending: s.sessionId === sessionId ? true : s.sending,
        notice: null,
        stopping,
        lastRequests: { ...s.lastRequests, [sessionId!]: { text: trimmed, attachments: files } },
      };
    });
    try {
      const res = await window.agent.post<Message>(
        `/session/${sessionId}/message`,
        {
          model: { providerID: model.providerID, modelID: model.modelID },
          agent: get().agent ?? undefined,
          parts,
        },
      );
      if (!res.ok || (res.data as any)?.info?.error) {
        const err = (res.data as any)?.info?.error;
        const message =
          typeof res.data === "string"
            ? res.data
            : (err?.data?.message ?? err?.name ?? `请求失败（${res.status}）`);
        // 超时只说明引擎没在时限内回执，消息通常已经受理、内容仍会经事件流到达。
        // 这种情况弹顶部横幅只会误导，交给日志记录即可。
        const transientTimeout = res.status === 408 || res.status === 504;
        if (!transientTimeout) set({ notice: message });
      }
      await get().refreshSessions();
      // 兜底：首条消息若迟迟没有落到界面上（事件丢失、引擎冷启动等），
      // 自己补拉一次，省得用户靠切会话才能看到记录
      const finalSessionId = sessionId;
      setTimeout(() => {
        if (get().sessionId !== finalSessionId) return;
        const list = get().engine.messages[finalSessionId];
        if (!list || list.length === 0) void get().selectSession(finalSessionId);
      }, 6000);
    } catch (error) {
      set({ notice: `发送失败：${error instanceof Error ? error.message : String(error)}` });
      throw error;
    } finally {
      set((s) => {
        const sessionBusy = { ...s.sessionBusy };
        delete sessionBusy[sessionId];
        return {
          sessionBusy,
          sending: s.sessionId ? Boolean(sessionBusy[s.sessionId]) : false,
        };
      });
    }
  },

  async abort() {
    const sessionId = get().sessionId;
    if (!sessionId) return;
    // 先就地进入「正在停止」：用户点下去必须马上有反馈，不能等引擎回话
    set((s) => ({
      sessionBusy: { ...s.sessionBusy, [sessionId]: true },
      sending: true,
      stopping: { ...s.stopping, [sessionId]: Date.now() },
      notice: null,
    }));

    const clearStopping = () =>
      set((s) => {
        if (!s.stopping[sessionId]) return s;
        const stopping = { ...s.stopping };
        delete stopping[sessionId];
        return { stopping };
      });

    try {
      const res = await window.agent.post(`/session/${sessionId}/abort`, {});
      if (!res.ok) {
        clearStopping();
        set({ notice: `终止失败（${res.status}）：${typeof res.data === "string" ? res.data : "引擎未接受终止请求"}` });
        return;
      }
      // 引擎已受理。剩下的是等它把当前步骤收尾（可能在跑命令，快不了），
      // 这段过程由消息区状态行展示；这里只兜住「idle 事件丢了」的情况。
      const requestedAt = Date.now();
      const timer = setInterval(() => {
        const stillBusy = get().engine.status[sessionId] === "busy";
        if (!stillBusy) {
          clearInterval(timer);
          clearStopping();
          return;
        }
        if (Date.now() - requestedAt < 12000) return;
        clearInterval(timer);
        clearStopping();
        set({ notice: "引擎仍在收尾（可能正在执行工具），稍后可再点一次终止" });
      }, 1000);
    } catch (error) {
      clearStopping();
      set({ notice: `终止失败：${error instanceof Error ? error.message : String(error)}` });
      throw error;
    } finally {
      set((s) => {
        const sessionBusy = { ...s.sessionBusy };
        delete sessionBusy[sessionId];
        return {
          sessionBusy,
          sending: s.sessionId === sessionId ? Boolean(sessionBusy[sessionId]) : s.sending,
        };
      });
    }
  },

  async replyPermission(id, reply) {
    const request = get().engine.permissions[id];
    const sessionId = request?.sessionID ?? get().sessionId;
    if (!sessionId) return;
    set((s) => {
      const permissions = { ...s.engine.permissions };
      delete permissions[id];
      return { engine: { ...s.engine, permissions } };
    });
    const res = await window.agent.post(
      `/session/${sessionId}/permissions/${id}`,
      { response: reply },
    );
    if (!res.ok) set({ notice: `权限应答失败（${res.status}）` });
  },

  async refreshSessions() {
    // 全量（opencode.db 索引）打底 + 活跃项目引擎实时数据覆盖。
    // 引擎 GET /session 只返回自己 projectID 的会话，单靠它会把其他项目冲成空的。
    const [globalRes, freshRes] = await Promise.all([
      window.agent.listAllSessions(),
      window.agent.get<SessionInfo[]>("/session"),
    ]);
    // 两条源都失败（引擎没起 + 索引读不到）时保留旧数据，别把树冲空
    if (!globalRes.ok && !freshRes.ok) return;
    const byId = new Map<string, SessionInfo>();
    if (globalRes.ok && Array.isArray(globalRes.sessions)) {
      for (const s of globalRes.sessions) {
        if (!s.parentID) byId.set(s.id, s);
      }
    }
    if (freshRes.ok && Array.isArray(freshRes.data)) {
      for (const s of freshRes.data) {
        if (!s.parentID) byId.set(s.id, s); // 活跃项目的最新标题/时间覆盖索引
      }
    }
    const all = [...byId.values()].sort(
      (a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0),
    );
    const project = normPath(get().projectDir);
    set({
      allSessions: all,
      sessionList: all.filter((s) => normPath(s.directory) === project),
    });
  },
}));

/**
 * 会话标题查找：审批卡片首行、草稿保留提示都要显示「哪个会话」。
 * 标题为空时退回 id 前 8 位，宁可难看也不能让人猜。
 */
export function sessionTitleOf(
  sessions: SessionInfo[],
  id: string | null | undefined,
): string {
  if (!id) return "当前会话";
  const title = sessions.find((session) => session.id === id)?.title?.trim();
  return title || id.slice(0, 8);
}

export { modelKey };
