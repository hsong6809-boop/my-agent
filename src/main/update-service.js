class UpdateService {
  /**
   * @param {{ config?: { updateUrl?: string }, logger?: import("./lib/logger").LoggerLike, updater?: * }} [options]
   */
  constructor({ config, logger, updater } = {}) {
    this.config = config;
    this.logger = logger;
    this.updater = updater;
    this.status = { state: "idle", version: null, error: null };
    this.configured = false;
    this.url = null;
  }

  getUpdater() {
    if (this.updater) return this.updater;
    const { autoUpdater } = require("electron-updater");
    this.updater = autoUpdater;
    return this.updater;
  }

  configure() {
    const url = this.config?.updateUrl || process.env.MY_AGENT_UPDATE_URL;
    if (!url) return { ok: false, reason: "未配置更新源" };
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, reason: "更新源 URL 不合法" };
    }
    if (parsed.protocol !== "https:") return { ok: false, reason: "更新源必须使用 HTTPS" };
    if (this.configured && this.url === url) return { ok: true };
    this.configured = false;
    this.url = url;
    const updater = this.getUpdater();
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.setFeedURL({ provider: "generic", url });
    updater.on("update-available", (info) => {
      this.status = { state: "available", version: info.version, error: null };
      this.logger?.info("update available", { version: info.version });
    });
    updater.on("update-not-available", () => {
      this.status = { state: "current", version: null, error: null };
    });
    updater.on("error", (err) => {
      this.status = { state: "error", version: null, error: String(err?.message ?? err) };
      this.logger?.error("update failed", { error: this.status.error });
    });
    this.configured = true;
    return { ok: true };
  }

  async check() {
    const configured = this.configure();
    if (!configured.ok) return configured;
    this.status = { ...this.status, state: "checking", error: null };
    try {
      const result = await this.getUpdater().checkForUpdates();
      return { ok: true, status: this.status, info: result?.updateInfo };
    } catch (err) {
      this.status = { state: "error", version: null, error: String(err?.message ?? err) };
      return { ok: false, error: this.status.error };
    }
  }

  async download() {
    if (this.status.state !== "available") return { ok: false, error: "没有可下载更新" };
    this.status = { ...this.status, state: "downloading" };
    try {
      await this.getUpdater().downloadUpdate();
      this.status = { ...this.status, state: "downloaded" };
      return { ok: true, status: this.status };
    } catch (err) {
      this.status = { state: "error", version: this.status.version, error: String(err?.message ?? err) };
      return { ok: false, error: this.status.error };
    }
  }

  install() {
    if (this.status.state !== "downloaded") return { ok: false, error: "更新尚未下载" };
    this.getUpdater().quitAndInstall();
    return { ok: true };
  }
}

module.exports = { UpdateService };
