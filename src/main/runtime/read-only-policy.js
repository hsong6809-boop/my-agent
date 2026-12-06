const { SUBAGENT_BEHAVIOR_CORE } = require("../prompts/subagent-core");

const READ_ONLY_AGENT_NAME = "lian-readonly";

const READ_ONLY_AGENT_CONFIG = Object.freeze({
  description: "只读 agent：用于规划、核查与安全侦察。",
  mode: "primary",
  prompt: `${SUBAGENT_BEHAVIOR_CORE}\n\n# 只读边界\n你是只读 agent：可以检查文件与证据，但绝不修改文件、不执行 shell、不访问网络、不产生任何外部副作用。`,
  permission: {
    "*": "deny",
    read: "allow",
    glob: "allow",
    grep: "allow",
    list: "allow",
    todowrite: "allow",
    external_directory: "deny",
  },
});

const READ_ONLY_TOOLS = Object.freeze({
  read: true,
  glob: true,
  grep: true,
  list: true,
  todowrite: true,
  bash: false,
  edit: false,
  write: false,
  apply_patch: false,
  patch: false,
  webfetch: false,
  websearch: false,
  codesearch: false,
  task: false,
  question: false,
  memory_write: false,
  http_request: false,
  browser_click: false,
  browser_type: false,
  browser_navigate: false,
});

module.exports = {
  READ_ONLY_AGENT_NAME,
  READ_ONLY_AGENT_CONFIG,
  READ_ONLY_TOOLS,
};
