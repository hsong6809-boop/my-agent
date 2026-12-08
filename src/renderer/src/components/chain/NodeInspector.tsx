import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  AlertCircle,
  CheckCircle2,
  Clock3,
  Save,
  X,
} from "lucide-react";
import { useChains } from "@/store/chain-store";
import { useApp } from "@/store/app-store";
import {
  CHAIN_NODE_LABELS,
  normalizePermissions,
  type ChainDraft,
  type ChainNode,
  type ChainNodeConfig,
  type ChainPermissions,
} from "@/lib/chain-types";
import { cn } from "@/lib/utils";
import { ChainNodeIcon } from "./chain-ui";

const INPUT_CLASS = "mt-1 h-9 w-full rounded-md border border-input bg-background px-2.5 text-caption text-foreground outline-none focus:border-brand/60";
const TEXTAREA_CLASS = "mt-1 w-full resize-y rounded-md border border-input bg-background px-2.5 py-2 text-caption leading-relaxed text-foreground outline-none focus:border-brand/60";
const MONO_CLASS = "mt-1 w-full resize-y rounded-md border border-input bg-background px-2.5 py-2 font-mono text-caption leading-relaxed text-foreground outline-none focus:border-brand/60";

type SaveState = "idle" | "unsaved" | "saving" | "saved" | "error";

interface NodeInspectorProps {
  draft: ChainDraft;
  node: ChainNode;
  onClose?: () => void;
}

function FormSection({
  title,
  description,
  children,
  defaultOpen = true,
}: {
  title: string;
  description?: string;
  children: ReactNode;
  defaultOpen?: boolean;
}) {
  return (
    <details open={defaultOpen} className="border-b border-border">
      <summary className="cursor-pointer list-none px-4 py-3 text-caption font-semibold marker:hidden">
        <span className="flex items-center justify-between gap-2">
          <span>{title}</span>
          <span className="text-meta font-normal text-muted-foreground">收起 / 展开</span>
        </span>
      </summary>
      <div className="space-y-3 px-4 pt-1 pb-4">
        {description && <p className="text-meta leading-relaxed text-muted-foreground">{description}</p>}
        {children}
      </div>
    </details>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block text-meta font-medium text-muted-foreground">
      <span>{label}</span>
      {children}
      {hint && <span className="mt-1 block text-meta leading-relaxed font-normal text-muted-foreground">{hint}</span>}
    </label>
  );
}

function CheckRow({
  checked,
  onChange,
  label,
  description,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  description?: string;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border bg-background p-2.5">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="mt-0.5 size-3.5 accent-[var(--brand)]"
      />
      <span className="min-w-0 flex-1">
        <span className="block text-caption font-medium text-foreground">{label}</span>
        {description && <span className="mt-0.5 block text-meta leading-relaxed text-muted-foreground">{description}</span>}
      </span>
    </label>
  );
}

function JsonField({
  label,
  value,
  onChange,
  rows = 5,
  hint,
}: {
  label: string;
  value: unknown;
  onChange: (value: unknown) => void;
  rows?: number;
  hint?: string;
}) {
  const serialized = JSON.stringify(value ?? {}, null, 2);
  const [text, setText] = useState(serialized);
  const [invalid, setInvalid] = useState(false);

  useEffect(() => {
    setText(serialized);
    setInvalid(false);
  }, [serialized]);

  return (
    <Field label={label} hint={hint}>
      <textarea
        value={text}
        rows={rows}
        spellCheck={false}
        aria-invalid={invalid}
        onChange={(event) => {
          const next = event.target.value;
          setText(next);
          try {
            onChange(JSON.parse(next));
            setInvalid(false);
          } catch {
            setInvalid(true);
          }
        }}
        className={cn(MONO_CLASS, invalid && "border-destructive/60")}
      />
      {invalid && <span className="mt-1 block text-meta font-normal text-destructive">请输入有效 JSON，当前内容尚未保存。</span>}
    </Field>
  );
}

