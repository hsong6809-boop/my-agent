import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronUp, Copy, WrapText } from "lucide-react";
import { createHighlighterCore, type HighlighterCore, type ThemedToken } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import themeLight from "shiki/themes/vitesse-light.mjs";
import themeDark from "shiki/themes/vitesse-dark.mjs";
import { cn } from "@/lib/utils";

/**
 * 代码块。语法高亮走本地 shiki：应用的 CSP 只放行 self，
 * 拿不到 CDN 上的按需语言包，所以语言在这里按需动态 import，离线也亮。
 */

type LangModule = { default: Parameters<HighlighterCore["loadLanguage"]>[0] };

// 只列高频语言，其余按纯文本渲染 —— 全量注册的语言包有几十 MB
const LANG_LOADERS: Record<string, () => Promise<LangModule>> = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  bash: () => import("shiki/langs/bash.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  dart: () => import("shiki/langs/dart.mjs"),
  lua: () => import("shiki/langs/lua.mjs"),
  zig: () => import("shiki/langs/zig.mjs"),
  scala: () => import("shiki/langs/scala.mjs"),
  r: () => import("shiki/langs/r.mjs"),
  powershell: () => import("shiki/langs/powershell.mjs"),
  docker: () => import("shiki/langs/docker.mjs"),
  make: () => import("shiki/langs/make.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  ini: () => import("shiki/langs/ini.mjs"),
  scss: () => import("shiki/langs/scss.mjs"),
  vue: () => import("shiki/langs/vue.mjs"),
  svelte: () => import("shiki/langs/svelte.mjs"),
  graphql: () => import("shiki/langs/graphql.mjs"),
};

// 模型写的 ```js / ```sh / ```py 比全名常见得多，先归一化
const LANG_ALIASES: Record<string, string> = {
  ts: "typescript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  sh: "bash",
  zsh: "bash",
  shell: "shellscript",
  py: "python",
  rb: "ruby",
  rs: "rust",
  yml: "yaml",
  md: "markdown",
  "c++": "cpp",
  "c#": "csharp",
  cs: "csharp",
  kt: "kotlin",
  objc: "objective-c",
  ps1: "powershell",
  pwsh: "powershell",
  dockerfile: "docker",
  makefile: "make",
  golang: "go",
};

const LANG_LABELS: Record<string, string> = {
  typescript: "TypeScript",
  javascript: "JavaScript",
  tsx: "TSX",
  jsx: "JSX",
  json: "JSON",
  bash: "Bash",
  shellscript: "Shell",
  python: "Python",
  css: "CSS",
  html: "HTML",
  markdown: "Markdown",
  yaml: "YAML",
  toml: "TOML",
  sql: "SQL",
  rust: "Rust",
  go: "Go",
  java: "Java",
  kotlin: "Kotlin",
  swift: "Swift",
  c: "C",
  cpp: "C++",
  csharp: "C#",
  php: "PHP",
  ruby: "Ruby",
  dart: "Dart",
  lua: "Lua",
  zig: "Zig",
  scala: "Scala",
  r: "R",
  powershell: "PowerShell",
  docker: "Dockerfile",
  make: "Makefile",
  diff: "Diff",
  xml: "XML",
  ini: "INI",
  scss: "SCSS",
  vue: "Vue",
  svelte: "Svelte",
  graphql: "GraphQL",
};

/** 语言圆点取 GitHub linguist 的官方色，扫一眼就能认出是什么代码 */
const LANG_DOTS: Record<string, string> = {
  typescript: "#3178c6",
  tsx: "#3178c6",
  javascript: "#f1e05a",
  jsx: "#f1e05a",
  json: "#cbcb41",
  bash: "#89e051",
  shellscript: "#89e051",
  python: "#3572a5",
  css: "#563d7c",
  scss: "#c6538c",
  html: "#e34c26",
  vue: "#41b883",
  svelte: "#ff3e00",
  markdown: "#083fa1",
  yaml: "#cb171e",
  toml: "#9c4221",
  sql: "#e38c00",
  rust: "#dea584",
  go: "#00add8",
  java: "#b07219",
  kotlin: "#a97bff",
  swift: "#f05138",
  c: "#555555",
  cpp: "#f34b7d",
  csharp: "#178600",
  php: "#4f5d95",
  ruby: "#701516",
  dart: "#00b4ab",
  lua: "#000080",
  zig: "#ec915c",
  diff: "#88dddd",
  powershell: "#012456",
  docker: "#384d54",
  xml: "#0060ac",
  graphql: "#e10098",
};

const MAX_LINES = 26;
const CACHE_LIMIT = 60;

let highlighterPromise: Promise<HighlighterCore> | null = null;
const langLoads = new Map<string, Promise<void>>();
const tokenCache = new Map<string, ThemedToken[][]>();

function getHighlighter(): Promise<HighlighterCore> {
  highlighterPromise ??= createHighlighterCore({
    themes: [themeLight, themeDark],
    langs: [],
    engine: createJavaScriptRegexEngine(),
  });
  return highlighterPromise;
}

/**
 * 归一化语言名并取别名对应的语言包。返回 null 表示这门语言不预置，
 * 调用方退化成纯文本，而不是让 shiki 抛错把整条消息渲染打挂。
 */
function normalizeLanguage(raw: string): string {
  const key = raw.trim().toLowerCase();
  return LANG_ALIASES[key] ?? key;
}

async function highlight(code: string, language: string): Promise<ThemedToken[][] | null> {
  const loader = LANG_LOADERS[language];
  if (!loader) return null;

  const cacheKey = `${language}\u0000${code}`;
  const cached = tokenCache.get(cacheKey);
  if (cached) return cached;

  try {
    const highlighter = await getHighlighter();
    let loading = langLoads.get(language);
    if (!loading) {
      loading = loader().then((mod) => highlighter.loadLanguage(mod.default));
      langLoads.set(language, loading);
    }
    await loading;

    const result = highlighter.codeToTokens(code, {
      lang: language,
      themes: { light: "vitesse-light", dark: "vitesse-dark" },
    });

    if (tokenCache.size >= CACHE_LIMIT) {
      const oldest = tokenCache.keys().next().value;
      if (oldest !== undefined) tokenCache.delete(oldest);
    }
    tokenCache.set(cacheKey, result.tokens);
    return result.tokens;
  } catch {
    // 语言包加载失败或语法不认识：退回纯文本，不影响消息其余部分
    langLoads.delete(language);
    return null;
  }
}

/** 复制。navigator.clipboard 在极少数环境下会被拒，兜底走 execCommand */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 落到兜底
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

function ToolButton({
  label,
  active,
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      className={cn(
        "flex items-center gap-1 rounded-md px-1.5 py-1 text-meta transition-colors",
        active
          ? "bg-accent text-foreground"
          : "text-muted-foreground hover:bg-accent hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

export function CodeBlock({ language, code }: { language: string; code: string }) {
  const [wrap, setWrap] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [tokens, setTokens] = useState<ThemedToken[][] | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const lang = normalizeLanguage(language);
  const lines = useMemo(() => code.replace(/\n$/, "").split("\n"), [code]);
  const collapsible = lines.length > MAX_LINES;

  useEffect(() => {
    let live = true;
    setTokens(null);
    void highlight(code, lang).then((result) => {
      if (live) setTokens(result);
    });
    return () => {
      live = false;
    };
  }, [code, lang]);

  useEffect(() => {
    return () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    };
  }, []);

  const onCopy = useCallback(() => {
    void copyText(code).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 1800);
    });
  }, [code]);

  const label = LANG_LABELS[lang] ?? (lang || "text");
  const dot = LANG_DOTS[lang];
  const clamped = collapsible && !expanded;

  return (
    <div className="code-block group/code my-3 overflow-hidden rounded-xl border border-border/70 bg-card shadow-[0_1px_2px_rgba(0,0,0,0.04)] transition-colors hover:border-border">
      <div className="flex items-center gap-2 border-b border-border/70 bg-foreground/[0.045] px-2.5 py-1.5">
        <span
          className="size-2 shrink-0 rounded-full"
          style={{ background: dot ?? "var(--muted-2)" }}
          aria-hidden
        />
        <span className="font-mono text-meta lowercase tracking-wide text-muted-foreground">
          {label}
        </span>
        {lines.length > 1 && (
          <span className="text-meta text-muted-2 tabular-nums">{lines.length} 行</span>
        )}

        <div className="flex-1" />

        <div className="flex items-center gap-0.5">
          <ToolButton label={wrap ? "取消自动换行" : "自动换行"} active={wrap} onClick={() => setWrap(!wrap)}>
            <WrapText className="size-3.5" />
          </ToolButton>
          <ToolButton label={copied ? "已复制" : "复制代码"} onClick={onCopy}>
            {copied ? (
              <>
                <Check className="size-3.5 text-success" />
                <span className="text-success">已复制</span>
              </>
            ) : (
              <Copy className="size-3.5" />
            )}
          </ToolButton>
        </div>
      </div>

      <div
        className={cn(
          "code-block-body relative overflow-auto",
          clamped && "max-h-[19rem]",
        )}
      >
        <pre
          className={cn(
            "code-block-pre w-full font-mono text-caption leading-[1.65]",
            wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre",
          )}
        >
          <code className="block">
            {tokens
              ? tokens.map((line, i) => (
                  <span key={i} className={cn("block w-fit min-w-full px-3.5", wrap && "w-full")}>
                    {line.length === 0 ? (
                      <span> </span>
                    ) : (
                      line.map((token, j) => (
                        <span key={j} className="shiki-tok" style={token.htmlStyle}>
                          {token.content}
                        </span>
                      ))
                    )}
                  </span>
                ))
              : lines.map((line, i) => (
                  <span key={i} className={cn("block w-fit min-w-full px-3.5", wrap && "w-full")}>
                    {line || " "}
                  </span>
                ))}
          </code>
        </pre>
        {clamped && (
          <div className="pointer-events-none sticky bottom-0 h-12 w-full bg-gradient-to-t from-card via-card/80 to-transparent" />
        )}
      </div>

      {collapsible && (
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="flex w-full items-center justify-center gap-1 border-t border-border/60 bg-muted/30 py-1 text-meta text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          {expanded ? (
            <>
              <ChevronUp className="size-3" />
              收起
            </>
          ) : (
            <>
              <ChevronDown className="size-3" />
              展开全部 {lines.length} 行
            </>
          )}
        </button>
      )}
    </div>
  );
}

