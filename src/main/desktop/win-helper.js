const { AppError } = require("../lib/errors");
const { runScript } = require("./ps-runner");

// 内联 C#：user32 SendInput / EnumWindows / SetForegroundWindow / EnumDisplayMonitors。
// 每次调用在一个新的 powershell.exe 里 Add-Type 编译（不落临时文件），所以刻意避开 C# 6+ 语法。
const NATIVE_CS = `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public class LianDisplay {
  public long Id { get; set; }
  public string Name { get; set; }
  public int X { get; set; }
  public int Y { get; set; }
  public int Width { get; set; }
  public int Height { get; set; }
  public int Dpi { get; set; }
  public bool Primary { get; set; }
}

public class LianWindow {
  public long Id { get; set; }
  public string Title { get; set; }
  public string ProcessName { get; set; }
  public int X { get; set; }
  public int Y { get; set; }
  public int Width { get; set; }
  public int Height { get; set; }
  public bool Foreground { get; set; }
  public bool Minimized { get; set; }
}

public static class LianNative {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct MONITORINFOEX { public int CbSize; public RECT Monitor; public RECT Work; public uint Flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Device; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int Dx; public int Dy; public uint MouseData; public uint Flags; public uint Time; public IntPtr Extra; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort Vk; public ushort Scan; public uint Flags; public uint Time; public IntPtr Extra; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT Mouse; [FieldOffset(0)] public KEYBDINPUT Key; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint Type; public INPUTUNION Data; }

  public delegate bool MonitorProc(IntPtr monitor, IntPtr hdc, ref RECT rect, IntPtr data);
  public delegate bool WindowProc(IntPtr hwnd, IntPtr data);

  [DllImport("user32.dll", SetLastError = true)] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorProc proc, IntPtr data);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfoW(IntPtr monitor, ref MONITORINFOEX info);
  [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint dpiX, out uint dpiY);
  [DllImport("user32.dll")] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern bool EnumWindows(WindowProc proc, IntPtr data);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll")] static extern int GetWindowTextLengthW(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern IntPtr SetActiveWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint attach, uint attachTo, bool on);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);

  static bool processAware;
  static bool threadAware;

  public static bool ApplyAwareness() {
    try { processAware = SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { processAware = false; }
    try { threadAware = SetThreadDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero; } catch { threadAware = false; }
    return processAware || threadAware;
  }

  public static bool Aware() { return processAware || threadAware; }

  public static string AwarenessNotes() {
    return "process=" + (processAware ? "permonitorv2" : "denied") + ";thread=" + (threadAware ? "permonitorv2" : "denied");
  }

  static int MonitorDpi(IntPtr monitor) {
    uint dpiX = 0;
    uint dpiY = 0;
    try {
      if (GetDpiForMonitor(monitor, 0, out dpiX, out dpiY) != 0) return 96;
    } catch {
      return 96;
    }
    int dpi = (int)(dpiX > 0 ? dpiX : dpiY);
    return dpi > 0 ? dpi : 96;
  }

  public static List<LianDisplay> Displays() {
    List<LianDisplay> list = new List<LianDisplay>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr monitor, IntPtr hdc, ref RECT rect, IntPtr data) {
      MONITORINFOEX info = new MONITORINFOEX();
      info.CbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
      if (!GetMonitorInfoW(monitor, ref info)) return true;
      LianDisplay item = new LianDisplay();
      item.Id = monitor.ToInt64();
      item.Name = info.Device == null ? "" : info.Device;
      item.X = info.Monitor.Left;
      item.Y = info.Monitor.Top;
      item.Width = info.Monitor.Right - info.Monitor.Left;
      item.Height = info.Monitor.Bottom - info.Monitor.Top;
      item.Dpi = MonitorDpi(monitor);
      item.Primary = (info.Flags & 1u) == 1u;
      list.Add(item);
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static long ForegroundWindow() { return GetForegroundWindow().ToInt64(); }

  public static List<LianWindow> Windows(int limit) {
    List<LianWindow> list = new List<LianWindow>();
    IntPtr foreground = GetForegroundWindow();
    EnumWindows(delegate(IntPtr hwnd, IntPtr data) {
      if (list.Count >= limit) return false;
      if (!IsWindowVisible(hwnd)) return true;
      if (GetAncestor(hwnd, 2u) != hwnd) return true;
      int cloaked = 0;
      DwmGetWindowAttribute(hwnd, 14, out cloaked, 4);
      if (cloaked != 0) return true;
      int length = GetWindowTextLengthW(hwnd);
      if (length <= 0) return true;
      StringBuilder title = new StringBuilder(length + 2);
      if (GetWindowTextW(hwnd, title, title.Capacity) <= 0) return true;
      RECT rect;
      if (!GetWindowRect(hwnd, out rect)) return true;
      int width = rect.Right - rect.Left;
      int height = rect.Bottom - rect.Top;
      if (width < 40 || height < 30) return true;
      uint pid;
      GetWindowThreadProcessId(hwnd, out pid);
      string process = "";
      try {
        using (Process proc = Process.GetProcessById((int)pid)) { process = proc.ProcessName; }
      } catch {
        process = "";
      }
      LianWindow item = new LianWindow();
      item.Id = hwnd.ToInt64();
      item.Title = title.ToString();
      item.ProcessName = process;
      item.X = rect.Left;
      item.Y = rect.Top;
      item.Width = width;
      item.Height = height;
      item.Foreground = hwnd == foreground;
      item.Minimized = IsIconic(hwnd);
      list.Add(item);
      return true;
    }, IntPtr.Zero);
    list.Sort(delegate(LianWindow a, LianWindow b) {
      if (a.Foreground != b.Foreground) return a.Foreground ? -1 : 1;
      return string.CompareOrdinal(a.Title, b.Title);
    });
    return list;
  }

  public static bool Focus(long hwnd) {
    IntPtr handle = new IntPtr(hwnd);
    if (!IsWindow(handle)) return false;
    if (IsIconic(handle)) ShowWindow(handle, 9);
    if (SetForegroundWindow(handle)) return true;
    uint pid;
    uint other = GetWindowThreadProcessId(handle, out pid);
    if (other == 0) return false;
    uint self = GetCurrentThreadId();
    AttachThreadInput(self, other, true);
    BringWindowToTop(handle);
    SetActiveWindow(handle);
    SetForegroundWindow(handle);
    AttachThreadInput(self, other, false);
    return GetForegroundWindow() == handle;
  }

  static uint Submit(INPUT[] inputs) {
    return SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void MoveTo(int x, int y) {
    int left = GetSystemMetrics(76);
    int top = GetSystemMetrics(77);
    int width = GetSystemMetrics(78);
    int height = GetSystemMetrics(79);
    int ax = width > 1 ? (int)Math.Round((x - left) * 65535.0 / (width - 1)) : 0;
    int ay = height > 1 ? (int)Math.Round((y - top) * 65535.0 / (height - 1)) : 0;
    INPUT input = new INPUT();
    input.Type = 0;
    input.Data.Mouse.Dx = ax;
    input.Data.Mouse.Dy = ay;
    input.Data.Mouse.Flags = 0x8001u;
    if (Submit(new INPUT[] { input }) == 0) throw new InvalidOperationException("光标移动失败，目标窗口可能以更高权限运行");
  }

  static uint ButtonFlag(string button, bool down) {
    if (button == "right") return down ? 0x0008u : 0x0010u;
    if (button == "middle") return down ? 0x0020u : 0x0040u;
    return down ? 0x0002u : 0x0004u;
  }

  static void Press(string button, bool down) {
    INPUT input = new INPUT();
    input.Type = 0;
    input.Data.Mouse.Flags = ButtonFlag(button, down);
    if (Submit(new INPUT[] { input }) == 0) throw new InvalidOperationException("鼠标按键注入失败，目标窗口可能以更高权限运行");
  }

  public static void Click(int x, int y, string button, int count, int holdMs) {
    MoveTo(x, y);
    Thread.Sleep(20);
    for (int index = 0; index < count; index++) {
      Press(button, true);
      if (holdMs > 0) Thread.Sleep(holdMs);
      Press(button, false);
      if (index + 1 < count) Thread.Sleep(40);
    }
  }

  public static void Drag(int fromX, int fromY, int toX, int toY, int steps, int holdMs) {
    MoveTo(fromX, fromY);
    Thread.Sleep(30);
    Press("left", true);
    if (holdMs > 0) Thread.Sleep(holdMs);
    for (int index = 1; index <= steps; index++) {
      MoveTo(fromX + (toX - fromX) * index / steps, fromY + (toY - fromY) * index / steps);
      Thread.Sleep(12);
    }
    Press("left", false);
  }

  static bool IsExtended(int vk) {
    return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C || vk == 0x2C || vk == 0x90;
  }

  static void KeyEvent(int vk, bool up) {
    INPUT input = new INPUT();
    input.Type = 1;
    input.Data.Key.Vk = (ushort)vk;
    input.Data.Key.Flags = (up ? 2u : 0u) | (IsExtended(vk) ? 1u : 0u);
    if (Submit(new INPUT[] { input }) == 0) throw new InvalidOperationException("按键注入失败，目标窗口可能以更高权限运行");
  }

  public static void KeyCombo(int[] keys) {
    if (keys == null || keys.Length == 0) return;
    for (int index = 0; index < keys.Length; index++) KeyEvent(keys[index], false);
    for (int index = keys.Length - 1; index >= 0; index--) KeyEvent(keys[index], true);
  }

  public static int UnicodeText(string text) {
    if (text == null) return 0;
    List<INPUT> buffer = new List<INPUT>();
    int typed = 0;
    for (int index = 0; index < text.Length; index++) {
      INPUT down = new INPUT();
      down.Type = 1;
      down.Data.Key.Scan = text[index];
      down.Data.Key.Flags = 4u;
      INPUT up = new INPUT();
      up.Type = 1;
      up.Data.Key.Scan = text[index];
      up.Data.Key.Flags = 6u;
      buffer.Add(down);
      buffer.Add(up);
      typed++;
      if (buffer.Count >= 256) {
        Submit(buffer.ToArray());
        buffer.Clear();
      }
    }
    if (buffer.Count > 0) Submit(buffer.ToArray());
    return typed;
  }

  public static void Scroll(int x, int y, int delta, bool horizontal) {
    if (x >= 0 && y >= 0) {
      MoveTo(x, y);
      Thread.Sleep(20);
    }
    INPUT input = new INPUT();
    input.Type = 0;
    input.Data.Mouse.MouseData = unchecked((uint)delta);
    input.Data.Mouse.Flags = horizontal ? 0x1000u : 0x0800u;
    if (Submit(new INPUT[] { input }) == 0) throw new InvalidOperationException("滚轮注入失败，目标窗口可能以更高权限运行");
  }
}
`;