function ListField({
  label,
  values,
  onChange,
  placeholder,
  hint,
}: {
  label: string;
  values: string[];
  onChange: (values: string[]) => void;
  placeholder?: string;
  hint?: string;
}) {
  const serialized = values.join("\n");
  const [text, setText] = useState(serialized);

  useEffect(() => {
    setText(serialized);
  }, [serialized]);

  return (
    <Field label={label} hint={hint}>
      <textarea
        value={text}
        rows={Math.max(2, Math.min(6, values.length + 1))}
        placeholder={placeholder}
        onChange={(event) => {
          const next = event.target.value;
          setText(next);
          onChange(next.split("\n").map((item) => item.trim()).filter(Boolean));
        }}
        className={TEXTAREA_CLASS}
      />
    </Field>
  );
}

function PermissionsEditor({
  permissions,
  onChange,
}: {
  permissions: ChainPermissions;
  onChange: (permissions: ChainPermissions) => void;
}) {
  const toggles: Array<{ key: Exclude<keyof ChainPermissions, "tools">; label: string; description: string }> = [
    { key: "network", label: "网络访问", description: "允许节点发起外部网络请求。" },
    { key: "environment", label: "读取环境变量", description: "允许访问进程环境变量，可能暴露敏感信息。" },
    { key: "fileRead", label: "读取文件", description: "允许读取明确授权的文件路径。" },
    { key: "fileWrite", label: "写入文件", description: "允许修改文件，固定前需确认影响范围。" },
    { key: "projectWrite", label: "写入项目", description: "允许修改当前项目，属于高风险权限。" },
    { key: "mcp", label: "调用 MCP / 外部工具", description: "允许调用 MCP 或外部工具，执行前仍需审批。" },
  ];
  return (
    <div className="space-y-2">
      {toggles.map((toggle) => (
        <CheckRow
          key={toggle.key}
          checked={permissions[toggle.key] ?? false}
          onChange={(checked) => onChange({ ...permissions, [toggle.key]: checked })}
          label={toggle.label}
          description={toggle.description}
        />
      ))}
      <ListField
        label="允许的工具"
        values={permissions.tools ?? []}
        onChange={(tools) => onChange({ ...permissions, tools })}
        placeholder={"每行一个工具名"}
        hint="留空表示不额外授权工具。权限变更会立即保存并校验。"
      />
    </div>
  );
}

