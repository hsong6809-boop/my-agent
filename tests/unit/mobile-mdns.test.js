const publishCalls = [];

const { MdnsAdvertiser, SERVICE_TYPE } = require("../../src/main/mobile/mdns-advertiser");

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

  it("无指纹时不携带 fp 字段", () => {
    const advertiser = fakeAdvertiser();
    advertiser.start({ port: 48216 });
    expect(publishCalls[0].txt).toMatchObject({ v: "2", scheme: "http" });
    expect(publishCalls[0].txt.fp).toBeUndefined();
    advertiser.stop();
  });
});