const MODIFIER_KEYS = Object.freeze({
  ctrl: 0x11,
  control: 0x11,
  shift: 0x10,
  alt: 0x12,
  win: 0x5b,
  meta: 0x5b,
});

const NAMED_KEYS = Object.freeze({
  enter: 0x0d,
  return: 0x0d,
  esc: 0x1b,
  escape: 0x1b,
  tab: 0x09,
  space: 0x20,
  backspace: 0x08,
  delete: 0x2e,
  del: 0x2e,
  insert: 0x2d,
  ins: 0x2d,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pagedown: 0x22,
  up: 0x26,
  down: 0x28,
  left: 0x25,
  right: 0x27,
  minus: 0xbd,
  equal: 0xbb,
  comma: 0xbc,
  period: 0xbe,
  slash: 0xbf,
  semicolon: 0xba,
  quote: 0xde,
  backslash: 0xdc,
  grave: 0xc0,
  capslock: 0x14,
  printscreen: 0x2c,
  numlock: 0x90,
  scrolllock: 0x91,
  plus: 0xbb,
});

function namedKey(token) {
  if (Object.prototype.hasOwnProperty.call(MODIFIER_KEYS, token)) return MODIFIER_KEYS[token];
  if (Object.prototype.hasOwnProperty.call(NAMED_KEYS, token)) return NAMED_KEYS[token];
  if (/^[a-z]$/.test(token)) return token.toUpperCase().charCodeAt(0);
  if (/^[0-9]$/.test(token)) return token.charCodeAt(0);
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(token)) return 0x70 + Number(token.slice(1)) - 1;
  if (/^numpad[0-9]$/.test(token)) return 0x60 + Number(token.slice(6));
  return null;
}

