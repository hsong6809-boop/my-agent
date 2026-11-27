/**
 * 事件流探针：启动 sidecar，订阅 /event，发一条消息，按顺序打印收到的事件。
 * 用来验证 SSE 桥和流式增量是否按预期工作。
 *
 * 用法：node scripts/probe-events.js [消息内容]
 */
const { Sidecar } = require("../src/main/sidecar");
const { EventStream } = require("../src/main/events");

const prompt = process.argv[2] || "回答两个字：你好";

const sidecar = new Sidecar({ cwd: process.cwd() });
const counts = new Map();
const timeline = [];
const dumps = new Map();
let sessionId = null;
let done = false;
let deltaT0 = 0;

const DUMP_TYPES = new Set([
  "message.updated",
  "message.part.updated",
  "message.part.delta",
  "session.status",
  "session.diff",
  "todo.updated",
]);

function record(payload) {
  const type = payload?.type ?? "unknown";
  counts.set(type, (counts.get(type) || 0) + 1);
  timeline.push(type);

  if (DUMP_TYPES.has(type) && (dumps.get(type) ?? 0) < 2) {
    dumps.set(type, (dumps.get(type) ?? 0) + 1);
    console.log(`\n<<<RAW ${type}>>> ${JSON.stringify(payload).slice(0, 900)}`);
  }

  if (type === "message.part.delta") {
    const n = counts.get(type);
    if (n === 1) deltaT0 = Date.now();
    // 每 15 片打一次时间戳，用来判断是逐片到达还是攒完一次性吐
    if (n % 15 === 1) {
      process.stdout.write(`\n[+${Date.now() - deltaT0}ms #${n}] `);
    }
    const p = payload.properties || {};
    process.stdout.write(String(p.delta ?? p.text ?? ""));
  }
  if (type === "permission.asked") {
    console.log("\n[权限请求]", JSON.stringify(payload.properties).slice(0, 300));
  }
  if (type === "session.error" || type === "message.error") {
    console.log(`\n[${type}]`, JSON.stringify(payload.properties).slice(0, 600));
  }
  if (type === "session.idle" && payload.properties?.sessionID === sessionId) {
    done = true;
  }
}

function finish(code) {
  console.log("\n\n=== 事件统计 ===");
  for (const [type, n] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`${String(n).padStart(4)}  ${type}`);
  }
  console.log("\n=== 事件时序（前 40 条） ===");
  console.log(timeline.slice(0, 40).join(" → "));
  sidecar.stop();
  process.exit(code);
}

(async () => {
  console.log("启动 sidecar…");
  await sidecar.start();
  console.log("引擎就绪:", sidecar.baseUrl);

  const stream = new EventStream({
    getBaseUrl: () => sidecar.baseUrl,
    onEvent: record,
    onConnectionChange: (c) => console.log(`[连接] ${c ? "已连接" : "已断开"}`),
  });
  stream.start();

  await new Promise((r) => setTimeout(r, 1200));

  const providers = await sidecar.request("GET", "/config/providers");
  const list = providers.data?.providers ?? [];
  const defaults = providers.data?.default ?? {};
  const preferred =
    list.find((p) => p.id === "opencode-go" && defaults[p.id]) ??
    list.find((p) => defaults[p.id]);
  const model = preferred
    ? { providerID: preferred.id, modelID: defaults[preferred.id] }
    : undefined;
  console.log("使用模型:", model ? `${model.providerID}/${model.modelID}` : "引擎默认");

  const created = await sidecar.request("POST", "/session", { title: "事件探针" });
  sessionId = created.data?.id;
  if (!sessionId) {
    console.error("创建会话失败:", created);
    return finish(1);
  }
  console.log("会话:", sessionId);
  console.log("--- 模型输出开始 ---");

  const t0 = Date.now();
  const posted = await sidecar.request("POST", `/session/${sessionId}/message`, {
    model,
    parts: [{ type: "text", text: prompt }],
  });
  const postElapsed = Date.now() - t0;
  const info = posted.data?.info ?? {};
  const parts = (posted.data?.parts ?? []).map((p) => p.type);
  console.log(
    `\n--- POST /message ok=${posted.ok} status=${posted.status} 耗时=${postElapsed}ms ` +
      `completed=${info.time?.completed ? "是" : "否"} parts=[${parts.join(",")}] ---`,
  );

  const deadline = Date.now() + 90000;
  while (!done && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!done) console.log("\n[超时] 未收到 session.idle");
  stream.stop();
  finish(done ? 0 : 2);
})().catch((err) => {
  console.error("探针异常:", err);
  sidecar.stop();
  process.exit(1);
});
