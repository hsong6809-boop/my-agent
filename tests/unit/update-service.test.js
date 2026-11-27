const { EventEmitter } = require("events");
const { UpdateService } = require("../../src/main/update-service");

describe("UpdateService", () => {
  it("does not contact an update server without configuration", async () => {
    const service = new UpdateService({ config: {} });
    expect(await service.check()).toEqual({ ok: false, reason: "未配置更新源" });
  });

  it("checks, downloads and installs a configured update", async () => {
    const updater = new EventEmitter();
    updater.setFeedURL = () => {};
    updater.checkForUpdates = async () => {
      updater.emit("update-available", { version: "0.4.0" });
      return { updateInfo: { version: "0.4.0" } };
    };
    updater.downloadUpdate = async () => {};
    let installed = false;
    updater.quitAndInstall = () => { installed = true; };
    const service = new UpdateService({ config: { updateUrl: "https://updates.invalid/" }, updater });
    expect((await service.check()).ok).toBe(true);
    expect((await service.download()).ok).toBe(true);
    expect(service.install()).toEqual({ ok: true });
    expect(installed).toBe(true);
  });
});