/**
 * 解析 "ctrl+shift+s" / "enter" / "alt+tab" 这类组合键，返回按序注入的虚拟键码。
 * 未识别的键名直接报 DESKTOP_INVALID_INPUT，绝不把原始字符串交给脚本。
 */
function parseKeyCombo(combo) {
  if (typeof combo !== "string" || !combo.trim()) {
    throw new AppError("DESKTOP_INVALID_INPUT", "keys 必须是非空字符串，例如 ctrl+c", { status: 400 });
  }
  const tokens = combo.toLowerCase().split("+").map((token) => token.trim()).filter(Boolean);
  if (!tokens.length || tokens.length > 4) {
    throw new AppError("DESKTOP_INVALID_INPUT", "快捷键最多 4 段，例如 ctrl+alt+delete", { status: 400, details: { combo } });
  }
  const virtualKeys = [];
  let baseCount = 0;
  for (const token of tokens) {
    const vk = namedKey(token);
    if (vk === null) {
      throw new AppError("DESKTOP_INVALID_INPUT", `无法识别的键名: ${token}`, { status: 400, details: { combo } });
    }
    if (!Object.prototype.hasOwnProperty.call(MODIFIER_KEYS, token)) baseCount += 1;
    virtualKeys.push(vk);
  }
  if (baseCount !== 1) {
    throw new AppError("DESKTOP_INVALID_INPUT", "快捷键必须包含且只包含一个非修饰键，例如 ctrl+c", { status: 400, details: { combo } });
  }
  return { virtualKeys, label: tokens.join("+") };
}

