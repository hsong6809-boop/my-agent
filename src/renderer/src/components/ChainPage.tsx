export function ChainPage() {
  const url = new URL("chain-workspace.html", window.location.href);
  url.searchParams.set("embedded", "1");
  url.searchParams.set("theme", document.documentElement.classList.contains("dark") ? "dark" : "light");

  return (
    <div className="min-h-0 flex-1 bg-background">
      <iframe
        title="链路工作区"
        src={url.toString()}
        className="h-full w-full border-0 bg-transparent"
      />
    </div>
  );
}
