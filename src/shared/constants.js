const IPC = {
  REQUEST: "api:request",
  META: "app:meta",
};

module.exports = {
  IPC,
  DEFAULT_OPENCODE_CLI: process.env.OPENCODE_CLI || "D:\\OpenCode\\opencode-cli.exe",
  DEFAULT_MODEL_ID: "glm-5.3-flash",
  SIDECAR_POLL_INTERVAL_MS: 400,
  SIDECAR_READY_TIMEOUT_MS: 60000,
};