function mapDisplay(raw) {
  return {
    id: String(raw.Id),
    name: String(raw.Name ?? ""),
    x: Number(raw.X),
    y: Number(raw.Y),
    width: Number(raw.Width),
    height: Number(raw.Height),
    dpi: Number(raw.Dpi),
    primary: raw.Primary === true,
  };
}

function mapWindow(raw) {
  return {
    id: Number(raw.Id),
    title: String(raw.Title ?? ""),
    processName: String(raw.ProcessName ?? ""),
    bounds: { x: Number(raw.X), y: Number(raw.Y), width: Number(raw.Width), height: Number(raw.Height) },
    foreground: raw.Foreground === true,
    minimized: raw.Minimized === true,
  };
}

function unwrap(raw) {
  if (raw && raw.ok === false) {
    throw new AppError(raw.code || "DESKTOP_POWERSHELL_FAILED", raw.message || "桌面操作失败", {
      status: 400,
      details: { code: raw.code },
    });
  }
  return raw;
}

/**
 * 内联 C# 的前置块：编译 + 打开 Per-Monitor-V2 DPI 感知。
 * C# 源码随 payload 走 stdin，命令行只留 -EncodedCommand 的小脚本（不触 32K 上限）。
 */
function nativeBody(body) {
  return [
    "if ($P -eq $null) { $P = [pscustomobject]@{} }",
    "Add-Type -TypeDefinition ([string]$P.source) -Language CSharp",
    "[void][LianNative]::ApplyAwareness()",
    body,
  ].join("\n");
}

