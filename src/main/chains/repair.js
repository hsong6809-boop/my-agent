const { permissionTokens } = require("./validation");
const { PERMISSION_WHITELIST } = require("./models");
const { isSafePath, CONDITION_OPERATORS } = require("./conditions");

const OP_ALIASES = Object.freeze({
  "==": "eq",
  "===": "eq",
  equals: "eq",
  "!=": "neq",
  "!==": "neq",
  not_equals: "neq",
  ">": "gt",
  ">=": "gte",
  "<": "lt",
  "<=": "lte",
  notin: "not_in",
  not_in: "not_in",
  "not in": "not_in",
  is_null: "exists",
  is_not_null: "exists",
});

const EDGE_KINDS = new Set(["depends", "condition", "loop"]);

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function warning(code, message, extra = {}) {
  return { code, message, ...extra };
}

function normalizeCondition(edge, warnings) {
  const kind = edge.kind;
  const raw = isRecord(edge.condition) ? edge.condition : {};
  const rawOp = raw.op ?? raw.operator;
  const normalizedOp = typeof rawOp === "string"
    ? (OP_ALIASES[rawOp.trim().toLowerCase()] ?? rawOp.trim().toLowerCase())
    : "";
  let op = CONDITION_OPERATORS.includes(normalizedOp) ? normalizedOp : null;
  let field = raw.field ?? raw.path;
  let value = raw.value;

  if (!op) {
    op = "truthy";
    warnings.push(warning("REPAIRED_CONDITION_OP", `边 ${edge.id} 的条件运算符无法识别，已改为 truthy`, { edgeId: edge.id }));
  }
  if (typeof field !== "string" || !isSafePath(field)) {
    field = kind === "loop" ? "continue" : "result";
    warnings.push(warning("REPAIRED_CONDITION_FIELD", `边 ${edge.id} 的条件字段无效，已改为 ${field}`, { edgeId: edge.id }));
  }
  if (["in", "not_in"].includes(op) && !Array.isArray(value)) {
    op = "truthy";
    value = undefined;
    warnings.push(warning("REPAIRED_CONDITION_VALUE", `边 ${edge.id} 的 in/not_in 值不是数组，已改为 truthy`, { edgeId: edge.id }));
  }
  if (!["exists", "truthy"].includes(op) && value === undefined) {
    op = "truthy";
    warnings.push(warning("REPAIRED_CONDITION_VALUE", `边 ${edge.id} 缺少条件值，已改为 truthy`, { edgeId: edge.id }));
  }
  return { field, op, ...(value === undefined ? {} : { value }) };
}

function normalizePermissions(value, allowed, warnings, { nodeId = null, label }) {
  const tokens = permissionTokens(value);
  const kept = [];
  for (const token of tokens) {
    if (!PERMISSION_WHITELIST.includes(token)) {
      warnings.push(warning("REPAIRED_PERMISSION_DROPPED", `${label}：已忽略无法识别的权限 ${token}，如需授权请在节点检查器中选择标准权限`, { nodeId }));
      continue;
    }
    if (allowed && !allowed.has(token)) {
      warnings.push(warning("REPAIRED_PERMISSION_NOT_GRANTED", `${label}：权限 ${token} 未在链路级声明，已从节点移除`, { nodeId }));
      continue;
    }
    if (!kept.includes(token)) kept.push(token);
  }
  return kept;
}

function canReach(adjacency, from, to) {
  const pending = [from];
  const seen = new Set();
  while (pending.length) {
    const current = pending.pop();
    if (current === to) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const next of adjacency.get(current) ?? []) pending.push(next);
  }
  return false;
}

function createsCycle(adjacency, from, to) {
  if (from === to) return true;
  return canReach(adjacency, to, from);
}

const TEST_META_KEYS = new Set(["valid", "error", "success", "passed"]);

