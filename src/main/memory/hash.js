const crypto = require("node:crypto");

function normalizeText(content) {
  return String(content ?? "").replace(/\r\n?/g, "\n").trim();
}

function hashContent(content) {
  return crypto.createHash("sha256").update(normalizeText(content), "utf8").digest("hex");
}

function hashScope(scope) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([
      scope.ownerId,
      scope.tenantId,
      scope.scope,
      scope.projectId ?? null,
      scope.agentId ?? null,
    ]))
    .digest("hex");
}

function chunkText(content, { chunkSize = 1200, overlap = 200 } = {}) {
  const text = String(content ?? "").replace(/\r\n?/g, "\n");
  if (!text.length) return [];
  if (!Number.isInteger(chunkSize) || chunkSize < 32) {
    throw new RangeError("chunkSize 必须是大于等于 32 的整数");
  }
  if (!Number.isInteger(overlap) || overlap < 0 || overlap >= chunkSize) {
    throw new RangeError("overlap 必须满足 0 <= overlap < chunkSize");
  }

  const chunks = [];
  let start = 0;
  let ordinal = 0;
  while (start < text.length) {
    let end = Math.min(start + chunkSize, text.length);
    if (end < text.length) {
      const boundary = text.lastIndexOf("\n", end);
      if (boundary > start + Math.floor(chunkSize / 2)) end = boundary;
    }
    const value = text.slice(start, end);
    chunks.push({
      ordinal,
      content: value,
      startOffset: start,
      endOffset: end,
      contentHash: hashContent(value),
    });
    ordinal += 1;
    if (end === text.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks;
}

module.exports = { normalizeText, hashContent, hashScope, chunkText };