const SCREENSHOT_BODY = nativeBody([
  "$aware = [LianNative]::Aware()",
  "$displays = @([LianNative]::Displays())",
  "if ($displays.Count -eq 0) {",
  "  [pscustomobject]@{ ok = $false; code = 'DESKTOP_DISPLAY_NOT_FOUND'; message = '枚举不到任何显示器' } | ConvertTo-Json -Compress",
  "  return",
  "}",
  "$target = $null",
  "if ($P.displayId -ne $null) {",
  "  foreach ($item in $displays) { if ([string]$item.Id -eq [string]$P.displayId) { $target = $item; break } }",
  "  if ($null -eq $target) {",
  "    [pscustomobject]@{ ok = $false; code = 'DESKTOP_DISPLAY_NOT_FOUND'; message = \"找不到显示器 \" + [string]$P.displayId } | ConvertTo-Json -Compress",
  "    return",
  "  }",
  "} else {",
  "  foreach ($item in $displays) { if ($item.Primary) { $target = $item; break } }",
  "  if ($null -eq $target) { $target = $displays[0] }",
  "}",
  "if ($P.probe -eq $true) {",
  "  [pscustomobject]@{ ok = $true; probe = $true; aware = $aware; notes = [LianNative]::AwarenessNotes(); path = ''; width = 0; height = 0; display = $target; displays = $displays } | ConvertTo-Json -Compress -Depth 5",
  "  return",
  "}",
  "$path = [string]$P.path",
  "if ($path.Length -eq 0) {",
  "  [pscustomobject]@{ ok = $false; code = 'DESKTOP_INVALID_INPUT'; message = '缺少截图输出路径' } | ConvertTo-Json -Compress",
  "  return",
  "}",
  "$dir = [System.IO.Path]::GetDirectoryName($path)",
  "if ($dir -and -not [System.IO.Directory]::Exists($dir)) { [void][System.IO.Directory]::CreateDirectory($dir) }",
  "Add-Type -AssemblyName System.Drawing",
  "$bitmap = New-Object System.Drawing.Bitmap($target.Width, $target.Height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)",
  "try {",
  "  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)",
  "  try {",
  "    $graphics.CopyFromScreen($target.X, $target.Y, 0, 0, (New-Object System.Drawing.Size($target.Width, $target.Height)), [System.Drawing.CopyPixelOperation]::SourceCopy)",
  "  } finally { $graphics.Dispose() }",
  "  $bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)",
  "} finally { $bitmap.Dispose() }",
  "$info = Get-Item -LiteralPath $path",
  "[pscustomobject]@{ ok = $true; aware = $aware; notes = [LianNative]::AwarenessNotes(); path = $info.FullName; width = $target.Width; height = $target.Height; bytes = $info.Length; display = $target; displays = $displays } | ConvertTo-Json -Compress -Depth 5",
].join("\n"));

const LIST_WINDOWS_BODY = nativeBody([
  "$limit = 200",
  "if ($P.limit -ne $null) { $limit = [int]$P.limit }",
  "$windows = @([LianNative]::Windows($limit))",
  "[pscustomobject]@{ ok = $true; aware = [LianNative]::Aware(); count = $windows.Count; foreground = [LianNative]::ForegroundWindow(); windows = $windows } | ConvertTo-Json -Compress -Depth 5",
].join("\n"));

const FOCUS_WINDOW_BODY = nativeBody([
  "$id = [long]$P.windowId",
  "if (-not [LianNative]::Focus($id)) {",
  "  [pscustomobject]@{ ok = $false; code = 'DESKTOP_FOCUS_FAILED'; message = '无法把该窗口置前（窗口可能已关闭，或前台切换被系统拒绝）' } | ConvertTo-Json -Compress",
  "  return",
  "}",
  "[pscustomobject]@{ ok = $true; windowId = $id; foreground = [LianNative]::ForegroundWindow() } | ConvertTo-Json -Compress",
].join("\n"));

const CLICK_BODY = nativeBody([
  "[LianNative]::Click([int]$P.x, [int]$P.y, [string]$P.button, [int]$P.count, [int]$P.holdMs)",
  "[pscustomobject]@{ ok = $true; x = [int]$P.x; y = [int]$P.y; button = [string]$P.button; count = [int]$P.count } | ConvertTo-Json -Compress",
].join("\n"));

