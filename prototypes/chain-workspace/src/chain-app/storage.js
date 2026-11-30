const STORAGE_KEY = "chain-mode:v1";

function emptyDocument() {
  return { schemaVersion: 1, assets: [], drafts: [], versions: [], runs: [], updatedAt: new Date().toISOString() };
}

function normalizeDocument(value) {
  if (!value || typeof value !== "object") throw new Error("链路数据不是有效对象");
  if (value.schemaVersion !== 1) throw new Error(`不支持的链路数据版本: ${value.schemaVersion}`);
  for (const key of ["assets", "drafts", "versions", "runs"]) {
    if (!Array.isArray(value[key])) throw new Error(`链路数据缺少 ${key}`);
  }
  return value;
}

export function createBrowserStorage() {
  return {
    load() {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return emptyDocument();
      try {
        return normalizeDocument(JSON.parse(raw));
      } catch (error) {
        const wrapped = new Error(`本地链路数据无法读取: ${error.message}`);
        wrapped.code = "CHAIN_MODE_STORAGE_CORRUPT";
        throw wrapped;
      }
    },
    save(document) {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(normalizeDocument(document)));
    },
  };
}

export function getParentBridge() {
  try {
    return window.parent?.agent ?? window.agent ?? null;
  } catch {
    return null;
  }
}
