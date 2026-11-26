const el = (id) => document.getElementById(id);

const state = {
  meta: null,
  models: [],
  model: null,
  sessions: [],
  sessionId: null,
  busy: false,
};

function h(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function scrollToEnd() {
  const box = el("messages");
  box.scrollTop = box.scrollHeight;
}

function clearMessages() {
  el("messages").innerHTML = "";
}

function showEmpty(text) {
  clearMessages();
  el("messages").append(h("div", "empty", text));
}

function messageText(msg) {
  const parts = msg.parts || [];
  return parts
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("");
}

function toolLines(msg) {
  return (msg.parts || [])
    .filter((p) => p.type === "tool")
    .map((p) => {
      const name = p.tool || p.state?.title || p.state?.name || "tool";
      const status = p.state?.status || "";
      return status ? `${name} · ${status}` : name;
    });
}

function renderMessageCard(msg) {
  const info = msg.info || {};
  const role = info.role === "user" ? "user" : "assistant";
  const card = h("div", `msg ${role}`);
  const who = h("div", "who", role === "user" ? "你" : `${info.providerID || ""} / ${info.modelID || ""}`);
  card.append(who);

  const text = messageText(msg);
  if (text.trim()) card.append(h("div", "", text));

  for (const line of toolLines(msg)) {
    card.append(h("div", "who", `🔧 ${line}`));
  }

  if (!text.trim() && !toolLines(msg).length) {
    card.append(h("div", "who", info.time?.completed ? "（空回复）" : "（无文本内容）"));
  }
  return card;
}

function renderError(data) {
  const card = h("div", "msg error");
  let text = typeof data === "string" ? data : JSON.stringify(data);
  const apiErr = data?.info?.error?.data?.message || data?.info?.error?.name;
  if (apiErr) text = apiErr;
  card.textContent = text.slice(0, 1200);
  el("messages").append(card);
  scrollToEnd();
}

function renderModelSelect() {
  const sel = el("modelSelect");
  sel.innerHTML = "";
  const groups = new Map();
  for (const m of state.models) {
    if (!groups.has(m.providerID)) groups.set(m.providerID, { name: m.providerName, items: [] });
    groups.get(m.providerID).items.push(m);
  }
  for (const [pid, g] of groups) {
    const og = document.createElement("optgroup");
    og.label = g.name;
    for (const m of g.items) {
      const opt = document.createElement("option");
      opt.value = `${m.providerID}/${m.modelID}`;
      opt.textContent = m.modelName;
      og.append(opt);
    }
    sel.append(og);
  }
  if (state.model) sel.value = `${state.model.providerID}/${state.model.modelID}`;
}

function renderSessions() {
  const box = el("sessionList");
  box.innerHTML = "";
  for (const s of state.sessions) {
    const item = h("div", "session" + (s.id === state.sessionId ? " active" : ""), s.title || "未命名会话");
    item.title = `${s.title || ""}\n${s.id}`;
    item.onclick = () => openSession(s.id);
    box.append(item);
  }
}

async function loadModels() {
  const r = await window.agent.get("/provider");
  if (!r.ok) {
    showEmpty(`模型列表加载失败：${r.status}`);
    return;
  }
  const connected = new Set(r.data.connected || []);
  const list = [];
  for (const p of r.data.all || []) {
    if (!connected.has(p.id)) continue;
    for (const [mid, m] of Object.entries(p.models || {})) {
      list.push({
        providerID: p.id,
        providerName: p.name || p.id,
        modelID: mid,
        modelName: m.name || mid,
      });
    }
  }
  list.sort((a, b) => (a.providerID === "opencode-go" ? -1 : b.providerID === "opencode-go" ? 1 : a.providerID.localeCompare(b.providerID)));
  state.models = list;

  const saved = localStorage.getItem("myAgent.model");
  let picked = saved && list.find((m) => `${m.providerID}/${m.modelID}` === saved);
  if (!picked) picked = list.find((m) => m.providerID === "opencode-go" && m.modelID === "glm-5.3-flash");
  if (!picked) picked = list.find((m) => m.providerID === "opencode-go");
  state.model = picked || list[0] || null;
  renderModelSelect();
}

const normPath = (p) => (p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

async function loadSessions() {
  const r = await window.agent.get("/session");
  if (!r.ok) return;
  const project = normPath(state.meta?.projectDir);
  state.sessions = (r.data || []).filter((s) => !s.parentID && normPath(s.directory) === project);
  state.sessions.sort((a, b) => (b.time?.updated || 0) - (a.time?.updated || 0));
  renderSessions();
}

async function openSession(id) {
  state.sessionId = id;
  renderSessions();
  const r = await window.agent.get(`/session/${id}/message`);
  clearMessages();
  if (!r.ok) {
    showEmpty(`历史加载失败：${r.status}`);
    return;
  }
  const msgs = r.data || [];
  if (!msgs.length) showEmpty("这个会话还没有消息");
  for (const m of msgs) el("messages").append(renderMessageCard(m));
  scrollToEnd();
}

async function createSession(title) {
  const r = await window.agent.post("/session", { title });
  if (!r.ok) throw new Error(`创建会话失败 ${r.status}`);
  state.sessionId = r.data.id;
  await loadSessions();
  clearMessages();
  return state.sessionId;
}

async function send() {
  const input = el("input");
  const text = input.value.trim();
  if (!text || state.busy) return;
  if (!state.model) {
    showEmpty("没有可用模型，检查 opencode 的 provider 配置");
    return;
  }

  state.busy = true;
  el("send").disabled = true;
  input.value = "";

  const card = h("div", "msg user");
  card.append(h("div", "who", "你"), h("div", "", text));
  if (el("messages").querySelector(".empty")) el("messages").innerHTML = "";
  el("messages").append(card);
  scrollToEnd();

  try {
    if (!state.sessionId) await createSession(text.slice(0, 24));
    const r = await window.agent.post(`/session/${state.sessionId}/message`, {
      model: { providerID: state.model.providerID, modelID: state.model.modelID },
      parts: [{ type: "text", text }],
    });
    if (!r.ok || r.data?.info?.error) renderError(r.data);
    else el("messages").append(renderMessageCard(r.data));
    scrollToEnd();
    await loadSessions();
    renderSessions();
  } catch (err) {
    renderError(String(err));
  } finally {
    state.busy = false;
    el("send").disabled = false;
    input.focus();
  }
}

async function boot() {
  state.meta = await window.agent.meta();
  el("projectPath").textContent = state.meta?.projectDir || "";

  el("send").onclick = send;
  el("input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });
  el("newSession").onclick = async () => {
    state.sessionId = null;
    renderSessions();
    showEmpty("输入第一句话开始新会话");
    el("input").focus();
  };
  el("modelSelect").onchange = (e) => {
    const [pid, mid] = e.target.value.split("/");
    state.model = state.models.find((m) => m.providerID === pid && m.modelID === mid) || state.model;
    localStorage.setItem("myAgent.model", e.target.value);
  };

  await loadModels();
  await loadSessions();

  if (state.sessions.length) await openSession(state.sessions[0].id);
  else showEmpty("输入第一句话开始新会话");
  el("input").focus();
}

boot();
