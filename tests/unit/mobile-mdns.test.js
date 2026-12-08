const publishCalls = [];

const { MdnsAdvertiser, isVirtualInterfaceName, SERVICE_TYPE } = require("../../src/main/mobile/mdns-advertiser");

function fakeAdvertiser() {
  return new MdnsAdvertiser({
    bonjourFactory: () => ({
      publish(options) {
        publishCalls.push(options);
        return { on: () => {}, stop: () => {} };
      },
      destroy() {},
    }),
  });
}

afterEach(() => {
  publishCalls.length = 0;
});

describe("MdnsAdvertiser TXT 记录", () => {
  it("v2 TXT 携带 scheme 与证书指纹", () => {
    const advertiser = fakeAdvertiser();
    advertiser.start({ port: 48215, scheme: "https", fingerprint: "fp_base64url" });
    expect(advertiser.active).toBe(true);
    expect(publishCalls).toHaveLength(1);
    const { type, port, txt } = publishCalls[0];
    expect(type).toBe(SERVICE_TYPE);
    expect(port).toBe(48215);
    expect(txt).toMatchObject({ v: "2", scheme: "https", fp: "fp_base64url" });
    expect(typeof txt.id).toBe("string");
    expect(typeof txt.host).toBe("string");
    advertiser.stop();
    expect(advertiser.active).toBe(false);
  });

  it("配置远程地址时 TXT 携带 altHost/altPort", () => {
    const advertiser = fakeAdvertiser();
    advertiser.start({ port: 48217, scheme: "https", fingerprint: "fp", remoteHost: "100.101.102.103", remotePort: 48217 });
    expect(publishCalls[0].txt).toMatchObject({
      altHost: "100.101.102.103",
      altPort: "48217",
    });
    advertiser.stop();
  });

  it("无指纹时不携带 fp 字段", () => {
    const advertiser = fakeAdvertiser();
    advertiser.start({ port: 48216 });
    expect(publishCalls[0].txt).toMatchObject({ v: "2", scheme: "http" });
    expect(publishCalls[0].txt.fp).toBeUndefined();
    advertiser.stop();
  });
});

describe("首选局域网地址", () => {
  it("识别常见虚拟网卡", () => {
    for (const name of ["vEthernet (WSL)", "VMware Network Adapter VMnet8", "VirtualBox Host-Only", "Tailscale", "WireGuard", "TAP-Windows Adapter"]) {
      expect(isVirtualInterfaceName(name), name).toBe(true);
    }
  });

  it("不把物理网卡误判为虚拟网卡", () => {
    for (const name of ["WLAN", "Ethernet", "以太网", "Wi-Fi", "en0", "eth0"]) {
      expect(isVirtualInterfaceName(name), name).toBe(false);
    }
  });
});
