const os = require("os");
const path = require("path");

/**
 * 全局会话索引：直接读 opencode 的 SQLite 存储拿跨项目会话列表。
 *
 * 背景：opencode serve 的 GET /session 只返回自己 projectID（git 哈希或 global）
 * 的会话，拿不到其他项目的。而 opencode.db 是全局存储，一次查询全都有。
 * 引擎接口照旧用于活跃项目的实时数据（见 renderer 的 merge 逻辑）。
 *
 * node:sqlite 是 Node 22+ 内置模块；读不到（模块缺失 / schema 变更）就返回 null，
 * 由调用方降级为向运行中的 sidecar 扇出查询。
 */

function dbPath() {
  const dataHome =
    process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(dataHome, "opencode", "opencode.db");
}

/** 返回 SessionInfo 形状的数组，失败返回 null（调用方降级） */
function listAllSessionsFromIndex() {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch {
    console.error("[session-index] node:sqlite 不可用，降级为 sidecar 扇出");
    return null;
  }

  const file = dbPath();
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = db
        .prepare(
          `SELECT id, parent_id, project_id, directory, title, time_created, time_updated
             FROM session
            WHERE time_archived IS NULL
            ORDER BY time_updated DESC`,
        )
        .all();
      return rows.map((r) => ({
        id: r.id,
        parentID: r.parent_id || undefined,
        title: r.title || "",
        directory: r.directory,
        projectID: r.project_id,
        time: {
          created: Number(r.time_created) || 0,
          updated: Number(r.time_updated) || 0,
        },
      }));
    } finally {
      db.close();
    }
  } catch (err) {
    // schema 变更 / 文件不存在等：记日志，走降级
    console.error("[session-index] 读取失败，降级为 sidecar 扇出:", err.message);
    return null;
  }
}

/** 按会话 id 查目录等元信息,找不到返回 null(调用方自行降级) */
function findSessionInIndex(sessionId) {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return null;
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch {
    return null;
  }
  const file = dbPath();
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db
        .prepare(
          `SELECT id, parent_id, project_id, directory, title, time_created, time_updated
             FROM session
            WHERE id = ?`,
        )
        .get(sessionId);
      if (!row) return null;
      return {
        id: row.id,
        parentID: row.parent_id || undefined,
        title: row.title || "",
        directory: row.directory,
        projectID: row.project_id,
        time: {
          created: Number(row.time_created) || 0,
          updated: Number(row.time_updated) || 0,
        },
      };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

module.exports = { listAllSessionsFromIndex, findSessionInIndex, dbPath };