const DRAG_BODY = nativeBody([
  "[LianNative]::Drag([int]$P.fromX, [int]$P.fromY, [int]$P.toX, [int]$P.toY, [int]$P.steps, [int]$P.holdMs)",
  "[pscustomobject]@{ ok = $true; fromX = [int]$P.fromX; fromY = [int]$P.fromY; toX = [int]$P.toX; toY = [int]$P.toY; steps = [int]$P.steps } | ConvertTo-Json -Compress",
].join("\n"));

const TYPE_TEXT_BODY = nativeBody([
  "$typed = [LianNative]::UnicodeText([string]$P.text)",
  "[pscustomobject]@{ ok = $true; channel = 'unicode'; length = $typed } | ConvertTo-Json -Compress",
].join("\n"));

const KEY_BODY = nativeBody([
  "[LianNative]::KeyCombo([int[]]@($P.virtualKeys))",
  "[pscustomobject]@{ ok = $true; keys = [string]$P.combo } | ConvertTo-Json -Compress",
].join("\n"));

const SCROLL_BODY = nativeBody([
  "$horizontal = $false",
  "if ($P.horizontal -eq $true) { $horizontal = $true }",
  "[LianNative]::Scroll([int]$P.x, [int]$P.y, [int]$P.delta, $horizontal)",
  "[pscustomobject]@{ ok = $true; delta = [int]$P.delta; horizontal = $horizontal } | ConvertTo-Json -Compress",
].join("\n"));

const READ_CLIPBOARD_BODY = [
  "$text = ''",
  "try { $value = Get-Clipboard -Raw -ErrorAction Stop; if ($value -ne $null) { $text = [string]$value } } catch { $text = '' }",
  "[pscustomobject]@{ ok = $true; text = $text; length = $text.Length } | ConvertTo-Json -Compress",
].join("\n");

const WRITE_CLIPBOARD_BODY = [
  "$text = [string]$P.text",
  "if ($text.Length -eq 0) {",
  "  Add-Type -AssemblyName System.Windows.Forms",
  "  [System.Windows.Forms.Clipboard]::Clear()",
  "} else {",
  "  Set-Clipboard -Value $text",
  "}",
  "$back = ''",
  "try { $value = Get-Clipboard -Raw -ErrorAction Stop; if ($value -ne $null) { $back = [string]$value } } catch { $back = '' }",
  "[pscustomobject]@{ ok = $true; length = $text.Length; verified = ($back -eq $text) } | ConvertTo-Json -Compress",
].join("\n");

function assertWindows(platform = process.platform) {
  if (platform !== "win32") {
    throw new AppError("DESKTOP_UNSUPPORTED", "桌面自动化目前只支持 Windows", { status: 501, details: { platform } });
  }
}

/**
 * Windows 桌面底层操作封装（10 个）。
 * 坐标一律是「物理像素」；对外换算由 controller 负责。
 */
class WinHelper {
  constructor({ platform = process.platform, timeoutMs = 20_000 } = {}) {
    this.platform = platform;
    this.timeoutMs = timeoutMs;
  }

  /**
   * @param {string} body
   * @param {any} payload
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
   */
  async run(body, payload, options = {}) {
    assertWindows(this.platform);
    const { signal, timeoutMs } = options;
    return runScript(body, { payload: payload ?? {}, signal, timeoutMs: timeoutMs ?? this.timeoutMs });
  }

  async runNative(body, payload, context) {
    return this.run(body, { source: NATIVE_CS, ...(payload ?? {}) }, context);
  }

  /** @param {{ displayId?: string|null, path?: string, probe?: boolean }} [options] */
  async screenshot(options = {}, context = {}) {
    const { displayId = null, path = "", probe = false } = options;
    const raw = unwrap(await this.runNative(SCREENSHOT_BODY, { displayId, path, probe }, context));
    return {
      path: String(raw.path ?? ""),
      width: Number(raw.width) || 0,
      height: Number(raw.height) || 0,
      aware: raw.aware === true,
      notes: String(raw.notes ?? ""),
      display: mapDisplay(raw.display),
      displays: Array.isArray(raw.displays) ? raw.displays.map(mapDisplay) : [],
    };
  }