function repairTests(value, warnings) {
  if (!Array.isArray(value)) return value;
  return value.map((test, index) => {
    if (!isRecord(test)) return test;
    const name = typeof test.name === "string" && test.name ? test.name : `用例 ${index + 1}`;
    let next = {
      ...test,
      id: typeof test.id === "string" && test.id ? test.id : `test-${index + 1}`,
      name,
      input: isRecord(test.input) ? test.input : {},
      enabled: test.enabled !== false,
    };
    if (next.repeatRuns !== undefined) {
      if (!Number.isInteger(next.repeatRuns) || next.repeatRuns < 1 || next.repeatRuns > 10) {
        warnings.push(warning("REPAIRED_TEST_REPEAT", `测试用例 ${name} 的 repeatRuns 无效，已回退默认值`));
        delete next.repeatRuns;
      }
    }
    if (next.minPassRate !== undefined) {
      if (typeof next.minPassRate !== "number" || next.minPassRate < 0 || next.minPassRate > 1) {
        warnings.push(warning("REPAIRED_TEST_PASS_RATE", `测试用例 ${name} 的 minPassRate 无效，已回退默认值`));
        delete next.minPassRate;
      }
    }
    const expected = next.expected;
    const keys = isRecord(expected) ? Object.keys(expected) : [];
    const metaAssertion = keys.length > 0 && keys.every((key) => TEST_META_KEYS.has(key));
    if (metaAssertion) {
      const expectFailure = expected.error === true || expected.valid === false || expected.success === false || expected.passed === false;
      const rest = { ...next };
      delete rest.expected;
      next = { ...rest, ...(expectFailure ? { expectFailure: true } : {}) };
      if (expectFailure) next.repeatRuns = 1;
      warnings.push(warning(
        "REPAIRED_TEST_EXPECTED",
        `测试用例 ${name} 的元断言 expected 已转换为${expectFailure ? "预期失败" : "执行成功"}校验`,
      ));
    }
    return next;
  });
}

function synthesizedEdges(nodes) {
  const edges = [];
  for (const node of nodes) {
    if (!Array.isArray(node.dependsOn)) continue;
    for (const from of node.dependsOn) {
      if (typeof from !== "string" || from === node.id) continue;
      edges.push({ id: `depends-${from}-${node.id}`, from, to: node.id, kind: "depends" });
    }
  }
  return edges;
}

/**
 * 架构师输出是“建议结构”，不能因为一个自创权限名、一个 path/operator 条件或一条回边就整单失败。
 * 这里只做安全降级：不自动提权、不生成节点、不改变已有合法结构，所有改动都通过 warnings 暴露给用户。
 */
