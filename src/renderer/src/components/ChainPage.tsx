import { ChainModePage } from "@/components/chain/ChainModePage";

/**
 * 链路模式的正式入口。
 * 实现是 src/renderer/src/components/chain/ 那套接主进程 chains:* IPC 的版本
 * （主进程侧见 src/main/chains），prototypes/chain-workspace 只作为设计原型保留。
 */
export function ChainPage() {
  return <ChainModePage />;
}