  /** @param {{ limit?: number }} [options] */
  async listWindows(options = {}, context = {}) {
    const { limit = 200 } = options;
    const raw = unwrap(await this.runNative(LIST_WINDOWS_BODY, { limit }, context));
    const windows = Array.isArray(raw.windows) ? raw.windows.map(mapWindow) : [];
    return { windows, count: windows.length, aware: raw.aware === true, foregroundWindowId: Number(raw.foreground) || 0 };
  }

  /** @param {{ windowId?: number }} [options] */
  async focusWindow(options = {}, context = {}) {
    const raw = unwrap(await this.runNative(FOCUS_WINDOW_BODY, { windowId: options.windowId }, context));
    return { windowId: Number(raw.windowId), foregroundWindowId: Number(raw.foreground) || 0 };
  }

  /** @param {{ x?: number, y?: number, button?: string, count?: number, holdMs?: number }} [options] */
  async click(options = {}, context = {}) {
    const { x, y, button = "left", count = 1, holdMs = 0 } = options;
    const raw = unwrap(await this.runNative(CLICK_BODY, { x, y, button, count, holdMs }, context));
    return { x: Number(raw.x), y: Number(raw.y), button: String(raw.button), count: Number(raw.count) };
  }

  /** @param {{ fromX?: number, fromY?: number, toX?: number, toY?: number, steps?: number, holdMs?: number, button?: string }} [options] */
  async drag(options = {}, context = {}) {
    const { fromX, fromY, toX, toY, steps = 20, holdMs = 120, button = "left" } = options;
    assertWindows(this.platform);
    if (button !== "left") {
      throw new AppError("DESKTOP_INVALID_INPUT", "拖拽只支持左键", { status: 400, details: { button } });
    }
    const raw = unwrap(await this.runNative(DRAG_BODY, { fromX, fromY, toX, toY, steps, holdMs }, context));
    return { fromX: Number(raw.fromX), fromY: Number(raw.fromY), toX: Number(raw.toX), toY: Number(raw.toY), steps: Number(raw.steps) };
  }

  /** @param {{ text?: string }} [options] */
  async typeText(options = {}, context = {}) {
    const raw = unwrap(await this.runNative(TYPE_TEXT_BODY, { text: options.text }, context));
    return { channel: "unicode", length: Number(raw.length) || 0 };
  }

  /** @param {{ combo?: string }} [options] */
  async key(options = {}, context = {}) {
    const parsed = parseKeyCombo(options.combo);
    const raw = unwrap(await this.runNative(KEY_BODY, { virtualKeys: parsed.virtualKeys, combo: parsed.label }, context));
    return { keys: String(raw.keys) };
  }

  /** @param {{ x?: number, y?: number, delta?: number, horizontal?: boolean }} [options] */
  async scroll(options = {}, context = {}) {
    const { x = -1, y = -1, delta = 0, horizontal = false } = options;
    const raw = unwrap(await this.runNative(SCROLL_BODY, { x, y, delta, horizontal }, context));
    return { delta: Number(raw.delta) || 0, horizontal: raw.horizontal === true };
  }

  async readClipboard(context = {}) {
    const raw = unwrap(await this.run(READ_CLIPBOARD_BODY, {}, context));
    return { text: String(raw.text ?? ""), length: Number(raw.length) || 0 };
  }

  /** @param {{ text?: string }} [options] */
  async writeClipboard(options = {}, context = {}) {
    const raw = unwrap(await this.run(WRITE_CLIPBOARD_BODY, { text: options.text }, context));
    return { length: Number(raw.length) || 0, verified: raw.verified === true };
  }
}

module.exports = { WinHelper, parseKeyCombo, assertWindows, NATIVE_CS };
