App.sessions = {
  async load() {
    const r = await App.api.get("/session");
    if (!r.ok) return;
    const project = App.normPath(App.state.meta?.projectDir);
    App.state.sessions = (r.data || [])
      .filter((s) => !s.parentID && App.normPath(s.directory) === project)
      .sort((a, b) => (b.time?.updated || 0) - (a.time?.updated || 0));
    this.render();
  },

  render() {
    const box = App.els.sessionList;
    box.innerHTML = "";
    for (const session of App.state.sessions) {
      const item = App.h("div", "session" + (session.id === App.state.sessionId ? " active" : ""), session.title || "未命名会话");
      item.title = `${session.title || ""}\n${session.id}`;
      item.onclick = () => this.open(session.id);
      box.append(item);
    }
  },

  async open(id) {
    App.state.sessionId = id;
    this.render();

    const r = await App.api.get(`/session/${id}/message`);
    App.messages.clear();
    if (!r.ok) {
      App.messages.showEmpty(`历史加载失败（${r.status}）`);
      return;
    }
    const msgs = r.data || [];
    if (!msgs.length) App.messages.showEmpty("这个会话还没有消息");
    for (const msg of msgs) App.messages.append(App.messages.card(msg));
  },

  async create(title) {
    const r = await App.api.post("/session", { title });
    if (!r.ok) throw new Error(`创建会话失败（${r.status}）`);
    App.state.sessionId = r.data.id;
    await this.load();
    return App.state.sessionId;
  },

  reset() {
    App.state.sessionId = null;
    this.render();
    App.messages.showEmpty("输入第一句话开始新会话");
    App.els.input.focus();
  },
};
