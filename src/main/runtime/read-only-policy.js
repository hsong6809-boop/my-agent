const READ_ONLY_AGENT_NAME = "lian-readonly";

const READ_ONLY_AGENT_CONFIG = Object.freeze({
  description: "Read-only agent for planning, verification, and safe inspection.",
  mode: "primary",
  prompt: "You are a read-only agent. Inspect files and evidence, but never modify files, run shell commands, access the network, or perform external side effects.",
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
