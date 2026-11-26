const DEFAULT_MODEL = "opencode-go/glm-5.3-flash";

const modelKey = (m) => `${m.providerID}/${m.modelID}`;

App.models = {
  async load() {
    const r = await App.api.get("/provider");
    if (!r.ok) return false;

    const connected = new Set(r.data.connected || []);
    const list = [];
    for (const provider of r.data.all || []) {
      if (!connected.has(provider.id)) continue;
      for (const [modelID, model] of Object.entries(provider.models || {})) {
        list.push({
          providerID: provider.id,
          providerName: provider.name || provider.id,
          modelID,
          modelName: model.name || modelID,
        });
      }
    }
    list.sort((a, b) => {
      if (a.providerID === "opencode-go" && b.providerID !== "opencode-go") return -1;
      if (b.providerID === "opencode-go" && a.providerID !== "opencode-go") return 1;
      return a.providerID.localeCompare(b.providerID);
    });
    App.state.models = list;

    const saved = localStorage.getItem(App.MODEL_STORAGE_KEY);
    App.state.model =
      list.find((m) => modelKey(m) === saved) ||
      list.find((m) => modelKey(m) === DEFAULT_MODEL) ||
      list.find((m) => m.providerID === "opencode-go") ||
      list[0] ||
      null;

    this.render();
    return true;
  },

  render() {
    const select = App.els.modelSelect;
    select.innerHTML = "";
    const groups = new Map();
    for (const m of App.state.models) {
      if (!groups.has(m.providerID)) groups.set(m.providerID, { name: m.providerName, items: [] });
      groups.get(m.providerID).items.push(m);
    }
    for (const group of groups.values()) {
      const optgroup = document.createElement("optgroup");
      optgroup.label = group.name;
      for (const m of group.items) {
        const option = document.createElement("option");
        option.value = modelKey(m);
        option.textContent = m.modelName;
        optgroup.append(option);
      }
      select.append(optgroup);
    }
    if (App.state.model) select.value = modelKey(App.state.model);
  },

  select(value) {
    const next = App.state.models.find((m) => modelKey(m) === value);
    if (!next) return;
    App.state.model = next;
    localStorage.setItem(App.MODEL_STORAGE_KEY, value);
  },
};
