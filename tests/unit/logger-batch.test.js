/* global describe, it, expect, vi, afterEach */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Logger } = require("../../src/main/lib/logger");

const tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "logger-batch-"));
  tempDirs.push(dir);
  return dir;
}

function logFile() {
  return path.join(tempDir(), "logs", "main.jsonl");
}

function readLines(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8").trimEnd().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

/** 让 logger 的 setImmediate 批量回调跑完 */
const settle = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Logger 批量追加", () => {
  it("普通级别合并成一次 appendFileSync，一次 statSync", async () => {
    const filePath = logFile();
    const logger = new Logger({ filePath, level: "debug", maxBytes: 1024 * 1024 });
    const append = vi.spyOn(fs, "appendFileSync");
    const stat = vi.spyOn(fs, "statSync");

    logger.info("one");
    logger.info("two");
    logger.debug("three");
    expect(append).not.toHaveBeenCalled();

    await settle();
    expect(append).toHaveBeenCalledTimes(1);
    expect(stat).toHaveBeenCalledTimes(1);
    expect(readLines(filePath)).toHaveLength(3);

    logger.info("four");
    await settle();
    expect(append).toHaveBeenCalledTimes(2);
    // 大小缓存在实例上：后续写入不再 statSync
    expect(stat).toHaveBeenCalledTimes(1);
    logger.close();
  });

  it("error / warn 立即同步落盘，并顺带写掉队列里的普通日志", () => {
    const filePath = logFile();
    const logger = new Logger({ filePath, level: "debug" });
    logger.info("before");
    logger.warn("careful", { code: "W1" });
    // 不需要等 setImmediate
    const lines = readLines(filePath).map((line) => JSON.parse(line));
    expect(lines.map((line) => line.message)).toEqual(["before", "careful"]);
    expect(logger.pending).toHaveLength(0);

    logger.error("boom");
    expect(readLines(filePath).map((line) => JSON.parse(line).level)).toEqual(["info", "warn", "error"]);
    logger.close();
  });

  it("flush() 立刻落盘，close() 之后不再有待写内容", async () => {
    const filePath = logFile();
    const logger = new Logger({ filePath, level: "debug" });
    logger.info("pending-line");
    expect(readLines(filePath)).toHaveLength(0);
    expect(logger.flush()).toBeGreaterThan(0);
    expect(readLines(filePath)).toHaveLength(1);
    expect(logger.flush()).toBe(0);

    logger.info("closed-line");
    logger.close();
    expect(readLines(filePath)).toHaveLength(2);
    await settle();
  });

  it("轮转仍按 maxBytes 生效，且重置缓存大小", () => {
    const filePath = logFile();
    const logger = new Logger({ filePath, level: "info", maxBytes: 300 });
    for (let index = 0; index < 6; index += 1) {
      logger.info(`rotation-${index}`, { pad: "x".repeat(80) });
      logger.flush();
    }
    expect(fs.existsSync(`${filePath}.1`)).toBe(true);
    const current = fs.statSync(filePath).size;
    expect(current).toBeLessThanOrEqual(300);
    logger.close();
  });

  it("child logger 继承 flush/close，注入式 logger 的四个方法签名保持不变", () => {
    const filePath = logFile();
    const logger = new Logger({ filePath, level: "debug" });
    const child = logger.child({ component: "atomic-json" });
    child.debug("d", { file: "x" });
    child.info("i", { file: "x" });
    expect(child.flush()).toBeGreaterThan(0);
    child.warn("w", { file: "x" });
    child.error("e", { file: "x" });
    const lines = readLines(filePath).map((line) => JSON.parse(line));
    expect(lines.every((line) => line.component === "atomic-json")).toBe(true);
    expect(lines.map((line) => line.level)).toEqual(["debug", "info", "warn", "error"]);
    child.close();
  });
});
