import { useEffect, useRef, type ReactNode } from "react";
import { CircleCheck, CircleX, Info, TriangleAlert, X } from "lucide-react";
import { cn } from "@/lib/utils";

export type NoticeTone = "success" | "warning" | "error" | "info";

/** 默认展示时长：只是横幅停留时间，不是任何判定门槛 */
export const NOTICE_AUTO_DISMISS_MS = 7000;

interface ToneStyle {
  rail: string;
  icon: string;
  Icon: typeof Info;
}

const TONE_STYLE: Record<NoticeTone, ToneStyle> = {
  success: { rail: "bg-success", icon: "text-success", Icon: CircleCheck },
  warning: { rail: "bg-warning", icon: "text-warning", Icon: TriangleAlert },
  error: { rail: "bg-destructive", icon: "text-destructive", Icon: CircleX },
  info: { rail: "bg-info", icon: "text-info", Icon: Info },
};

const ERROR_HINT = /(失败|错误|异常|不可用|无法|未连接|中断|缺少)/;
const PROGRESS_HINT = /(正在|加载中|处理中|收尾)/;
const SUCCESS_HINT = /(已|完成|成功)/;

/**
 * 通知只有一段文本时按措辞定语义：报错词优先，其次是进行中，最后才是完成。
 * 判不出的按普通提示处理，宁可淡一点也不要误报成成功。
 */
export function noticeTone(text: string): NoticeTone {
  if (ERROR_HINT.test(text)) return "error";
  if (PROGRESS_HINT.test(text)) return "info";
  if (SUCCESS_HINT.test(text)) return "success";
  return "warning";
}

export interface NoticeProps {
  tone?: NoticeTone;
  /** 主行：发生了什么 */
  title: string;
  /** 次行：路径、数量等补充信息 */
  detail?: string;
  /** 传 0 关掉自动消失；有时长就必须给 onClose，否则到期也无处可退 */
  duration?: number;
  onClose?: () => void;
  /** 右侧附加操作，例如「重新连接」 */
  action?: ReactNode;
  className?: string;
}

/**
 * 顶部提示横幅：左侧语义色引导条 + 图标，主次两行文案，可手动关闭。
 * 所有 notice/toast 都从这里出，别的页面要提示也直接用它。
 */
export function Notice({
  tone = "info",
  title,
  detail,
  duration = NOTICE_AUTO_DISMISS_MS,
  onClose,
  action,
  className,
}: NoticeProps) {
  const style = TONE_STYLE[tone];
  const { Icon } = style;
  // 调用点多用行内箭头函数：把 onClose 放进 ref，计时只跟文案走，重渲染不重置倒计时
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });

  useEffect(() => {
    if (!closeRef.current || duration <= 0) return;
    const timer = setTimeout(() => closeRef.current?.(), duration);
    return () => clearTimeout(timer);
  }, [title, detail, duration]);

  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      data-tone={tone}
      className={cn(
        "relative flex items-start gap-2.5 overflow-hidden rounded-lg border border-border bg-card py-2 pr-2 pl-4 shadow-sm",
        className,
      )}
    >
      {/* 左侧语义色引导条：不靠边框色也能一眼分出成功/警告/错误 */}
      <span aria-hidden="true" className={cn("absolute inset-y-0 left-0 w-1", style.rail)} />
      <Icon className={cn("mt-0.5 size-4 shrink-0", style.icon)} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="text-body font-medium break-words text-foreground">{title}</p>
        {detail && (
          <p className="mt-0.5 text-caption break-all text-muted-foreground">{detail}</p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {action}
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭提示"
            title="关闭提示"
            className="grid size-7 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}
