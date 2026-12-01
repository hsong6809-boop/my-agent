const { execFile } = require("child_process");
const { promisify } = require("util");
const { AppError } = require("./lib/errors");

const execFileAsync = promisify(execFile);
const SUPPORTED_MAJOR = 1;

async function readEngineVersion(exe) {
  const scriptEngine = /\.[cm]?js$/.test(exe);
  const { stdout } = await execFileAsync(
    scriptEngine ? process.execPath : exe,
    scriptEngine ? [exe, "--version"] : ["--version"],
    {
      windowsHide: true,
      timeout: 10000,
      ...(scriptEngine ? { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } } : {}),
    },
  );
  const match = String(stdout).trim().match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) throw new AppError("ENGINE_VERSION_UNKNOWN", "无法解析 opencode 版本", { status: 502 });
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), raw: String(stdout).trim() };
}

function assertEngineVersion(version) {
  if (!version || version.major !== SUPPORTED_MAJOR) {
    throw new AppError("ENGINE_VERSION_UNSUPPORTED", `当前仅支持 opencode ${SUPPORTED_MAJOR}.x，检测到 ${version?.raw ?? "未知版本"}`, {
      status: 502,
      details: { supportedMajor: SUPPORTED_MAJOR, detected: version?.raw },
    });
  }
}

async function probeEngine(sidecar, { versionReader = readEngineVersion } = {}) {
  const version = await versionReader(sidecar.exe);
  assertEngineVersion(version);
  const checks = [];
  for (const path of ["/provider", "/config/providers", "/agent", "/mcp"]) {
    const result = await sidecar.request("GET", path);
    checks.push({ path, ok: result.ok, status: result.status });
    if (!result.ok) throw new AppError("ENGINE_CONTRACT_FAILED", `opencode 契约探测失败：${path}`, { status: 502, details: { path, status: result.status } });
  }
  return { ok: true, version, checks };
}

module.exports = { readEngineVersion, assertEngineVersion, probeEngine, SUPPORTED_MAJOR };
