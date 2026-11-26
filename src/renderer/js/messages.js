App.messages = {
  clear() {
    App.els.messages.innerHTML = "";
  },

  append(node) {
    App.els.messages.append(node);
    App.scrollToEnd();
  },

  showEmpty(text) {
    this.clear();
    App.els.messages.append(App.h("div", "empty", text));
  },

  card(msg) {
    const info = msg.info || {};
    const role = info.role === "user" ? "user" : "assistant";
    const card = App.h("div", `msg ${role}`);
    const model = [info.providerID, info.modelID].filter(Boolean).join(" / ");
    card.append(App.h("div", "who", role === "user" ? "你" : model || "assistant"));

    const text = (msg.parts || [])
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("");
    const reasoning = (msg.parts || [])
      .filter((p) => p.type === "reasoning")
      .map((p) => p.text)
      .join("");
    const tools = (msg.parts || [])
      .filter((p) => p.type === "tool")
      .map((p) => `${p.tool || "tool"} · ${p.state?.status || ""}`.trim());

    if (reasoning.trim()) card.append(App.h("div", "who", `思考：${reasoning.trim().slice(0, 400)}`));
    if (text.trim()) card.append(App.h("div", "", text));
    for (const line of tools) card.append(App.h("div", "who", `🔧 ${line}`));

    if (!text.trim() && !reasoning.trim() && !tools.length) {
      card.append(App.h("div", "who", info.time?.completed ? "（模型没有返回内容）" : "（进行中）"));
    }
    return card;
  },

  error(data) {
    const err = data?.info?.error;
    const message =
      typeof data === "string"
        ? data
        : err?.data?.message || err?.name || JSON.stringify(data).slice(0, 800);
    const card = App.h("div", "msg error", message.slice(0, 1200));
    this.append(card);
  },
};
