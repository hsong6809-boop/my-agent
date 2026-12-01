/* global describe, it, expect */
const {
  validateEngineRequest,
  validateProjectId,
  validateProjectOpen,
  validateProjectPatch,
  validateMarkSession,
  validateExport,
  isTrustedSender,
} = require("../../src/main/validation");

const sessionId = "ses_123";
const projectId = "prj_0123456789ab";

describe("reliability IPC validation", () => {
  it("accepts the renderer endpoint shapes", () => {
    expect(validateEngineRequest({ method: "GET", path: "/config/providers" }).route.name).toBe("providers");
    expect(validateEngineRequest({ method: "GET", path: "/find/file?query=src%2Fapp" }).params.query).toBe("src/app");
    expect(validateEngineRequest({ method: "POST", path: `/session/${sessionId}/message`, body: {
      model: { providerID: "opencode-go", modelID: "glm" },
      parts: [{ type: "text", text: "hello" }],
      tools: { read: true, bash: false },
    } }).params.sessionId).toBe(sessionId);
    expect(() => validateEngineRequest({ method: "POST", path: `/session/${sessionId}/message`, body: {
      model: { providerID: "p", modelID: "m" },
      parts: [{ type: "text", text: "hello" }],
      tools: { bash: "yes" },
    } })).toThrow(/tools/);
    expect(validateEngineRequest({ method: "POST", path: `/session/${sessionId}/permissions/per_1`, body: { response: "once" } }).params.permissionId).toBe("per_1");
    expect(validateEngineRequest({ method: "POST", path: `/session/${sessionId}/message`, body: {
      model: { providerID: "opencode-go", modelID: "glm" },
      parts: [{ type: "text", text: "line one\nline two" }],
    } }).body.parts[0].text).toContain("\n");
  });

  it("allows multiline message text without relaxing other strings", () => {
    const text = "first line\r\nsecond\tcolumn\nthird";
    const request = { method: "POST", path: `/session/${sessionId}/message`, body: {
      model: { providerID: "p", modelID: "m" },
      parts: [{ type: "text", text }],
    } };
    expect(validateEngineRequest(request).body.parts[0].text).toBe(text);
    expect(validateEngineRequest({ ...request, body: { ...request.body, parts: [{ type: "text", text: "x".repeat(200000) }] } }).body.parts[0].text)
      .toHaveLength(200000);
    expect(() => validateEngineRequest({ ...request, body: { ...request.body, agent: "build\nother" } })).toThrow(/控制字符/);
    for (const dangerous of ["\0", "\u0001", "\u000b", "\u001f", "\u007f", "\u0085"]) {
      expect(() => validateEngineRequest({ ...request, body: { ...request.body, parts: [{ type: "text", text: `before${dangerous}after` }] } }))
        .toThrow(/控制字符/);
    }
    expect(() => validateEngineRequest({ ...request, body: { ...request.body, parts: [{ type: "text", text: "x".repeat(200001) }] } }))
      .toThrow(/200000/);
  });

  it("rejects arbitrary endpoints, methods, encoded traversal and invalid IDs", () => {
    for (const input of [
      { method: "GET", path: "/anything" },
      { method: "PUT", path: "/session" },
      { method: "GET", path: "/session/../config/providers" },
      { method: "GET", path: "/session/%2e%2e/config/providers" },
      { method: "GET", path: `http://127.0.0.1:${sessionId}` },
      { method: "GET", path: "/session/bad.id" },
      { method: "POST", path: "/session", body: new Date() },
    ]) {
      expect(() => validateEngineRequest(input)).toThrow();
    }
  });

  it("enforces body and attachment limits before engine access", () => {
    expect(() => validateEngineRequest({ method: "POST", path: "/session", body: { title: "x".repeat(200) } }, {
      maxBodyBytes: 32,
      maxAttachmentBytes: 1024,
      maxExportBytes: 1024,
    })).toThrow(/请求体超过/);
    expect(() => validateEngineRequest({ method: "POST", path: `/session/${sessionId}/message`, body: {
      model: { providerID: "p", modelID: "m" },
      parts: [{ type: "file", mime: "image/png", filename: "x.png", url: "https://example.com/x.png" }],
    } })).toThrow(/data URL/);
    expect(() => validateEngineRequest({ method: "POST", path: `/session/${sessionId}/message`, body: {
      model: { providerID: "p", modelID: "m" },
      parts: [{ type: "file", mime: "image/png", filename: "x.png", url: `data:image/png;base64,${"A".repeat(1400)}` }],
    } }, { maxBodyBytes: 4096, maxAttachmentBytes: 512, maxExportBytes: 1024 })).toThrow(/附件超过/);
  });

  it("validates project, export and session ownership payloads", () => {
    expect(validateProjectId(projectId)).toBe(projectId);
    expect(validateProjectOpen(process.cwd())).toBe(process.cwd());
    expect(validateProjectPatch({ name: "demo", pinned: true })).toEqual({ name: "demo", pinned: true });
    expect(validateMarkSession({ id: projectId, sessionId: null })).toEqual({ id: projectId, sessionId: null });
    expect(validateExport({ filename: "session.json", content: "{\n  \"ok\": true\n}\n" }).content).toContain("\n");
    expect(() => validateExport({ filename: "../session.json", content: "{}" })).toThrow();
    expect(() => validateExport({ filename: "session.json", content: "x".repeat(6 * 1024 * 1024) })).toThrow(/导出内容超过/);
    expect(() => validateProjectPatch({ path: "C:\\other" })).toThrow();
  });

  it("accepts only the current main frame with the exact origin", () => {
    const mainFrame = { frameTreeNodeId: 1, url: "app://bundle/index.html" };
    const win = { webContents: { mainFrame } };
    expect(isTrustedSender({ senderFrame: mainFrame }, win)).toBe(true);
    expect(isTrustedSender({ senderFrame: { ...mainFrame } }, win)).toBe(true);
    expect(isTrustedSender({ senderFrame: { frameTreeNodeId: 2, url: "app://bundle/index.html" } }, win)).toBe(false);
    expect(isTrustedSender({ senderFrame: { ...mainFrame, url: "app://bundle.evil/index.html" } }, win)).toBe(false);
    expect(isTrustedSender({ senderFrame: { ...mainFrame, url: "http://127.0.0.1:5173.evil/index.html" } }, win, true)).toBe(false);
    expect(isTrustedSender({ senderFrame: { ...mainFrame, url: "http://127.0.0.1:5173/index.html" } }, win, true)).toBe(true);
  });
});
