const PROTOCOL_VERSION = 1;

const DEFAULT_EMBEDDING = Object.freeze({
  enabled: true,
  modelId: "Xenova/multilingual-e5-small",
  dimension: 384,
  allowRemoteModels: false,
});

const DEFAULT_RETRIEVAL = Object.freeze({
  topK: 8,
  minScore: 0.05,
  lexicalWeight: 0.65,
  vectorWeight: 0.35,
  candidateMultiplier: 4,
});

const SENSITIVITIES = new Set(["normal", "high", "secret"]);
const SCOPES = new Set(["user", "project", "agent"]);
const SOURCE_TYPES = new Set(["file", "url", "session", "memory", "manual"]);

module.exports = {
  PROTOCOL_VERSION,
  DEFAULT_EMBEDDING,
  DEFAULT_RETRIEVAL,
  SENSITIVITIES,
  SCOPES,
  SOURCE_TYPES,
};
