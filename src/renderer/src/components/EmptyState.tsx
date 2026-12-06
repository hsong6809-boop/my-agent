import { Inbox, LoaderCircle, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * 全站统一的空态形态：图标 + 标题 + 说明 + 动作，对齐 chain-ui.tsx 的写法。
 * 只能在「数据确实已加载且为空」时使用，首帧加载中请用 LoadingState。
 */
export function EmptyState({
  icon: Icon = Inbox,
  title,
  description,
  action,
  className,
}: {
  icon?: LucideIcon;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("rounded-xl border border-dashed border-border px-5 py-10 text-center", className)} role="status">
      <Icon aria-hidden="true" className="mx-auto size-6 text-muted-foreground" />
      <h3 className="mt-3 text-body font-medium text-foreground">{title}</h3>
      {description ? (
        <p className="mx-auto mt-1 max-w-md text-caption leading-relaxed text-muted-foreground">{description}</p>
      ) : null}
      {action ? <div className="mt-4 flex justify-center">{action}</div> : null}
    </div>
  );
}

/** 首帧读取中的占位，避免把「还没加载完」画成「什么都没有」。 */
export function LoadingState({ label = "加载中…", className }: { label?: string; className?: string }) {
  return (
    <div className={cn("rounded-xl border border-dashed border-border px-5 py-8 text-center", className)} role="status" aria-live="polite">
      <LoaderCircle aria-hidden="true" className="mx-auto size-5 animate-spin text-brand" />
      <p className="mt-2 text-caption text-muted-foreground">{label}</p>
    </div>
  );
}
