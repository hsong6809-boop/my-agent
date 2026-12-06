const { spawn } = require("child_process");
const { AppError } = require("../lib/errors");

const POWERSHELL_EXE = "powershell.exe";
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_CHARS = 1_500;
// 固定参数表，脚本内容经 -EncodedCommand 传入，绝不拼接用户输入到命令行。
const ARG_PREFIX = Object.freeze([
  "-NoLogo",
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-EncodedCommand",
]);
const PROLOGUE = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
].join("\n");
// 入参一律走 stdin 的 UTF-8 JSON（不经过命令行，也没有转义问题）。
const PAYLOAD_READER = [
  "$__stdin = [Console]::OpenStandardInput()",
  "$__buffer = New-Object System.IO.MemoryStream",
  "$__stdin.CopyTo($__buffer)",
  "$__json = [System.Text.Encoding]::UTF8.GetString($__buffer.ToArray())",
  "$P = if ($__json.Trim().Length -gt 0) { $__json | ConvertFrom-Json } else { $null }",
].join("\n");

function encodeCommand(script) {
  if (typeof script !== "string" || !script.trim()) {
    throw new AppError("DESKTOP_SCRIPT_INVALID", "PowerShell 脚本不能为空", { status: 500 });
  }
  return Buffer.from(script, "utf16le").toString("base64");
}

/**
 * 组装脚本：统一的错误处理 + stdin 入参读取，业务脚本只写主体。
 * @param {string} body PowerShell 主体，结果需自行 Write-Output 为 JSON
 */
function buildScript(body) {
  if (typeof body !== "string" || !body.trim()) {
    throw new AppError("DESKTOP_SCRIPT_INVALID", "PowerShell 脚本不能为空", { status: 500 });
  }
  return [
    PROLOGUE,
    PAYLOAD_READER,
    "try {",
    body,
    "} catch {",
    "  $__failure = $_",
    "  [pscustomobject]@{ ok = $false; code = 'DESKTOP_POWERSHELL_ERROR'; message = [string]$__failure.Exception.Message } | ConvertTo-Json -Compress -Depth 4",
    "  exit 9",
    "}",
  ].join("\n");
}

function parseOutput(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function trimStderr(value) {
  const text = String(value ?? "").trim();
  return text.length > MAX_STDERR_CHARS ? `${text.slice(0, MAX_STDERR_CHARS)}…` : text;
}

/**
 * 用 -EncodedCommand（UTF-16LE base64）执行脚本，stdout 必须是 JSON。
 * @param {string} script 完整脚本
 * @param {{ payload?: any, timeoutMs?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<any>}
 */
function runPowerShell(script, { payload = null, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  const encoded = encodeCommand(script);
  if (signal?.aborted) {
    return Promise.reject(new AppError("DESKTOP_CANCELLED", "桌面操作已取消", { status: 499 }));
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    return Promise.reject(new AppError("DESKTOP_INVALID_INPUT", "timeoutMs 不合法", { status: 400 }));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdoutBytes = 0;
    const chunks = [];
    let stderr = "";
    const child = spawn(POWERSHELL_EXE, [...ARG_PREFIX, encoded], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn(value);
    };
    const fail = (code, message, status, details) => {
      child.kill();
      settle(reject, new AppError(code, message, { status, details }));
    };
    const timer = setTimeout(() => {
      fail("DESKTOP_TIMEOUT", "PowerShell 执行超时", 504, { timeoutMs });
    }, timeoutMs);
    timer.unref?.();
    const onAbort = () => fail("DESKTOP_CANCELLED", "桌面操作已取消", 499);
    signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => {
      settle(reject, new AppError("DESKTOP_POWERSHELL_MISSING", `无法启动 ${POWERSHELL_EXE}`, {
        status: 501,
        details: { reason: err.message },
      }));
    });
    child.stdout.on("data", (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        fail("DESKTOP_OUTPUT_TOO_LARGE", "PowerShell 输出过大", 500, { maxBytes: MAX_STDOUT_BYTES });
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < MAX_STDERR_CHARS * 2) stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      if (settled) return;
      const parsed = parseOutput(Buffer.concat(chunks).toString("utf8"));
      if (code !== 0) {
        settle(reject, new AppError(
          parsed?.code || "DESKTOP_POWERSHELL_FAILED",
          parsed?.message || `PowerShell 执行失败 (退出码 ${code})`,
          { status: 500, details: { exitCode: code, stderr: trimStderr(stderr) } },
        ));
        return;
      }
      if (parsed === undefined) {
        settle(reject, new AppError("DESKTOP_BAD_OUTPUT", "PowerShell 未返回合法 JSON", {
          status: 500,
          details: { stderr: trimStderr(stderr) },
        }));
        return;
      }
      settle(resolve, parsed);
    });

    child.stdin.on("error", () => {});
    child.stdin.end(payload === null || payload === undefined ? "{}" : JSON.stringify(payload), "utf8");
  });
}

/** 组装 + 执行，业务层唯一入口。 */
function runScript(body, options) {
  return runPowerShell(buildScript(body), options);
}

module.exports = {
  POWERSHELL_EXE,
  ARG_PREFIX,
  DEFAULT_TIMEOUT_MS,
  encodeCommand,
  buildScript,
  runPowerShell,
  runScript,
};
