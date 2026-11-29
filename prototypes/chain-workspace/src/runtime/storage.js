import { clone } from "../core/models";

const STORAGE_KEY = "chain-workspace:v1";
const SCHEMA_VERSION = 1;

function emptyDocument() {
  return { schemaVersion: SCHEMA_VERSION, chains: [], runs: [] };
}

function normalizeDocument(value) {
  if (!value || typeof value !== "object") throw new Error("链路数据不是有效对象");
  if (value.schemaVersion !== SCHEMA_VERSION) throw new Error(`不支持的链路数据版本: ${value.schemaVersion}`);
  if (!Array.isArray(value.chains) || !Array.isArray(value.runs)) throw new Error("链路数据缺少 chains 或 runs");
  return clone(value);
}

export class MemoryStorage {
  constructor(document = emptyDocument()) {
    this.document = normalizeDocument(document);
  }

  load() {
    return clone(this.document);
  }

  save(document) {
    this.document = normalizeDocument(document);
  }
}

export class LocalStorageStorage {
  constructor(storage, { key = STORAGE_KEY } = {}) {
    if (!storage || typeof storage.getItem !== "function" || typeof storage.setItem !== "function") {
      throw new Error("LocalStorageStorage 需要可用的 localStorage");
    }
    this.storage = storage;
    this.key = key;
  }

  load() {
    const raw = this.storage.getItem(this.key);
    if (!raw) return emptyDocument();
    try {
      return normalizeDocument(JSON.parse(raw));
    } catch (error) {
      const wrapped = new Error(`本地链路数据无法读取: ${error.message}`);
      wrapped.code = "CHAIN_STORAGE_CORRUPT";
      throw wrapped;
    }
  }

  save(document) {
    this.storage.setItem(this.key, JSON.stringify(normalizeDocument(document)));
  }
}

export function createEmptyDocument() {
  return emptyDocument();
}
