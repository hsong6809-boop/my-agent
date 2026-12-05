import type {
  EngineEvent,
  Message,
  MessageInfo,
  Part,
  PermissionRequest,
  SessionDiffEntry,
  SessionInfo,
  TodoItem,
} from "@/lib/types";

export interface EngineState {
  connected: boolean;
  sessions: Record<string, SessionInfo>;
  messages: Record<string, Message[]>;
  status: Record<string, "busy" | "idle">;
  permissions: Record<string, PermissionRequest>;
  todos: Record<string, TodoItem[]>;
  diffs: Record<string, SessionDiffEntry[]>;
  /** 会话级错误，来自 session.error 事件 */
  errors: Record<string, string>;
}

export const initialEngineState: EngineState = {
  connected: false,
  sessions: {},
  messages: {},
  status: {},
  permissions: {},
  todos: {},
  diffs: {},
  errors: {},
};

/** 按创建时间排序，保证消息顺序稳定 */
function sortMessages(list: Message[]): Message[] {
  return list.sort((a, b) => a.info.time.created - b.info.time.created);
}

function upsertMessage(list: Message[], info: MessageInfo): Message[] {
  const index = list.findIndex((m) => m.info.id === info.id);
  if (index === -1) return sortMessages([...list, { info, parts: [] }]);
  const next = list.slice();
  next[index] = { ...next[index], info: { ...next[index].info, ...info } };
  return next;
}

function upsertPart(list: Message[], messageID: string, part: Part): Message[] {
  const index = list.findIndex((m) => m.info.id === messageID);
  if (index === -1) return list;
  const target = list[index];
  const parts = target.parts.slice();
  const at = parts.findIndex((p) => p.id === part.id);
  if (at === -1) parts.push(part);
  else parts[at] = { ...parts[at], ...part } as Part;
  const next = list.slice();
  next[index] = { ...target, parts };
  return next;
}

function appendDelta(
  list: Message[],
  messageID: string,
  partID: string,
  field: string,
  delta: string,
): Message[] {
  const index = list.findIndex((m) => m.info.id === messageID);
  if (index === -1) return list;
  const target = list[index];
  const at = target.parts.findIndex((p) => p.id === partID);
  const parts = target.parts.slice();
  if (at === -1) {
    // 分片先到、快照后到是可能的，先占位
    parts.push({ id: partID, type: "text", text: delta } as Part);
  } else {
    const current = parts[at] as Record<string, unknown>;
    const prev = typeof current[field] === "string" ? (current[field] as string) : "";
    parts[at] = { ...current, [field]: prev + delta } as Part;
  }
  const next = list.slice();
  next[index] = { ...target, parts };
  return next;
}

function removePart(list: Message[], messageID: string, partID: string): Message[] {
  const index = list.findIndex((m) => m.info.id === messageID);
  if (index === -1) return list;
  const target = list[index];
  const next = list.slice();
  next[index] = { ...target, parts: target.parts.filter((p) => p.id !== partID) };
  return next;
}

/** 全量替换某个会话的消息（用于切会话、断线重连后对齐） */
export function replaceMessages(
  state: EngineState,
  sessionID: string,
  messages: Message[],
): EngineState {
  return {
    ...state,
    messages: { ...state.messages, [sessionID]: sortMessages(messages.slice()) },
  };
}

export function applyEvent(state: EngineState, event: EngineEvent): EngineState {
  const p = event.properties ?? {};

  switch (event.type) {
    case "engine.connection":
      return { ...state, connected: Boolean(p.connected) };

    case "message.updated": {
      const sessionID = p.sessionID as string;
      const info = p.info as MessageInfo;
      if (!sessionID || !info) return state;
      const list = state.messages[sessionID] ?? [];
      return {
        ...state,
        messages: { ...state.messages, [sessionID]: upsertMessage(list, info) },
      };
    }

    case "message.part.updated": {
      const sessionID = p.sessionID as string;
      const part = p.part as Part;
      if (!sessionID || !part?.id) return state;
      const messageID = (part as { messageID?: string }).messageID;
      if (!messageID) return state;
      const list = state.messages[sessionID] ?? [];
      return {
        ...state,
        messages: {
          ...state.messages,
          [sessionID]: upsertPart(list, messageID, part),
        },
      };
    }

    case "message.part.delta": {
      const { sessionID, messageID, partID, field, delta } = p as Record<string, string>;
      if (!sessionID || !messageID || !partID) return state;
      const list = state.messages[sessionID] ?? [];
      return {
        ...state,
        messages: {
          ...state.messages,
          [sessionID]: appendDelta(list, messageID, partID, field || "text", delta ?? ""),
        },
      };
    }

    case "message.part.removed": {
      const { sessionID, messageID, partID } = p as Record<string, string>;
      if (!sessionID || !messageID) return state;
      return {
        ...state,
        messages: {
          ...state.messages,
          [sessionID]: removePart(state.messages[sessionID] ?? [], messageID, partID),
        },
      };
    }

    case "session.created":
    case "session.updated": {
      const info = p.info as SessionInfo;
      if (!info?.id) return state;
      return {
        ...state,
        sessions: {
          ...state.sessions,
          [info.id]: { ...state.sessions[info.id], ...info },
        },
      };
    }

    case "session.deleted": {
      const info = p.info as SessionInfo;
      if (!info?.id) return state;
      const sessions = { ...state.sessions };
      delete sessions[info.id];
      const messages = { ...state.messages };
      delete messages[info.id];
      return { ...state, sessions, messages };
    }

    case "session.status": {
      const sessionID = p.sessionID as string;
      const type = (p.status as { type?: string })?.type;
      if (!sessionID || !type) return state;
      return {
        ...state,
        status: { ...state.status, [sessionID]: type === "busy" ? "busy" : "idle" },
      };
    }

    case "session.idle": {
      const sessionID = p.sessionID as string;
      if (!sessionID) return state;
      return { ...state, status: { ...state.status, [sessionID]: "idle" } };
    }

    case "permission.asked": {
      // 实测 properties 本身就是请求体，permission 字段是字符串（如 "bash"）
      const req = p as unknown as PermissionRequest;
      if (!req?.id) return state;
      return { ...state, permissions: { ...state.permissions, [req.id]: { ...req, receivedAt: Date.now() } } };
    }

    case "permission.replied": {
      const id = (p.requestID ?? p.id) as string;
      if (!id) return state;
      const permissions = { ...state.permissions };
      delete permissions[id];
      return { ...state, permissions };
    }

    case "session.error":
    case "message.error": {
      const sessionID = p.sessionID as string;
      if (!sessionID) return state;
      const error = p.error ?? p;
      const message =
        (error as any)?.data?.message ??
        (error as any)?.message ??
        (typeof error === "string" ? error : JSON.stringify(error).slice(0, 400));
      return {
        ...state,
        errors: { ...state.errors, [sessionID]: String(message) },
      };
    }

    case "todo.updated": {
      const sessionID = p.sessionID as string;
      if (!sessionID) return state;
      return {
        ...state,
        todos: { ...state.todos, [sessionID]: (p.todos as TodoItem[]) ?? [] },
      };
    }

    case "session.diff": {
      const sessionID = p.sessionID as string;
      if (!sessionID) return state;
      return {
        ...state,
        diffs: {
          ...state.diffs,
          [sessionID]: (p.diff as SessionDiffEntry[]) ?? [],
        },
      };
    }

    default:
      return state;
  }
}