function FieldsEditor({
  fields,
  onChange,
}: {
  fields: NonNullable<ChainNodeConfig["fields"]>;
  onChange: (fields: NonNullable<ChainNodeConfig["fields"]>) => void;
}) {
  const update = (index: number, patch: Partial<NonNullable<ChainNodeConfig["fields"]>[number]>) => {
    onChange(fields.map((field, fieldIndex) => fieldIndex === index ? { ...field, ...patch } : field));
  };
  return (
    <fieldset className="space-y-3">
      <legend className="text-meta font-medium text-muted-foreground">表单字段</legend>
      {fields.map((field, index) => (
        <div key={`${field.name}-${index}`} className="space-y-2 rounded-md border border-border bg-background p-2.5">
          <div className="grid grid-cols-2 gap-2">
            <Field label="字段名">
              <input value={field.name} onChange={(event) => update(index, { name: event.target.value })} className={INPUT_CLASS} />
            </Field>
            <Field label="显示名称">
              <input value={field.label} onChange={(event) => update(index, { label: event.target.value })} className={INPUT_CLASS} />
            </Field>
          </div>
          <div className="grid grid-cols-[1fr_auto] items-end gap-2">
            <Field label="字段类型">
              <select value={field.type} onChange={(event) => update(index, { type: event.target.value as NonNullable<ChainNodeConfig["fields"]>[number]["type"] })} className={INPUT_CLASS}>
                <option value="text">单行文本</option>
                <option value="textarea">多行文本</option>
                <option value="number">数字</option>
                <option value="boolean">布尔值</option>
                <option value="select">单选</option>
              </select>
            </Field>
            <label className="flex h-9 items-center gap-1.5 text-meta text-muted-foreground">
              <input type="checkbox" checked={field.required ?? false} onChange={(event) => update(index, { required: event.target.checked })} className="size-3.5 accent-[var(--brand)]" />必填
            </label>
          </div>
          <Field label="字段说明">
            <input value={field.description ?? ""} onChange={(event) => update(index, { description: event.target.value })} className={INPUT_CLASS} />
          </Field>
          <Field label="默认值">
            <input
              value={field.defaultValue === undefined ? "" : typeof field.defaultValue === "string" ? field.defaultValue : JSON.stringify(field.defaultValue)}
              onChange={(event) => update(index, { defaultValue: event.target.value })}
              className={INPUT_CLASS}
            />
          </Field>
          {field.type === "select" && (
            <Field label="选项" hint="每行一个，格式为“显示名称=值”。">
              <textarea
                value={(field.options ?? []).map((option) => `${option.label}=${option.value}`).join("\n")}
                rows={3}
                onChange={(event) => update(index, {
                  options: event.target.value.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => {
                    const separator = line.indexOf("=");
                    return separator < 0
                      ? { label: line, value: line }
                      : { label: line.slice(0, separator), value: line.slice(separator + 1) };
                  }),
                })}
                className={TEXTAREA_CLASS}
              />
            </Field>
          )}
          <button
            type="button"
            onClick={() => onChange(fields.filter((_, fieldIndex) => fieldIndex !== index))}
            className="text-meta text-destructive hover:underline focus-visible:outline-2 focus-visible:outline-brand"
          >
            移除字段
          </button>
        </div>
      ))}
      <button
        type="button"
        onClick={() => onChange([...fields, { name: `field${fields.length + 1}`, label: `字段 ${fields.length + 1}`, type: "text", required: false }])}
        className="w-full rounded-md border border-dashed border-border py-2 text-meta text-muted-foreground hover:border-brand/40 hover:text-brand focus-visible:outline-2 focus-visible:outline-brand"
      >
        添加字段
      </button>
    </fieldset>
  );
}

// 架构师给出的定义可能把权限写成 string[]；表单只处理对象形式，进入时统一转换并回写成对象。
function nodeSnapshot(node: ChainNode): ChainNode {
  const snapshot = structuredClone(node);
  snapshot.permissions = normalizePermissions(node.permissions);
  return snapshot;
}

