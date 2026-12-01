const path = require("path");
const { resolveAppAssetPath } = require("../../src/main/app-asset-path");

describe("app asset path containment", () => {
  const root = path.resolve("test-bundle");

  it.each(["/", "/assets/main.js", "assets\\main.js"]) ("resolves contained path %s", (pathname) => {
    const resolved = resolveAppAssetPath(root, pathname);
    expect(path.relative(root, resolved).startsWith("..")).toBe(false);
  });

  it.each(["/%2e%2e/secret", "/..%2fsecret", "/%00", "/%E0%A4%A"]) ("rejects malformed or escaping path %s", (pathname) => {
    expect(resolveAppAssetPath(root, pathname)).toBeNull();
  });
});
