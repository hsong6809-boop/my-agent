App.composer = {
  init() {
    App.els.send.onclick = () => this.send();
    App.els.newSession.onclick = () => App.sessions.reset();
    App.els.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        this.send();
      }
    });
  },

  async send() {
    const input = App.els.input;
    const text = input.value.trim();
    if (!text || App.state.busy) return;
    if (!App.state.model) {
      App.messages.showEmpty("没有可用模型，检查 opencode 的 provider 配置");
      return;
    }

    App.state.busy = true;
    App.els.send.disabled = true;
    input.value = "";

    if (App.els.messages.querySelector(".empty")) App.messages.clear();
    const bubble = App.h("div", "msg user");
    bubble.append(App.h("div", "who", "你"), App.h("div", "", text));
    App.messages.append(bubble);

    try {
      if (!App.state.sessionId) await App.sessions.create(text.slice(0, 24));
      const r = await App.api.post(`/session/${App.state.sessionId}/message`, {
        model: { providerID: App.state.model.providerID, modelID: App.state.model.modelID },
        parts: [{ type: "text", text }],
      });
      if (!r.ok || r.data?.info?.error) App.messages.error(r.data);
      else App.messages.append(App.messages.card(r.data));
      await App.sessions.load();
    } catch (err) {
      App.messages.error(String(err));
    } finally {
      App.state.busy = false;
      App.els.send.disabled = false;
      input.focus();
    }
  },
};
