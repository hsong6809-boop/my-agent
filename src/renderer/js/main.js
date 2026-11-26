(async function boot() {
  App.bindEls();
  App.state.meta = await App.api.meta();
  App.els.projectPath.textContent = App.state.meta?.projectDir || "";

  App.composer.init();
  App.els.modelSelect.onchange = (e) => App.models.select(e.target.value);

  if (!(await App.models.load())) {
    App.messages.showEmpty("模型列表加载失败，sidecar 可能没起来");
    return;
  }

  await App.sessions.load();
  if (App.state.sessions.length) await App.sessions.open(App.state.sessions[0].id);
  else App.messages.showEmpty("输入第一句话开始新会话");

  App.els.input.focus();
})();
