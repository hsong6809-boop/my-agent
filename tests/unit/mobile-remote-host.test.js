const { normalizeRemoteHost } = require("../../src/main/mobile/remote-host");

describe("远程 / 组网地址校验", () => {
  it("空值表示未配置", () => {
    expect(normalizeRemoteHost(undefined)).toBe("");
    expect(normalizeRemoteHost(null)).toBe("");
    expect(normalizeRemoteHost("   ")).toBe("");
  });

  it("接受 IPv4 与 DNS 名，并去除首尾空白", () => {
    expect(normalizeRemoteHost(" 100.101.102.103 ")).toBe("100.101.102.103");
    expect(normalizeRemoteHost("my-pc.tail1234.ts.net")).toBe("my-pc.tail1234.ts.net");
  });

  it("拒绝非法地址", () => {
    expect(normalizeRemoteHost("bad host")).toBeNull();
    expect(normalizeRemoteHost("http://example.com")).toBeNull();
    expect(normalizeRemoteHost("999.1.1.1")).toBeNull();
    expect(normalizeRemoteHost("-leading.dash")).toBeNull();
    expect(normalizeRemoteHost("a".repeat(300))).toBeNull();
  });
});
