import { useId, useMemo, useState, type FormEvent } from "react";
import { AlertTriangle, ArrowRight, Check, ShieldAlert, ShieldCheck, X } from "lucide-react";
import { useChains } from "@/store/chain-store";
import { normalizePermissions, type ChainNode, type ChainNodeConfig, type ChainNodeRun } from "@/lib/chain-types";
import { cn } from "@/lib/utils";

function summarizeValue(value: unknown, limit = 180): string {
  if (value === undefined) return "暂无数据";
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    text = String(value);
  }
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > limit ? `${compact.slice(0, limit - 1)}…` : compact;
}

type FormField = NonNullable<ChainNodeConfig["fields"]>[number];
type FormConfig = ChainNodeConfig & {
  form?: { fields?: unknown; description?: string; title?: string; submitLabel?: string };
  risks?: unknown;
  risk?: string;
  requirePermission?: boolean;
};

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function normalizeFields(value: unknown): FormField[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) => {
    const field = record(item);
    if (!field || typeof field.name !== "string") return [];
    const type = ["text", "textarea", "number", "boolean", "select"].includes(String(field.type))
      ? field.type as FormField["type"]
      : "text";
    const options = Array.isArray(field.options)
      ? field.options.flatMap((option) => {
          const entry = record(option);
          return entry && typeof entry.value === "string"
            ? [{ label: typeof entry.label === "string" ? entry.label : entry.value, value: entry.value }]
            : [];
        })
      : undefined;
    return [{
      name: field.name,
      label: typeof field.label === "string" ? field.label : field.name || `字段 ${index + 1}`,
      type,
      required: field.required === true,
      description: typeof field.description === "string" ? field.description : undefined,
      defaultValue: field.defaultValue,
      options,
    }];
  });
}

function initialValue(field: FormField): unknown {
  if (field.defaultValue !== undefined) return field.defaultValue;
  if (field.type === "boolean") return false;
  return "";
}

interface HumanResponseFormProps {
  runId: string;
  node: ChainNode;
  nodeRun: ChainNodeRun;
}

