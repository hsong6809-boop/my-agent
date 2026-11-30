const { AppError } = require("../lib/errors");

const objectSchema = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

function assertController(controller) {
  if (!controller) {
    throw new AppError("NATIVE_SERVICE_UNAVAILABLE", "内置浏览器不可用", { status: 503 });
  }
  return controller;
}

/**
 * 内置浏览器工具集。读页面 low risk 免审批；
 * 点击与输入是 high risk，由 registry 的 approve 回调逐次向用户确认。
 */
function registerBrowserTools(registry, controller) {
  if (!controller) return [];
  assertController(controller);

  const definitions = [
    {
      name: "browser_open",
      version: "1.0.0",
      description: "在内置浏览器中打开一个 http/https 网址，并等待页面加载完成",
      inputSchema: objectSchema(
        { url: { type: "string", minLength: 3, maxLength: 4096 } },
        ["url"],
      ),
      risk: "low",
      permissions: ["browser:read"],
      timeoutMs: 30_000,
      maxOutputBytes: 64 * 1024,
      handler: (args) => controller.open(args.url),
    },
    {
      name: "browser_snapshot",
      version: "1.0.0",
      description: "读取当前页面的可交互元素列表，每个元素带 ref，供 browser_click / browser_type 使用",
      inputSchema: objectSchema({}),
      risk: "low",
      permissions: ["browser:read"],
      timeoutMs: 20_000,
      maxOutputBytes: 256 * 1024,
      handler: () => controller.snapshot(),
    },
    {
      name: "browser_read_text",
      version: "1.0.0",
      description: "读取当前页面的纯文本内容",
      inputSchema: objectSchema({
        maxChars: { type: "integer", minimum: 200, maximum: 40000 },
      }),
      risk: "low",
      permissions: ["browser:read"],
      timeoutMs: 20_000,
      maxOutputBytes: 128 * 1024,
      handler: (args) => controller.readText(args.maxChars),
    },
    {
      name: "browser_click",
      version: "1.0.0",
      description: "点击页面上的元素（ref 来自 browser_snapshot）；每次调用都需要用户审批",
      inputSchema: objectSchema({ ref: { type: "string", pattern: "^e\\d{1,4}$" } }, ["ref"]),
      risk: "high",
      permissions: ["browser:control"],
      timeoutMs: 30_000,
      maxOutputBytes: 64 * 1024,
      authorize: async ({ args, context }) => {
        const approval = await controller.prepareToolApproval("browser_click", { ref: args.ref }, context);
        context.browserApprovalCallId = approval.callId;
        const approve = context.approve;
        if (typeof approve === "function") {
          context.approve = async (request) => {
            const approved = await approve({ ...request, ...approval });
            if (approved !== true) controller.cancelToolApproval(approval.callId);
            return approved;
          };
        }
        return true;
      },
      handler: (args, context) => controller.click(args.ref, context),
    },
    {
      name: "browser_type",
      version: "1.0.0",
      description: "向页面输入框写入文本（ref 来自 browser_snapshot）；每次调用都需要用户审批",
      inputSchema: objectSchema(
        {
          ref: { type: "string", pattern: "^e\\d{1,4}$" },
          text: { type: "string", maxLength: 4096 },
          submit: { type: "boolean" },
        },
        ["ref", "text"],
      ),
      risk: "high",
      permissions: ["browser:control"],
      timeoutMs: 30_000,
      maxOutputBytes: 64 * 1024,
      authorize: async ({ args, context }) => {
        const safeArgs = { ref: args.ref, text: args.text, submit: args.submit === true };
        const approval = await controller.prepareToolApproval("browser_type", safeArgs, context);
        context.browserApprovalCallId = approval.callId;
        const approve = context.approve;
        if (typeof approve === "function") {
          context.approve = async (request) => {
            const approved = await approve({ ...request, ...approval });
            if (approved !== true) controller.cancelToolApproval(approval.callId);
            return approved;
          };
        }
        return true;
      },
      handler: (args, context) => controller.type(args.ref, args.text, args.submit === true, context),
    },
    {
      name: "browser_back",
      version: "1.0.0",
      description: "浏览器后退一页",
      inputSchema: objectSchema({}),
      risk: "low",
      permissions: ["browser:read"],
      timeoutMs: 20_000,
      handler: () => controller.back(),
    },
    {
      name: "browser_forward",
      version: "1.0.0",
      description: "浏览器前进一页",
      inputSchema: objectSchema({}),
      risk: "low",
      permissions: ["browser:read"],
      timeoutMs: 20_000,
      handler: () => controller.forward(),
    },
    {
      name: "browser_close",
      version: "1.0.0",
      description: "关闭内置浏览器面板",
      inputSchema: objectSchema({}),
      risk: "low",
      permissions: ["browser:read"],
      timeoutMs: 10_000,
      handler: () => controller.close(),
    },
  ];

  registry.registerMany(definitions);
  return definitions.map(({ name }) => name);
}

module.exports = { registerBrowserTools };
