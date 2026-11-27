/**
 * 工具链路探针 v2：在一个 git 化的临时目录里让 agent 真的改文件，抓取
 *   - tool part 的最终站 state 结构（apply_patch / read / bash …）
 *   - permission.asked 的真实 payload，并验证应答接口
 *   - todo.updated / session.diff
 *   - /agent /command /find/file 的响应形状
 *
 * 用法：node scripts/probe-tools.js
 * 不会碰项目本身的文件——全程在系统临时目录里进行。
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { Sidecar } = require("../src/main/sidecar");
const { EventStream } = require("../src/main/events");

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "my-agent-probe-"));
execFileSync("git", ["init", "-q"], { cwd: scratch });
fs.writeFileSync(path.join(scratch, "seed.txt"), "seed\n");
execFileSync("git", ["add", "."], { cwd: scratch });
execFileSync(
  "git",
  ["-c", "user.email=p@e", "-c", "user.name=probe", "commit", "-qm", "init"],
  { cwd: scratch },
);

const sidecar = new Sidecar({ cwd: scratch });
const dumps = new Map();
let sessionId = null;
let idleTurns = 0;
let permissionCount = 0;

function dump(key, value, limit = 2000) {
  if (dumps.has(key)) return;
  dumps.set(key, true);
  console.log(`\n<<<${key}>>>\n${JSON.stringify(value, null, 2).slice(0, limit)}`);
}

function record(payload) {
  const type = payload?.type;
  const p = payload?.properties ?? {};

  if (type === "permission.asked") {
    permissionCount += 1;
    console.log(`\n<<<PERMISSION.ASKED #${permissionCount}>>>`);
    console.log(JSON.stringify(payload, null, 2).slice(0, 1500));
    const req = p.permission ?? p;
    const id = req?.id ?? p.id;
    const sid = req?.sessionID ?? p.sessionID ?? sessionId;
    if (id && sid) {
      sidecar
        .request("POST", `/session/${sid}/permissions/${id}`, { response: "once" })
        .then((r) =>
          console.log(`[权限应答] ${id} -> ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`),
        )
        .catch((e) => console.log(`[权限应答失败] ${e.message}`));
    }
    return;
  }

  if (type === "todo.updated") dump("todo.updated", payload);
  if (type === "session.diff") {
    if (Array.isArray(p.diff) && p.diff.length) dump("session.diff(非空)", payload, 2500);
  }
  if (type === "session.error") dump("session.error", payload);
  if (type === "session.idle" && p.sessionID === sessionId) idleTurns += 1;
}

async function waitIdle(target, ms = 150000) {
  const deadline = Date.now() + ms;
  while (idleTurns < target && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
  }
  return idleTurns >= target;
}

(async () => {
  console.log("临时工作目录:", scratch);
  await sidecar.start();
  console.log("引擎:", sidecar.baseUrl);

  const stream = new EventStream({ getBaseUrl: () => sidecar.baseUrl, onEvent: record });
  stream.start();
  await new Promise((r) => setTimeout(r, 1200));

  for (const ep of ["/agent", "/command"]) {
    const r = await sidecar.request("GET", ep);
    const list = Array.isArray(r.data) ? r.data : [];
    console.log(`\n=== ${ep} 共 ${list.length} 项，字段: ${Object.keys(list[0] ?? {}).join(", ")}`);
    console.log("名称列表:", list.map((x) => x.name).join(", "));
  }

  const providers = await sidecar.request("GET", "/config/providers");
  const list = providers.data?.providers ?? [];
  const defaults = providers.data?.default ?? {};
  const picked =
    list.find((x) => x.id === "opencode-go" && defaults[x.id]) ??
    list.find((x) => defaults[x.id]);
  const model = picked && { providerID: picked.id, modelID: defaults[picked.id] };

  const created = await sidecar.request("POST", "/session", { title: "工具链路探针" });
  sessionId = created.data?.id;
  console.log("\n会话:", sessionId, "模型:", model && `${model.providerID}/${model.modelID}`);

  console.log("\n--- 第 1 轮：改文件 + 待办 ---");
  await sidecar.request("POST", `/session/${sessionId}/message`, {
    model,
    parts: [
      {
        type: "text",
        text: "在当前目录创建 hello.txt 内容为 你好世界，再把它改成 你好世界 v2。先建立待办清单再动手，最后汇报。",
      },
    ],
  });
  console.log("第 1 轮 idle:", await waitIdle(1));

  console.log("\n--- 第 2 轮：访问工作目录之外的文件，触发权限询问 ---");
  await sidecar.request("POST", `/session/${sessionId}/message`, {
    model,
    parts: [
      {
        type: "text",
        text: "读取 D:\\mimo code\\my-agent\\package.json 的前 5 行，告诉我里面的 name 字段。",
      },
    ],
  });
  console.log("第 2 轮 idle:", await waitIdle(2));

  // 从历史接口取最终态：事件里的 part 可能只见到 pending
  const history = await sidecar.request("GET", `/session/${sessionId}/message`);
  const msgs = history.data ?? [];
  const partTypes = new Map();
  const toolFinal = new Map();
  for (const m of msgs) {
    for (const part of m.parts ?? []) {
      partTypes.set(part.type, (partTypes.get(part.type) || 0) + 1);
      if (part.type === "tool" && part.state?.status && part.state.status !== "pending") {
        if (!toolFinal.has(part.tool)) toolFinal.set(part.tool, part);
      }
    }
  }
  console.log("\n=== 出现的 part 类型:", [...partTypes.entries()].map(([k, v]) => `${k}×${v}`).join(", "));
  for (const [tool, part] of toolFinal) {
    console.log(`\n<<<TOOL 最终态: ${tool}>>>`);
    console.log(JSON.stringify(part, null, 2).slice(0, 2500));
  }

  const todo = await sidecar.request("GET", `/session/${sessionId}/todo`);
  console.log(`\n=== todo: ${JSON.stringify(todo.data).slice(0, 600)}`);
  const diff = await sidecar.request("GET", `/session/${sessionId}/diff`);
  console.log(`=== diff: ${JSON.stringify(diff.data).slice(0, 1200)}`);

  console.log("\n出现的工具:", [...toolFinal.keys()].join(", ") || "(无)");
  console.log("权限请求次数:", permissionCount);

  stream.stop();
  sidecar.stop();
  try {
    fs.rmSync(scratch, { recursive: true, force: true });
    console.log("已清理临时目录");
  } catch {}
  process.exit(0);
})().catch((e) => {
  console.error("探针异常:", e);
  sidecar.stop();
  process.exit(1);
});
