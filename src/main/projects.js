const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { AtomicJsonStore } = require("./lib/atomic-json");

/**
 * 中立自由会话目录：不属于任何项目的默认会话落点。
 * 目录名保持 MyAgent 不改：opencode 按路径归属会话，改路径等于让已有会话全部失联。
 * 自动化环境下可用 MY_AGENT_FREE_SESSION_DIR 指向临时目录，避免读到真实数据。
 */
function workbenchDir() {
  return process.env.MY_AGENT_FREE_SESSION_DIR || path.join(os.homedir(), "MyAgent", "工作台");
}

/** 路径是 opencode 会话归属的依据，统一成小写斜杠形式做稳定 ID */
function canonicalPath(p) {
  return path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function projectIdFor(p) {
  const hash = crypto.createHash("sha1").update(canonicalPath(p)).digest("hex");
  return `prj_${hash.slice(0, 12)}`;
}

/**
 * 本地项目注册表。只存元数据，不存消息——会话仍然归 opencode 管。
 * 文件形如 projects.json，放在 userData 下。
 */
class ProjectStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.storage = new AtomicJsonStore(filePath, { version: 1, projects: [] });
    this.projects = [];
    this.load();
  }

  load() {
    const raw = this.storage.read();
    this.projects = Array.isArray(raw) ? raw : raw.projects || [];
  }

  save() {
    try {
      this.storage.write({ version: 1, projects: this.projects });
    } catch (err) {
      console.error("[projects] 保存失败", err.message);
    }
  }

  list() {
    return this.projects
      .slice()
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0);
      })
      .map((p) => ({ ...p, exists: fs.existsSync(p.path) }));
  }

  get(id) {
    return this.projects.find((p) => p.id === id);
  }

  getByPath(p) {
    const key = canonicalPath(p);
    return this.projects.find((item) => canonicalPath(item.path) === key);
  }

  /** 打开一个目录：不存在就登记，存在就更新时间 */
  upsertByPath(p) {
    const existing = this.getByPath(p);
    if (existing) {
      existing.lastOpenedAt = Date.now();
      this.save();
      return existing;
    }
    const project = {
      id: projectIdFor(p),
      name: path.basename(path.resolve(p)) || path.resolve(p),
      path: path.resolve(p),
      pinned: false,
      createdAt: Date.now(),
      lastOpenedAt: Date.now(),
      lastSessionId: undefined,
    };
    this.projects.push(project);
    this.save();
    return project;
  }

  touch(id) {
    const project = this.get(id);
    if (!project) return;
    project.lastOpenedAt = Date.now();
    this.save();
  }

  markSession(id, sessionId) {
    const project = this.get(id);
    if (!project) return;
    project.lastSessionId = sessionId || undefined;
    project.lastOpenedAt = Date.now();
    this.save();
  }

  update(id, patch) {
    const project = this.get(id);
    if (!project) return null;
    if (typeof patch.name === "string" && patch.name.trim()) {
      project.name = patch.name.trim();
    }
    if (typeof patch.pinned === "boolean") project.pinned = patch.pinned;
    this.save();
    return project;
  }

  /** 登记系统内置项目（工作台）：置顶、打 system 标，不走普通项目管理 */
  upsertSystem(p, name) {
    const project = this.upsertByPath(p);
    let changed = false;
    if (!project.system) {
      project.system = true;
      changed = true;
    }
    if (project.name !== name) {
      project.name = name;
      changed = true;
    }
    if (!project.pinned) {
      project.pinned = true;
      changed = true;
    }
    if (changed) this.save();
    return project;
  }

  remove(id) {
    const before = this.projects.length;
    this.projects = this.projects.filter((p) => p.id !== id);
    if (this.projects.length !== before) this.save();
  }
}

/** 启动时确保工作台目录存在且已登记 */
function ensureWorkbench(store) {
  const dir = workbenchDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    console.error("[projects] 工作台目录创建失败:", err.message);
  }
  return store.upsertSystem(dir, "自由会话");
}

module.exports = { ProjectStore, canonicalPath, projectIdFor, workbenchDir, ensureWorkbench };
