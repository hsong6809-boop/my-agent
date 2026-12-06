/**
 * 渲染层的中文枚举标签。
 * 页面禁止直接印出 running / connected / project 这类英文枚举值，
 * 一律经这里映射；未知值原样返回，避免新枚举把界面变成空白。
 */

export type LabelMap = Record<string, string>;

export const TASK_STATUS_LABELS: LabelMap = {
  queued: "排队中",
  creating: "创建中",
  planning: "规划中",
  running: "运行中",
  waiting_permission: "等待权限",
  paused: "已暂停",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

export const STEP_STATUS_LABELS: LabelMap = {
  pending: "等待执行",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  skipped: "已跳过",
};

export const VERIFICATION_STATUS_LABELS: LabelMap = {
  running: "验收中",
  passed: "验收通过",
  failed: "验收未通过",
  replanning: "重新规划中",
};

export const MCP_STATUS_LABELS: LabelMap = {
  connected: "已连接",
  connecting: "连接中",
  disabled: "已停用",
  failed: "连接失败",
  unknown: "状态未知",
};

export const MCP_TYPE_LABELS: LabelMap = {
  local: "本地进程",
  remote: "远程服务",
};

export const MEMORY_SCOPE_LABELS: LabelMap = {
  user: "用户",
  project: "项目",
  agent: "Agent",
};

export const MEMORY_TYPE_LABELS: LabelMap = {
  fact: "事实",
  preference: "偏好",
  episode: "经历",
  document: "文档",
  relation: "关系",
};

export const MEMORY_MODE_LABELS: LabelMap = {
  hybrid: "混合检索",
  lexical: "词法检索",
  unavailable: "不可用",
};

export const SIDECAR_STATE_LABELS: LabelMap = {
  starting: "启动中",
  running: "运行中",
  stopping: "停止中",
  stopped: "已停止",
  failed: "已失败",
};

export function labelOf(labels: LabelMap, value: string | null | undefined): string {
  if (!value) return "—";
  return labels[value] ?? value;
}
