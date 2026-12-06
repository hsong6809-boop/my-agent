const fs = require("fs");
const os = require("os");
const path = require("path");
const { AtomicJsonStore } = require("../../src/main/lib/atomic-json");

const dirs = [];
function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "my-agent-atomic-json-"));
  dirs.push(dir);
  return path.join(dir, "state.json");
}

function fakeLogger() {
  const calls = { debug: [], info: [], warn: [], error: [] };
  const push = (level) => (message, fields) => calls[level].push({ message, fields });
  return {
    calls,
    debug: push("debug"),
    info: push("info"),
    warn: push("warn"),
    error: push("error"),
  };
}

afterEach(() => {
  AtomicJsonStore.setLogger(null);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("AtomicJsonStore 读写与多代备份", () => {
  it("正常读写往返", () => {
    const file = tempFile();
    const store = new AtomicJsonStore(file, { version: 1, items: [] });
    expect(store.read()).toEqual({ version: 1, items: [] });
    store.write({ version: 1, items: ["a"] });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ version: 1, items: ["a"] });
    expect(new AtomicJsonStore(file).read()).toEqual({ version: 1, items: ["a"] });
    store.update((state) => ({ ...state, items: [...state.items, "b"] }));
    expect(store.read().items).toEqual(["a", "b"]);
    expect(store.degraded).toBe(false);
    expect(store.recoveredFrom).toBe(null);
  });

  it("写三次后 .bak.1/.bak.2/.bak.3 都存在且内容依次是前三次", () => {
    const file = tempFile();
    const store = new AtomicJsonStore(file, { n: 0 });
    const seed = { n: "seed" };
    const one = { n: 1 };
    const two = { n: 2 };
    const three = { n: 3 };
    fs.writeFileSync(file, JSON.stringify(seed), "utf8");
    store.write(one);
    store.write(two);
    store.write(three);

    const bak = (i) => JSON.parse(fs.readFileSync(`${file}.bak.${i}`, "utf8"));
    expect(bak(1)).toEqual(two);
    expect(bak(2)).toEqual(one);
    expect(bak(3)).toEqual(seed);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(three);
    // 主文件被损坏时 bak.1 就是上一代
    fs.writeFileSync(file, "{broken", "utf8");
    expect(new AtomicJsonStore(file).read()).toEqual(two);
  });

  it("主文件不存在时跳过轮转：首写不产生备份、不留下临时文件", () => {
    const file = tempFile();
    const store = new AtomicJsonStore(file, { version: 1 });
    store.write({ version: 1, items: ["first"] });
    expect(fs.existsSync(`${file}.bak.1`)).toBe(false);
    expect(fs.existsSync(`${file}.bak.2`)).toBe(false);
    expect(fs.existsSync(`${file}.bak.3`)).toBe(false);
    expect(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("AtomicJsonStore 损坏恢复", () => {
  it("主文件损坏 + bak.1 完好 → 从 bak.1 恢复并 warn", () => {
    const file = tempFile();
    const logger = fakeLogger();
    AtomicJsonStore.setLogger(logger);
    const store = new AtomicJsonStore(file, { version: 1, items: [] });
    store.write({ version: 1, items: ["old"] });
    store.write({ version: 1, items: ["new"] });
    fs.writeFileSync(file, "{broken json", "utf8");

    const again = new AtomicJsonStore(file, { version: 1, items: [] });
    expect(again.read()).toEqual({ version: 1, items: ["old"] });
    expect(again.recoveredFrom).toBe("bak.1");
    expect(again.degraded).toBe(false);
    expect(logger.calls.warn).toHaveLength(1);
    expect(logger.calls.warn[0].message).toContain("recovered from bak.1");
    expect(logger.calls.error).toHaveLength(0);
    // 主文件未被动过，仍可人工取证
    expect(fs.readFileSync(file, "utf8")).toBe("{broken json");
  });

  it("全部损坏 → 生成 .corrupt-*、degraded 为真、error 记录并返回默认值", () => {
    const file = tempFile();
    const logger = fakeLogger();
    AtomicJsonStore.setLogger(logger);
    const store = new AtomicJsonStore(file, { version: 1, items: ["default"] });
    fs.writeFileSync(file, "{broken", "utf8");
    for (let i = 1; i <= 3; i++) fs.writeFileSync(`${file}.bak.${i}`, "{also broken", "utf8");

    expect(store.read()).toEqual({ version: 1, items: ["default"] });
    expect(store.degraded).toBe(true);
    expect(store.recoveredFrom).toBe(null);
    expect(logger.calls.error).toHaveLength(1);
    expect(logger.calls.error[0].message).toMatch(/fell back to defaults/);
    expect(logger.calls.warn).toHaveLength(0);
    expect(fs.existsSync(file)).toBe(false);
    const corrupt = fs.readdirSync(path.dirname(file)).filter((name) => name.includes(".corrupt-"));
    expect(corrupt).toHaveLength(1);
    expect(corrupt[0]).toMatch(/^state\.json\.corrupt-\d{4}-\d{2}-\d{2}T[\d-]+Z$/);
    expect(fs.readFileSync(path.join(path.dirname(file), corrupt[0]), "utf8")).toBe("{broken");
    // 降级后仍然可以写入并恢复正常读取
    store.write({ version: 1, items: ["rebuilt"] });
    expect(new AtomicJsonStore(file, { version: 1 }).read()).toEqual({ version: 1, items: ["rebuilt"] });
  });

  it("首写：主文件不存在时不告警、不置 degraded", () => {
    const file = tempFile();
    const logger = fakeLogger();
    AtomicJsonStore.setLogger(logger);
    const store = new AtomicJsonStore(file, { version: 1, items: [] });
    expect(store.read()).toEqual({ version: 1, items: [] });
    expect(logger.calls.warn).toHaveLength(0);
    expect(logger.calls.error).toHaveLength(0);
    expect(store.degraded).toBe(false);
    expect(store.recoveredFrom).toBe(null);
    store.write({ version: 1, items: ["a"] });
    expect(store.read()).toEqual({ version: 1, items: ["a"] });
    expect(logger.calls.warn).toHaveLength(0);
  });

  it("轮转某一步失败只跳过该代，不抛给调用方", () => {
    const file = tempFile();
    const logger = fakeLogger();
    AtomicJsonStore.setLogger(logger);
    const store = new AtomicJsonStore(file, { version: 1 });
    store.write({ version: 1, items: ["one"] });
    // 用一个目录占住 .bak.2 的目标位置，让 .bak.1 → .bak.2 这一步在 Windows 上失败
    fs.mkdirSync(`${file}.bak.3`, { recursive: true });
    expect(() => store.write({ version: 1, items: ["two"] })).not.toThrow();
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ version: 1, items: ["two"] });
  });
});

describe("AtomicJsonStore.setLogger", () => {
  it("未注入时退回 console，注入后使用注入的 logger", () => {
    const file = tempFile();
    const store = new AtomicJsonStore(file, { version: 1 });
    fs.writeFileSync(file, "{broken", "utf8");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(store.read()).toEqual({ version: 1 });
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    const logger = fakeLogger();
    AtomicJsonStore.setLogger(logger);
    const another = new AtomicJsonStore(tempFile(), { version: 1 });
    fs.writeFileSync(another.filePath, "{broken", "utf8");
    expect(another.read()).toEqual({ version: 1 });
    expect(logger.calls.error).toHaveLength(1);
  });
});