export function HumanResponseForm({ runId, node, nodeRun }: HumanResponseFormProps) {
  const respondRun = useChains((state) => state.respondRun);
  const id = useId();
  const waiting = record(nodeRun.waiting);
  const waitingConfig = record(waiting?.config);
  const waitingForm = record(waiting?.form);
  const config = node.config as FormConfig;
  const formConfig = record(config.form);
  const fields = useMemo(() => {
    const candidates = [
      nodeRun.waiting?.fields,
      waitingConfig?.fields,
      waitingForm?.fields,
      formConfig?.fields,
      config.fields,
    ];
    return candidates.map(normalizeFields).find((items) => items.length > 0) ?? [];
  }, [config.fields, formConfig?.fields, nodeRun.waiting?.fields, waitingConfig?.fields, waitingForm?.fields]);
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    Object.fromEntries(fields.map((field) => [field.name, initialValue(field)])),
  );
  const [comment, setComment] = useState("");
  const [submitting, setSubmitting] = useState<"submit" | "approve" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isPermission = nodeRun.status === "waiting_permission"
    || waiting?.kind === "permission"
    || waiting?.type === "permission"
    || config.requirePermission === true
    || config.requireApproval === true;

  const risks = useMemo(() => {
    const items: string[] = [];
    const declared = waitingConfig?.risks ?? waitingConfig?.risk ?? config.risks ?? config.risk;
    if (Array.isArray(declared)) {
      items.push(...declared.filter((item): item is string => typeof item === "string"));
    } else if (typeof declared === "string" && declared.trim()) {
      items.push(declared);
    }
    const permissions = normalizePermissions(node.permissions);
    if (permissions.network) items.push("允许访问网络");
    if (permissions.environment) items.push("允许读取环境变量");
    if (permissions.fileRead) items.push("允许读取文件");
    if (permissions.fileWrite) items.push("允许写入文件");
    if (permissions.projectWrite) items.push("允许修改项目文件");
    if (permissions.mcp) items.push("允许调用 MCP / 外部工具");
    if (permissions.tools?.length) items.push(`可使用工具：${permissions.tools.join("、")}`);
    if (config.credentialRef) items.push(`使用凭证：${config.credentialRef}`);
    return [...new Set(items)];
  }, [config.credentialRef, config.risk, config.risks, node.permissions, waitingConfig?.risk, waitingConfig?.risks]);

  const setField = (name: string, value: unknown) => {
    setValues((current) => ({ ...current, [name]: value }));
    setError(null);
  };

  const submit = async (action: "submit" | "approve" | "reject") => {
    const missing = fields.find((field) => {
      if (!field.required) return false;
      const value = values[field.name];
      return value === undefined || value === null || (typeof value === "string" && !value.trim());
    });
    if (missing) {
      setError(`请填写“${missing.label}”。`);
      document.getElementById(`${id}-${missing.name}`)?.focus();
      return;
    }
    setSubmitting(action);
    setError(null);
    const approved = action === "approve";
    const response = isPermission
      ? {
          approved,
          decision: approved ? "approved" : "rejected",
          values,
          ...(comment.trim() ? { comment: comment.trim() } : {}),
        }
      : {
          ...values,
          ...(!fields.length && values.response !== undefined ? { response: values.response } : {}),
          ...(comment.trim() ? { comment: comment.trim() } : {}),
        };
    try {
      await respondRun(runId, node.id, response);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(null);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!isPermission) void submit("submit");
  };

  const title = nodeRun.waiting?.title
    || (typeof waitingForm?.title === "string" ? waitingForm.title : undefined)
    || (isPermission ? "等待权限确认" : node.type === "human" ? "等待人工处理" : "等待补充输入");
  const description = nodeRun.waiting?.description
    || (typeof waitingForm?.description === "string" ? waitingForm.description : undefined)
    || (typeof formConfig?.description === "string" ? formConfig.description : undefined)
    || config.instructions
    || "请核对输入并完成以下信息，提交后链路将继续运行。";
  const fieldsetDisabled = submitting !== null;
  const inputId = `${id}-input-summary`;

  return (
    <form onSubmit={handleSubmit} className="mt-3 rounded-md border border-amber-600/40 bg-amber-500/5 p-3" aria-label={title}>
      <div className="flex items-start gap-2">
        {isPermission
          ? <ShieldAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-300" />
          : <ArrowRight aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-brand" />}
        <div className="min-w-0">
          <h4 className="text-[12px] font-semibold">{title}</h4>
          <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{description}</p>
        </div>
      </div>

      <details className="mt-2 rounded border border-border bg-background/60">
        <summary className="cursor-pointer px-2 py-1.5 text-[10.5px] font-medium text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
          查看输入摘要
        </summary>
        <pre id={inputId} className="max-h-32 overflow-auto border-t border-border px-2 py-1.5 font-mono text-[10px] leading-relaxed whitespace-pre-wrap break-words">
          {summarizeValue(nodeRun.input, 2000)}
        </pre>
      </details>

      <fieldset disabled={fieldsetDisabled} className="mt-3 min-w-0 space-y-2.5">
        {fields.map((field) => {
          const fieldId = `${id}-${field.name}`;
          const descriptionId = field.description ? `${fieldId}-description` : undefined;
          const value = values[field.name];
          return (
            <div key={field.name}>
              <label htmlFor={fieldId} className="block text-[11px] font-medium">
                {field.label}{field.required ? <span aria-hidden="true" className="ml-0.5 text-destructive">*</span> : <span className="ml-1 font-normal text-muted-foreground">（可选）</span>}
              </label>
              {field.description && <p id={descriptionId} className="mt-0.5 text-[10px] leading-relaxed text-muted-foreground">{field.description}</p>}
              {field.type === "textarea" ? (
                <textarea
                  id={fieldId}
                  required={field.required}
                  aria-describedby={descriptionId}
                  value={typeof value === "string" ? value : String(value ?? "")}
                  onChange={(event) => setField(field.name, event.target.value)}
                  rows={3}
                  className="mt-1 w-full resize-y rounded-md border border-input bg-background px-2 py-1.5 text-[11.5px] outline-none focus:border-brand/60"
                />
              ) : field.type === "select" ? (
                <select
                  id={fieldId}
                  required={field.required}
                  aria-describedby={descriptionId}
                  value={typeof value === "string" ? value : ""}
                  onChange={(event) => setField(field.name, event.target.value)}
                  className="mt-1 h-8 w-full rounded-md border border-input bg-background px-2 text-[11.5px] outline-none focus:border-brand/60"
                >
                  <option value="">请选择</option>
                  {field.options?.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              ) : field.type === "boolean" ? (
                <label className="mt-1 flex items-center gap-2 text-[11.5px] font-normal">
                  <input
                    id={fieldId}
                    type="checkbox"
                    checked={value === true}
                    aria-describedby={descriptionId}
                    onChange={(event) => setField(field.name, event.target.checked)}
                    className="size-3.5 accent-[var(--brand)]"
                  />
                  是
                </label>
              ) : (
                <input
                  id={fieldId}
                  type={field.type === "number" ? "number" : "text"}
                  required={field.required}
                  aria-describedby={descriptionId}
                  value={typeof value === "number" || typeof value === "string" ? value : ""}
                  onChange={(event) => setField(field.name, field.type === "number" ? (event.target.value === "" ? "" : Number(event.target.value)) : event.target.value)}
                  className="mt-1 h-8 w-full rounded-md border border-input bg-background px-2 text-[11.5px] outline-none focus:border-brand/60"
                />
              )}
            </div>
          );
        })}
        {!fields.length && !isPermission && (
          <div>
            <label htmlFor={`${id}-response`} className="block text-[11px] font-medium">回复内容<span aria-hidden="true" className="ml-0.5 text-destructive">*</span></label>
            <textarea
              id={`${id}-response`}
              required
              rows={3}
              value={typeof values.response === "string" ? values.response : ""}
              onChange={(event) => setField("response", event.target.value)}
              placeholder="输入需要传递给下一个节点的内容"
              className="mt-1 w-full resize-y rounded-md border border-input bg-background px-2 py-1.5 text-[11.5px] outline-none focus:border-brand/60"
            />
          </div>
        )}
        <div>
          <label htmlFor={`${id}-comment`} className="block text-[11px] font-medium">补充说明<span className="ml-1 font-normal text-muted-foreground">（可选）</span></label>
          <textarea
            id={`${id}-comment`}
            rows={2}
            value={comment}
            onChange={(event) => setComment(event.target.value)}
            placeholder={isPermission ? "说明批准或拒绝的理由" : "补充给链路设计者或执行者的信息"}
            className="mt-1 w-full resize-y rounded-md border border-input bg-background px-2 py-1.5 text-[11.5px] outline-none focus:border-brand/60"
          />
        </div>
      </fieldset>

      <div className="mt-2 flex items-start gap-1.5 rounded border border-amber-600/30 bg-amber-500/5 px-2 py-1.5 text-[10px] leading-relaxed text-amber-800 dark:text-amber-300">
        <AlertTriangle aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
        <div>
          <span className="font-medium">权限与风险</span>
          {risks.length ? <ul className="mt-0.5 list-disc pl-4">{risks.map((risk) => <li key={risk}>{risk}</li>)}</ul> : <p className="mt-0.5">该节点未声明额外权限；提交前仍请核对输入内容。</p>}
        </div>
      </div>

      {error && <p role="alert" className="mt-2 text-[10.5px] leading-relaxed text-destructive">{error}</p>}
      <div className="mt-3 flex flex-wrap justify-end gap-2">
        {isPermission ? (
          <>
            <button
              type="button"
              disabled={fieldsetDisabled}
              onClick={() => void submit("reject")}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-destructive/40 px-3 text-[11px] font-medium text-destructive hover:bg-destructive/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-50"
            >
              <X aria-hidden="true" className="size-3.5" />{submitting === "reject" ? "正在拒绝…" : "拒绝"}
            </button>
            <button
              type="button"
              disabled={fieldsetDisabled}
              onClick={() => void submit("approve")}
              className={cn(
                "inline-flex h-8 items-center gap-1.5 rounded-md bg-brand px-3 text-[11px] font-medium text-brand-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-50",
                submitting === "approve" && "opacity-60",
              )}
            >
              <Check aria-hidden="true" className="size-3.5" />{submitting === "approve" ? "正在批准…" : "批准并继续"}
            </button>
          </>
        ) : (
          <button
            type="submit"
            disabled={fieldsetDisabled}
            className="inline-flex h-8 items-center gap-1.5 rounded-md bg-brand px-3 text-[11px] font-medium text-brand-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-50"
          >
            <ShieldCheck aria-hidden="true" className="size-3.5" />{submitting === "submit" ? "正在提交…" : "提交并继续"}
          </button>
        )}
      </div>
    </form>
  );
}