export function NodeInspector({ draft, node, onClose }: NodeInspectorProps) {
  const updateDefinition = useChains((state) => state.updateDefinition);
  const validateDraft = useChains((state) => state.validateDraft);
  const experts = useApp((state) => state.experts);
  const agents = useApp((state) => state.agents);
  const [form, setForm] = useState<ChainNode>(() => nodeSnapshot(node));
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [error, setError] = useState<string | null>(null);
  const formRef = useRef(form);
  const draftRef = useRef(draft);
  const dirtyRef = useRef(false);
  const mountedRef = useRef(true);
  const saveTimerRef = useRef<number | null>(null);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const submittedRef = useRef<string | null>(null);
  const validatedRef = useRef<string | null>(null);
  const persistRef = useRef<(snapshot: ChainNode, validateNow: boolean) => Promise<void>>(async () => {});

  formRef.current = form;
  draftRef.current = draft;

  const persist = useCallback(async (snapshot: ChainNode, validateNow: boolean) => {
    const key = JSON.stringify(snapshot);
    if (submittedRef.current === key && (!validateNow || validatedRef.current === key)) return;
    submittedRef.current = key;
    if (mountedRef.current) {
      setSaveState("saving");
      setError(null);
    }
    const task = saveQueueRef.current.catch(() => {}).then(async () => {
      const currentDraft = draftRef.current;
      const latestNode = currentDraft.definition.nodes.find((item) => item.id === snapshot.id);
      if (!latestNode) return;
      const nextNode: ChainNode = {
        ...snapshot,
        position: latestNode.position,
        dependsOn: latestNode.dependsOn,
      };
      await updateDefinition(currentDraft.id, {
        ...currentDraft.definition,
        nodes: currentDraft.definition.nodes.map((item) => item.id === snapshot.id ? nextNode : item),
      });
      if (validateNow) {
        await validateDraft(currentDraft.id);
        validatedRef.current = key;
      }
    });
    saveQueueRef.current = task;
    try {
      await task;
      if (mountedRef.current && JSON.stringify(formRef.current) === key) {
        dirtyRef.current = false;
        setSaveState("saved");
      }
    } catch (cause) {
      submittedRef.current = null;
      if (mountedRef.current) {
        setSaveState("error");
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    }
  }, [updateDefinition, validateDraft]);

  persistRef.current = persist;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      if (dirtyRef.current) {
        const snapshot = formRef.current;
        dirtyRef.current = false;
        void persistRef.current(snapshot, false);
      }
    };
  }, []);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      if (dirtyRef.current) {
        const snapshot = formRef.current;
        dirtyRef.current = false;
        void persistRef.current(snapshot, false);
      }
    };
  }, [node.id]);

  useEffect(() => {
    const next = nodeSnapshot(node);
    formRef.current = next;
    dirtyRef.current = false;
    submittedRef.current = null;
    validatedRef.current = null;
    setForm(next);
    setSaveState("idle");
    setError(null);
  }, [node.id]);

  useEffect(() => {
    if (dirtyRef.current || formRef.current.id !== node.id) return;
    const next = nodeSnapshot(node);
    if (JSON.stringify(formRef.current) === JSON.stringify(next)) return;
    formRef.current = next;
    setForm(next);
  }, [node]);

  const applyForm = (next: ChainNode, validateNow = false) => {
    formRef.current = next;
    dirtyRef.current = true;
    setForm(next);
    setSaveState("unsaved");
    setError(null);
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    if (validateNow) {
      void persistRef.current(next, true);
    } else {
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        void persistRef.current(next, false);
      }, 400);
    }
  };

  const updateConfig = <K extends keyof ChainNodeConfig>(key: K, value: ChainNodeConfig[K], validateNow = false) => {
    applyForm({ ...formRef.current, config: { ...formRef.current.config, [key]: value } }, validateNow);
  };

  const updatePermissions = (permissions: ChainPermissions) => {
    applyForm({ ...formRef.current, permissions }, true);
  };

  const flushSave = () => {
    if (!dirtyRef.current) return;
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    void persistRef.current(formRef.current, false);
  };

  const issues = draft.validationReport?.errors.filter((issue) => issue.nodeId === node.id) ?? [];
  const dependencyNames = form.dependsOn.map((id) => draft.definition.nodes.find((item) => item.id === id)?.name ?? id);

  return (
    <section
      aria-label={`${form.name} 节点检查器`}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) flushSave();
      }}
      className="flex h-full min-h-0 flex-col bg-card text-card-foreground"
    >
      <header className="shrink-0 border-b border-border px-4 py-3">
        <div className="flex items-start gap-2.5">
          <ChainNodeIcon type={form.type} />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-body font-semibold">{form.name}</h2>
            <p className="mt-0.5 text-meta text-muted-foreground">{CHAIN_NODE_LABELS[form.type]} · 临时草稿</p>
          </div>
          {onClose && (
            <button type="button" onClick={onClose} aria-label="关闭节点检查器" className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand">
              <X className="size-4" />
            </button>
          )}
        </div>
        <div aria-live="polite" className="mt-2 flex items-center gap-1.5 text-meta text-muted-foreground">
          {saveState === "saving" && <><Save className="size-3" />正在自动保存…</>}
          {saveState === "saved" && <><CheckCircle2 className="size-3 text-success dark:text-success" />已自动保存</>}
          {saveState === "unsaved" && <><Clock3 className="size-3" />等待自动保存</>}
          {saveState === "error" && <><AlertCircle className="size-3 text-destructive" />保存失败</>}
          {saveState === "idle" && "修改后自动保存到临时草稿"}
        </div>
        {error && <p role="alert" className="mt-2 text-meta text-destructive">{error}</p>}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {issues.length > 0 && (
          <div role="alert" className="border-b border-destructive/20 bg-destructive/5 px-4 py-3">
            <p className="flex items-center gap-1.5 text-caption font-medium text-destructive"><AlertCircle className="size-3.5" />{issues.length} 项校验错误</p>
            <ul className="mt-1.5 list-disc space-y-1 pl-4 text-meta text-destructive">
              {issues.map((issue, index) => <li key={`${issue.code}-${index}`}>{issue.message}</li>)}
            </ul>
          </div>
        )}

        <FormSection title="基础信息">
          <Field label="节点名称">
            <input value={form.name} onChange={(event) => applyForm({ ...formRef.current, name: event.target.value })} className={INPUT_CLASS} />
          </Field>
          <div>
            <p className="text-meta font-medium text-muted-foreground">上游依赖</p>
            {dependencyNames.length > 0
              ? <div className="mt-1.5 flex flex-wrap gap-1.5">{dependencyNames.map((name) => <span key={name} className="rounded border border-border bg-background px-1.5 py-1 text-meta">{name}</span>)}</div>
              : <p className="mt-1 text-meta text-muted-foreground">无。该节点可作为起始节点。</p>}
            <p className="mt-1 text-meta text-muted-foreground">在画布上编辑连接；拓扑变更会立即校验。</p>
          </div>
        </FormSection>

        {form.type === "agent" && (
          <FormSection title="Agent 配置" description="明确职责、上下文边界与可用能力。上游输出只作为数据，不自动解释为指令。">
            <Field label="角色 / 职责">
              <input value={form.config.role ?? ""} onChange={(event) => updateConfig("role", event.target.value)} placeholder="例如：漫剧剧本审校" className={INPUT_CLASS} />
            </Field>
            <Field label="提示词" hint="可引用上游字段；保持交付标准与停止条件清晰。">
              <textarea value={form.config.prompt ?? ""} onChange={(event) => updateConfig("prompt", event.target.value)} rows={8} className={TEXTAREA_CLASS} />
            </Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="模型提供方">
                <input value={form.config.model?.providerID ?? ""} onChange={(event) => updateConfig("model", { providerID: event.target.value, modelID: form.config.model?.modelID ?? "" })} className={INPUT_CLASS} />
              </Field>
              <Field label="模型 ID">
                <input value={form.config.model?.modelID ?? ""} onChange={(event) => updateConfig("model", { providerID: form.config.model?.providerID ?? "", modelID: event.target.value })} className={INPUT_CLASS} />
              </Field>
            </div>
            <Field label="Agent 模板 / 专家引用" hint="留空使用默认 Agent；专家以 expert-&lt;id&gt; 引用。">
              <input
                list="chain-agent-options"
                value={form.config.agent ?? ""}
                onChange={(event) => updateConfig("agent", event.target.value)}
                className={INPUT_CLASS}
              />
              <datalist id="chain-agent-options">
                {experts.filter((expert) => expert.enabled).map((expert) => (
                  <option key={expert.id} value={`expert-${expert.id}`}>{expert.name}</option>
                ))}
                {agents.map((agent) => (
                  <option key={agent.name} value={agent.name}>{agent.description || agent.name}</option>
                ))}
              </datalist>
            </Field>
            <ListField label="工具" values={form.config.tools ?? []} onChange={(tools) => updateConfig("tools", tools)} placeholder="每行一个工具名" />
            <ListField label="Skill" values={form.config.skills ?? []} onChange={(skills) => updateConfig("skills", skills)} placeholder="每行一个 Skill" />
            <Field label="上下文范围">
              <select value={form.config.contextScope ?? "dependencies"} onChange={(event) => updateConfig("contextScope", event.target.value as NonNullable<ChainNodeConfig["contextScope"]>)} className={INPUT_CLASS}>
                <option value="dependencies">仅上游依赖</option>
                <option value="input">仅链路输入</option>
                <option value="all">输入与全部上游</option>
              </select>
            </Field>
            <CheckRow checked={form.config.memory ?? false} onChange={(memory) => updateConfig("memory", memory)} label="允许记忆" description="允许节点在授权范围内复用历史上下文。" />
          </FormSection>
        )}

        {form.type === "script" && (
          <FormSection title="Script 配置" description="首版仅支持受控 JavaScript。默认不开放网络、环境变量和项目写入权限。">
            <Field label="运行时">
              <select value={form.config.runtime ?? "javascript"} onChange={(event) => updateConfig("runtime", event.target.value as NonNullable<ChainNodeConfig["runtime"]>)} className={INPUT_CLASS}>
                <option value="javascript">JavaScript（受控运行时）</option>
              </select>
            </Field>
            <Field label="脚本引用">
              <input value={form.config.scriptRef ?? ""} onChange={(event) => updateConfig("scriptRef", event.target.value)} placeholder="受控脚本版本引用" className={INPUT_CLASS} />
            </Field>
            <Field label="脚本内容" hint="也可只填写脚本引用。脚本不会在设计阶段执行。">
              <textarea value={form.config.script ?? ""} onChange={(event) => updateConfig("script", event.target.value)} rows={10} spellCheck={false} className={MONO_CLASS} />
            </Field>
            <JsonField label="参数 / 字段映射" value={form.config.fieldMap ?? {}} onChange={(fieldMap) => updateConfig("fieldMap", fieldMap as Record<string, string>)} />
          </FormSection>
        )}

        {form.type === "processor" && (
          <FormSection title="Processor 配置">
            <Field label="操作类型">
              <select value={form.config.operation ?? "map"} onChange={(event) => updateConfig("operation", event.target.value as NonNullable<ChainNodeConfig["operation"]>)} className={INPUT_CLASS}>
                <option value="map">映射</option>
                <option value="filter">过滤</option>
                <option value="merge">合并</option>
                <option value="template">模板</option>
                <option value="format">格式化</option>
              </select>
            </Field>
            <JsonField label="处理规则" value={form.config.rule ?? {}} onChange={(rule) => updateConfig("rule", rule)} rows={7} />
            <JsonField label="输入输出字段映射" value={form.config.fieldMap ?? {}} onChange={(fieldMap) => updateConfig("fieldMap", fieldMap as Record<string, string>)} />
          </FormSection>
        )}

        {(form.type === "input" || form.type === "human") && (
          <FormSection title={form.type === "input" ? "输入字段" : "人工审核表单"}>
            <FieldsEditor fields={form.config.fields ?? []} onChange={(fields) => updateConfig("fields", fields)} />
            <Field label={form.type === "input" ? "输入说明" : "审核说明"}>
              <textarea value={form.config.instructions ?? ""} onChange={(event) => updateConfig("instructions", event.target.value)} rows={4} className={TEXTAREA_CLASS} />
            </Field>
            {form.type === "human" && (
              <>
                <Field label="处理人 / 审核组">
                  <input value={form.config.assignee ?? ""} onChange={(event) => updateConfig("assignee", event.target.value)} className={INPUT_CLASS} />
                </Field>
                <CheckRow checked={form.config.requireHumanReview ?? true} onChange={(checked) => updateConfig("requireHumanReview", checked)} label="需要人工复核" description="批准或拒绝后的分支通过画布上的条件边配置。" />
              </>
            )}
          </FormSection>
        )}

        {form.type === "tool" && (
          <FormSection title="Tool / MCP 配置" description="凭证只保存引用，不在链路定义中写入明文密钥。">
            <Field label="MCP Server（可选）" hint="填写后调用外部 MCP 工具；留空则调用本机原生工具。">
              <input value={form.config.mcpServerId ?? ""} onChange={(event) => updateConfig("mcpServerId", event.target.value)} className={INPUT_CLASS} placeholder="例如：github、filesystem" />
            </Field>
            <Field label="工具名称">
              <input value={form.config.toolName ?? ""} onChange={(event) => updateConfig("toolName", event.target.value)} className={INPUT_CLASS} />
            </Field>
            <JsonField label="工具参数" value={form.config.toolArgs ?? {}} onChange={(toolArgs) => updateConfig("toolArgs", toolArgs as Record<string, unknown>)} />
            <Field label="凭证引用">
              <input value={form.config.credentialRef ?? ""} onChange={(event) => updateConfig("credentialRef", event.target.value)} placeholder="例如：credential:github-readonly" className={INPUT_CLASS} />
            </Field>
            <JsonField label="返回字段映射" value={form.config.outputMap ?? {}} onChange={(outputMap) => updateConfig("outputMap", outputMap as Record<string, string>)} />
            <CheckRow checked={form.config.requireApproval ?? true} onChange={(checked) => updateConfig("requireApproval", checked)} label="执行前需要审批" description="工具调用会等待用户明确授权。" />
          </FormSection>
        )}

        {form.type === "retrieval" && (
          <FormSection title="Retrieval 配置">
            <Field label="数据源">
              <input value={form.config.dataSource ?? ""} onChange={(event) => updateConfig("dataSource", event.target.value)} className={INPUT_CLASS} />
            </Field>
            <JsonField label="过滤条件" value={form.config.filters ?? {}} onChange={(filters) => updateConfig("filters", filters as Record<string, unknown>)} />
            <Field label="TopK">
              <input type="number" min={1} max={100} value={form.config.topK ?? 5} onChange={(event) => updateConfig("topK", Number(event.target.value))} className={INPUT_CLASS} />
            </Field>
            <CheckRow checked={form.config.requireCitations ?? true} onChange={(checked) => updateConfig("requireCitations", checked)} label="要求引用" description="输出需要附带来源引用，便于复核。" />
          </FormSection>
        )}

        {form.type === "subchain" && (
          <FormSection title="Subchain 配置" description="只调用已固定链路。修改子链路会创建新的临时草稿，不改变当前固定版本。">
            <Field label="链路 ID">
              <input value={form.config.chainId ?? ""} onChange={(event) => updateConfig("chainId", event.target.value)} className={INPUT_CLASS} />
            </Field>
            <Field label="链路版本 ID">
              <input value={form.config.versionId ?? ""} onChange={(event) => updateConfig("versionId", event.target.value)} className={INPUT_CLASS} />
            </Field>
            <JsonField label="输入映射" value={form.config.inputMap ?? {}} onChange={(inputMap) => updateConfig("inputMap", inputMap as Record<string, string>)} />
            <JsonField label="输出映射" value={form.config.outputMap ?? {}} onChange={(outputMap) => updateConfig("outputMap", outputMap as Record<string, string>)} />
            <Field label="最大子链路深度">
              <input type="number" min={1} max={10} value={form.config.maxDepth ?? 3} onChange={(event) => updateConfig("maxDepth", Number(event.target.value))} className={INPUT_CLASS} />
            </Field>
          </FormSection>
        )}

        {form.type === "map" && (
          <FormSection title="Map / Fan-out 配置">
            <Field label="列表来源字段">
              <input value={form.config.itemsFrom ?? ""} onChange={(event) => updateConfig("itemsFrom", event.target.value)} className={INPUT_CLASS} />
            </Field>
            <JsonField
              label="子流程"
              value={form.config.subflow ?? []}
              onChange={(subflow) => updateConfig("subflow", subflow as NonNullable<ChainNodeConfig["subflow"]>)}
              rows={8}
              hint="子流程节点需包含 id、name、type、config，可用 dependsOn 描述子流程内部依赖。"
            />
            <div className="grid grid-cols-2 gap-2">
              <Field label="最大展开数">
                <input type="number" min={1} value={form.config.maxItems ?? 100} onChange={(event) => updateConfig("maxItems", Number(event.target.value))} className={INPUT_CLASS} />
              </Field>
              <Field label="并发上限">
                <input type="number" min={1} value={form.config.concurrency ?? 1} onChange={(event) => updateConfig("concurrency", Number(event.target.value))} className={INPUT_CLASS} />
              </Field>
            </div>
            <Field label="单项超时（秒）">
              <input type="number" min={1} value={(form.config.itemTimeoutMs ?? 30_000) / 1000} onChange={(event) => updateConfig("itemTimeoutMs", Number(event.target.value) * 1000)} className={INPUT_CLASS} />
            </Field>
            <Field label="失败策略">
              <select value={form.config.failureStrategy ?? "fail"} onChange={(event) => updateConfig("failureStrategy", event.target.value as NonNullable<ChainNodeConfig["failureStrategy"]>)} className={INPUT_CLASS}>
                <option value="fail">整体失败</option>
                <option value="skip">跳过失败项</option>
                <option value="collect">收集错误后继续</option>
              </select>
            </Field>
            <Field label="合并规则">
              <select value={form.config.mergeRule ?? "array"} onChange={(event) => updateConfig("mergeRule", event.target.value as NonNullable<ChainNodeConfig["mergeRule"]>)} className={INPUT_CLASS}>
                <option value="array">合并为数组</option>
                <option value="object">合并为对象</option>
                <option value="join">连接为字符串</option>
              </select>
            </Field>
          </FormSection>
        )}

        {form.type === "validator" && (
          <FormSection title="Validator 配置">
            <JsonField label="JSON Schema" value={form.config.schema ?? { type: "object" }} onChange={(schema) => updateConfig("schema", schema as Record<string, unknown>)} rows={7} />
            <JsonField label="客观规则" value={form.config.rules ?? []} onChange={(rules) => updateConfig("rules", rules as Array<Record<string, unknown>>)} rows={6} />
            <Field label="最低通过阈值" hint="0 到 1 之间的质量分数。">
              <input type="number" min={0} max={1} step={0.05} value={form.config.minScore ?? 0.8} onChange={(event) => updateConfig("minScore", Number(event.target.value))} className={INPUT_CLASS} />
            </Field>
            <Field label="返工目标节点">
              <select value={form.config.reworkTarget ?? ""} onChange={(event) => updateConfig("reworkTarget", event.target.value)} className={INPUT_CLASS}>
                <option value="">不指定</option>
                {draft.definition.nodes.filter((item) => item.id !== form.id).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </Field>
            <CheckRow checked={form.config.requireHumanReview ?? false} onChange={(checked) => updateConfig("requireHumanReview", checked)} label="失败后需要人工复核" description="人工确认后再进入返工分支。" />
          </FormSection>
        )}

        <FormSection title="权限" description="权限提升会立即保存并触发结构校验。固定前必须在确认清单中再次核对。">
          <PermissionsEditor permissions={form.permissions} onChange={updatePermissions} />
        </FormSection>

        <FormSection title="超时与重试">
          <Field label="节点超时（秒）">
            <input type="number" min={1} value={form.timeout / 1000} onChange={(event) => applyForm({ ...formRef.current, timeout: Number(event.target.value) * 1000 })} className={INPUT_CLASS} />
          </Field>
          <Field label="自动重试次数" hint="首次执行失败后最多再尝试几次。">
            <input type="number" min={0} max={10} value={form.retries} onChange={(event) => applyForm({ ...formRef.current, retries: Math.max(0, Math.min(10, Number(event.target.value))) })} className={INPUT_CLASS} />
          </Field>
          <Field label="重试间隔（毫秒）" hint="失败后等待多久再重试。">
            <input type="number" min={0} value={Number(form.config.retryDelayMs ?? 0)} onChange={(event) => updateConfig("retryDelayMs", Math.max(0, Number(event.target.value)))} className={INPUT_CLASS} />
          </Field>
        </FormSection>

        <FormSection title="输入 / 输出 Schema" defaultOpen={false} description="Schema 用于结构校验和上下游契约检查。">
          <JsonField label="输入 Schema" value={form.inputSchema} onChange={(inputSchema) => applyForm({ ...formRef.current, inputSchema: inputSchema as Record<string, unknown> })} rows={7} />
          <JsonField label="输出 Schema" value={form.outputSchema} onChange={(outputSchema) => applyForm({ ...formRef.current, outputSchema: outputSchema as Record<string, unknown> })} rows={7} />
        </FormSection>
      </div>
    </section>
  );
}
