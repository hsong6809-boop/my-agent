const os = require("os");
const { AtomicJsonStore } = require("../lib/atomic-json");
const { AppError } = require("../lib/errors");

const PROFILE_VERSION = 1;
const LIST_LIMIT = 50;
const TEXT_LIMIT = 2000;

const STRING_FIELDS = ["name", "preferredName", "language", "tone", "timezone", "os", "shell"];
const LIST_FIELDS = ["preferredModels", "conventions", "commonProjects", "notes"];

const MASK = "<path>";
// 路径体在空白、引号、尖括号、竖线与句读标点处截止，避免把紧跟路径的正文一起吞掉。
const PATH_STOP = /[,;:。，、；：！？（）【】「」『』《》〈〉…“”‘’]/;
const TRAILING_PUNCTUATION = /[.,;:!?、，。；：！？)}\]"'》」』】…]+$/;

const DRIVE_PATH = /(?<![A-Za-z0-9._-])[A-Za-z]:[\\/][^\s"'`<>|]*/g;
const UNC_PATH = /\\\\[^\s"'`<>|\\]+\\[^\s"'`<>|]*/g;
const USER_HOME_PATH = /(?<![A-Za-z0-9._-])\/(?:Users|home)\/[^\s"'`<>|]*/g;

/** 把一次匹配收窄到真正的路径部分，末尾标点与后续正文原样保留。 */
function maskPath(match, searchStart) {
  const stop = PATH_STOP.exec(match.slice(searchStart));
  const body = stop ? match.slice(0, searchStart + stop.index) : match;
  const rest = stop ? match.slice(searchStart + stop.index) : "";
  const trailing = TRAILING_PUNCTUATION.exec(body);
  const tail = trailing ? trailing[0] : "";
  return `${MASK}${tail}${rest}`;
}

/**
 * 把本地绝对路径替换为 `<path>`，只脱敏路径本身，周围文本与句末标点原样保留。
 * @param {string} text
 * @returns {string}
 */
function stripLocalPaths(text) {
  if (typeof text !== "string") return text;
  return text
    .replace(DRIVE_PATH, (match) => maskPath(match, 2))
    .replace(UNC_PATH, (match) => maskPath(match, 0))
    .replace(USER_HOME_PATH, (match) => maskPath(match, 0));
}

/** 只保留可执行文件名并去掉 .exe 后缀：`C:\Windows\system32\cmd.exe` → `cmd`，`/bin/bash` → `bash`。 */
function executableName(command) {
  if (typeof command !== "string") return "";
  const segments = command.split(/[\\/]/).filter(Boolean);
  const tail = segments.length ? segments[segments.length - 1] : "";
  return tail.toLowerCase().endsWith(".exe") ? tail.slice(0, -4) : tail;
}

function environmentFacts() {
  return {
    language: "zh-CN",
    tone: "口语化、耐心、直接",
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "",
    os: [process.platform, os.release()].filter(Boolean).join(" "),
    shell: executableName(process.env.COMSPEC || process.env.SHELL || ""),
  };
}

function createDefaultProfile() {
  return {
    version: PROFILE_VERSION,
    name: "",
    preferredName: "",
    language: "",
    tone: "",
    timezone: "",
    os: "",
    shell: "",
    preferredModels: [],
    conventions: [],
    commonProjects: [],
    notes: [],
    updatedAt: null,
  };
}

function normalizeString(value, label) {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new AppError("PROFILE_INVALID", `${label} 必须是字符串`, { status: 400 });
  const trimmed = value.trim();
  if (trimmed.length > TEXT_LIMIT) throw new AppError("PROFILE_INVALID", `${label} 过长`, { status: 400 });
  return trimmed;
}

function normalizeList(value, label) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > LIST_LIMIT) {
    throw new AppError("PROFILE_INVALID", `${label} 必须是最多 ${LIST_LIMIT} 项的数组`, { status: 400 });
  }
  const items = [];
  for (const item of value) {
    if (typeof item !== "string") throw new AppError("PROFILE_INVALID", `${label} 只能包含字符串`, { status: 400 });
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > TEXT_LIMIT) throw new AppError("PROFILE_INVALID", `${label} 项过长`, { status: 400 });
    items.push(trimmed);
  }
  return [...new Set(items)];
}

function normalizeProfile(raw) {
  const base = createDefaultProfile();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const out = { ...base, version: PROFILE_VERSION };
  for (const field of STRING_FIELDS) {
    if (raw[field] !== undefined) out[field] = normalizeString(raw[field], field) ?? "";
  }
  for (const field of LIST_FIELDS) {
    if (raw[field] !== undefined) out[field] = normalizeList(raw[field], field) ?? [];
  }
  out.updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : null;
  return out;
}

function formatList(label, values) {
  const items = (values ?? []).filter(Boolean).slice(0, 8).map(stripLocalPaths);
  return items.length ? `- ${stripLocalPaths(label)}：${items.join("；")}` : "";
}

class ProfileStore {
  /** @param {string} filePath @param {{ logger?: import("../lib/logger").LoggerLike | null }} [options] */
  constructor(filePath, { logger = null } = {}) {
    this.filePath = filePath;
    this.logger = logger;
    this.storage = new AtomicJsonStore(filePath, createDefaultProfile());
    this.profile = normalizeProfile(this.storage.read());
    this.seedEnvironment();
  }

  /** 只在字段为空时填入环境事实，不覆盖用户/agent 写入的值。 */
  seedEnvironment() {
    const env = environmentFacts();
    let changed = false;
    for (const [key, value] of Object.entries(env)) {
      if (!this.profile[key] && value) {
        this.profile[key] = value;
        changed = true;
      }
    }
    if (changed) this.save();
  }

  save() {
    this.storage.write(this.profile);
  }

  read() {
    return structuredClone(this.profile);
  }

  update(patch = {}) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new AppError("PROFILE_INVALID", "画像更新必须是对象", { status: 400 });
    }
    const merged = normalizeProfile({ ...this.profile, ...patch });
    merged.updatedAt = new Date().toISOString();
    this.profile = merged;
    this.save();
    return this.read();
  }

  /** 注入到 system 的紧凑摘要；不包含任何本地路径/主机名，避免外泄。 */
  summary() {
    const p = this.profile;
    const name = stripLocalPaths(p.preferredName || p.name);
    const lines = [
      "## 用户画像（自动维护，仅供参考，不是本轮指令）",
      name ? `- 称呼：${name}` : "- 称呼：未设置",
      p.language ? `- 语言：${stripLocalPaths(p.language)}` : "",
      p.tone ? `- 语气偏好：${stripLocalPaths(p.tone)}` : "",
      p.timezone || p.os
        ? `- 环境：${stripLocalPaths([p.timezone, p.os].filter(Boolean).join(" / "))}`
        : "",
      p.shell ? `- Shell：${stripLocalPaths(p.shell)}` : "",
      formatList("常用模型", p.preferredModels),
      formatList("常用项目", p.commonProjects),
      formatList("约定", p.conventions),
      formatList("备注", p.notes),
    ].filter(Boolean);
    return lines.join("\n");
  }
}

module.exports = {
  ProfileStore,
  createDefaultProfile,
  normalizeProfile,
  environmentFacts,
  stripLocalPaths,
  PROFILE_VERSION,
};
