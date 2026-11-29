function abortError() {
  const error = new Error("执行已取消");
  error.name = "AbortError";
  return error;
}

function wait(duration, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, duration);
    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

export class MockExecutor {
  constructor({ stepDelayMs = 260, failNodes = [] } = {}) {
    this.stepDelayMs = stepDelayMs;
    this.failNodes = new Set(failNodes);
  }

  setFailNodes(nodeIds) {
    this.failNodes = new Set(nodeIds);
  }

  async execute({ node, prompt, signal, onEvent }) {
    const steps = 5;
    for (let index = 1; index <= steps; index += 1) {
      await wait(this.stepDelayMs, signal);
      const progress = Math.round((index / steps) * 100);
      onEvent?.({ type: "progress", progress });
      onEvent?.({
        type: "log",
        text: index === 1
          ? "Mock 执行器已接收编译后的提示词"
          : index === steps
            ? "正在生成结构化结果"
            : `正在处理第 ${index}/${steps} 个模拟步骤`,
      });
    }

    if (this.failNodes.has(node.id)) {
      const error = new Error(node.role === "reviewer" ? "Mock 验收未通过：发现 2 个待修复问题" : `Mock 执行失败: ${node.title}`);
      error.code = "MOCK_EXECUTION_FAILED";
      throw error;
    }

    return {
      summary: `${node.title}已完成（Mock）`,
      promptPreview: prompt.slice(0, 160),
      artifacts: [`${node.id}.json`],
      verification: { status: "passed", commands: [] },
      ...(node.role === "reviewer" ? { passed: true, issues: [], reworkNode: null } : {}),
    };
  }
}