function repairDefinition(definition) {
  const warnings = [];
  if (!isRecord(definition) || !Array.isArray(definition.nodes)) {
    return { definition, warnings };
  }

  const nodeIds = new Set();
  const nodes = [];
  for (const raw of definition.nodes) {
    if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id) {
      warnings.push(warning("REPAIRED_NODE_DROPPED", "架构师输出了缺少 id 的节点，已移除"));
      continue;
    }
    if (nodeIds.has(raw.id)) {
      warnings.push(warning("REPAIRED_NODE_DROPPED", `节点 id 重复：${raw.id}，已保留第一个`, { nodeId: raw.id }));
      continue;
    }
    nodeIds.add(raw.id);
    nodes.push(raw);
  }
  if (!nodes.length) return { definition: { ...definition, nodes }, warnings };

  const ordinary = Array.isArray(definition.edges) && definition.edges.some(isRecord)
    ? definition.edges.filter(isRecord)
    : synthesizedEdges(nodes);
  const adjacency = new Map([...nodeIds].map((id) => [id, new Set()]));
  const keptEdges = [];
  const edgeIds = new Set();
  const edgeKeys = new Set();
  const loops = [];

  for (const edge of ordinary) {
    const from = edge.from;
    const to = edge.to;
    if (typeof from !== "string" || typeof to !== "string" || !nodeIds.has(from) || !nodeIds.has(to)) {
      warnings.push(warning("REPAIRED_EDGE_DROPPED", `边 ${String(edge.id)} 引用了不存在的节点，已移除`, { edgeId: edge.id }));
      continue;
    }
    if (from === to) {
      warnings.push(warning("REPAIRED_EDGE_DROPPED", `边 ${edge.id} 连接了节点自身，已移除`, { edgeId: edge.id }));
      continue;
    }
    let kind = EDGE_KINDS.has(edge.kind) ? edge.kind : "depends";
    if (kind !== edge.kind) {
      warnings.push(warning("REPAIRED_EDGE_KIND", `边 ${edge.id} 的类型 ${String(edge.kind)} 无效，已改为 depends`, { edgeId: edge.id }));
    }
    let id = typeof edge.id === "string" && edge.id ? edge.id : `edge-${keptEdges.length + loops.length + 1}-${from}-${to}`;
    if (edgeIds.has(id)) {
      id = `${id}-${keptEdges.length + loops.length + 1}`;
      warnings.push(warning("REPAIRED_EDGE_ID", `边 id 重复，已重命名为 ${id}`, { edgeId: edge.id }));
    }
    edgeIds.add(id);
    const key = `${from}\u0000${to}\u0000${kind}`;
    if (edgeKeys.has(key)) {
      warnings.push(warning("REPAIRED_EDGE_DROPPED", `边 ${from} -> ${to} (${kind}) 重复，已移除`, { edgeId: id }));
      continue;
    }
    edgeKeys.add(key);

    if (kind === "loop") {
      loops.push({ ...edge, id, from, to, kind });
      continue;
    }
    if (createsCycle(adjacency, from, to)) {
      warnings.push(warning("REPAIRED_CYCLE", `边 ${from} -> ${to} 会形成普通环，已移除；如需回边请使用 loop`, { edgeId: id }));
      continue;
    }
    adjacency.get(from).add(to);
    const condition = kind === "condition" ? normalizeCondition({ ...edge, id, kind }, warnings) : undefined;
    keptEdges.push({ ...edge, id, from, to, kind, ...(condition ? { condition } : { condition: undefined }) });
  }

  for (const edge of loops) {
    if (!canReach(adjacency, edge.to, edge.from)) {
      warnings.push(warning("REPAIRED_LOOP_DROPPED", `Loop 边 ${edge.from} -> ${edge.to} 不是回边，已移除`, { edgeId: edge.id }));
      continue;
    }
    const maxIterations = Number.isInteger(edge.maxIterations) ? Math.min(Math.max(edge.maxIterations, 1), 100) : 3;
    keptEdges.push({
      ...edge,
      maxIterations,
      condition: normalizeCondition({ ...edge, maxIterations }, warnings),
    });
  }

  const incoming = new Map([...nodeIds].map((id) => [id, 0]));
  for (const targets of adjacency.values()) for (const target of targets) incoming.set(target, (incoming.get(target) ?? 0) + 1);
  const outgoing = new Map([...nodeIds].map((id) => [id, adjacency.get(id)?.size ?? 0]));

  if (![...incoming.values()].some((value) => value === 0)) {
    const entry = nodes[0].id;
    for (const targets of adjacency.values()) targets.delete(entry);
    for (let index = keptEdges.length - 1; index >= 0; index -= 1) {
      if (keptEdges[index].to === entry && keptEdges[index].kind !== "loop") keptEdges.splice(index, 1);
    }
    warnings.push(warning("REPAIRED_NO_ENTRY", `链路没有入口节点，已移除指向 ${entry} 的入边`, { nodeId: entry }));
  }
  if (![...outgoing.values()].some((value) => value === 0)) {
    const exit = nodes[nodes.length - 1].id;
    adjacency.get(exit)?.clear();
    for (let index = keptEdges.length - 1; index >= 0; index -= 1) {
      if (keptEdges[index].from === exit && keptEdges[index].kind !== "loop") keptEdges.splice(index, 1);
    }
    warnings.push(warning("REPAIRED_NO_EXIT", `链路没有出口节点，已移除 ${exit} 的出边`, { nodeId: exit }));
  }

  const chainPermissions = normalizePermissions(definition.permissions, null, warnings, { label: "链路权限" });
  const allowed = new Set(chainPermissions);
  const dependencies = new Map([...nodeIds].map((id) => [id, []]));
  for (const edge of keptEdges) {
    if (edge.kind === "loop") continue;
    const list = dependencies.get(edge.to) ?? [];
    if (!list.includes(edge.from)) list.push(edge.from);
    dependencies.set(edge.to, list);
  }

  return {
    definition: {
      ...definition,
      permissions: chainPermissions,
      nodes: nodes.map((node) => ({
        ...node,
        dependsOn: dependencies.get(node.id) ?? [],
        permissions: normalizePermissions(node.permissions, allowed, warnings, { nodeId: node.id, label: `节点 ${node.name ?? node.id}` }),
      })),
      edges: keptEdges,
      tests: repairTests(definition.tests, warnings),
    },
    warnings,
  };
}

module.exports = { repairDefinition, repairTests };
