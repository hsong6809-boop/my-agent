window.App = {
  state: {
    meta: null,
    models: [],
    model: null,
    sessions: [],
    sessionId: null,
    busy: false,
  },
  els: {},
};

App.MODEL_STORAGE_KEY = "myAgent.model";

App.h = function h(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

App.bindEls = function bindEls() {
  for (const id of ["titlebar", "projectPath", "modelSelect", "newSession", "sessionList", "messages", "input", "send"]) {
    App.els[id] = document.getElementById(id);
  }
};

App.normPath = function normPath(p) {
  return (p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
};

App.scrollToEnd = function scrollToEnd() {
  const box = App.els.messages;
  box.scrollTop = box.scrollHeight;
};