/** react-markdown 的 node 带位置信息：单行就是行内代码，其余交给代码块 */
function isInlineCode(node: unknown): boolean {
  const position = (node as { position?: { start: { line: number }; end: { line: number } } } | undefined)
    ?.position;
  if (!position) return false;
  return position.start.line === position.end.line;
}

function childrenToText(children: ReactNode): string {
  if (typeof children === "string") return children;
  if (typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(childrenToText).join("");
  if (children && typeof children === "object" && "props" in children) {
    return childrenToText((children.props as { children?: ReactNode }).children);
  }
  return "";
}

export const MarkdownCode = memo(function MarkdownCode({
  node,
  className,
  children,
}: {
  node?: unknown;
  className?: string;
  children?: ReactNode;
}) {
  if (isInlineCode(node)) {
    return <code className={className}>{children}</code>;
  }

  const language = /language-([^\s]+)/.exec(className ?? "")?.[1] ?? "";
  const code = childrenToText(children).replace(/\n$/, "");
  if (!code) return null;

  return <CodeBlock language={language} code={code} />;
});

/** 消息正文、文件预览、技能说明共用这一套接线，全站代码块只有一种长相 */
export const MARKDOWN_COMPONENTS = { code: MarkdownCode };
// 外壳和复制按钮由 MarkdownCode 自己负责，Streamdown 那套别重复叠一层
export const MARKDOWN_CONTROLS = { code: false };
