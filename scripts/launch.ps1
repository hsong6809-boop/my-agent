# 临时启动器：双击桌面快捷方式即可打开 lian code（正式打包前使用）
# 职责：判断渲染层是否需要重建、清掉占着单实例锁的旧实例、把窗口拉到前台。
# 失败时把细节写进日志并弹窗，避免隐藏窗口模式下“双击没反应”。

param(
  [string]$ProjectDir
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$electron = Join-Path $root "node_modules\electron\dist\electron.exe"
$rendererRoot = Join-Path $root "src\renderer"
$distIndex = Join-Path $rendererRoot "dist\index.html"
$logPath = Join-Path $env:TEMP "lian-code-launch.log"
$buildOut = Join-Path $env:TEMP "lian-code-build.log"
$buildErr = Join-Path $env:TEMP "lian-code-build.err.log"
$lockPath = Join-Path $env:TEMP "lian-code-launch.lock"

function Write-LaunchLog([string]$message) {
  $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $message
  Add-Content -Path $logPath -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
}

function Show-Failure([string]$message) {
  Write-LaunchLog ("失败：" + $message)
  try {
    Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
    [System.Windows.Forms.MessageBox]::Show(
      ($message + "`n`n详细日志：`n" + $logPath),
      "lian code 启动失败",
      [System.Windows.Forms.MessageBoxButtons]::OK,
      [System.Windows.Forms.MessageBoxIcon]::Error
    ) | Out-Null
  } catch {}
}

# 同一时刻只允许一个启动器，防止连点触发并发构建
$lock = $null
try {
  $lock = [System.IO.File]::Open($lockPath, "CreateNew", "Write", "None")
} catch {
  Write-LaunchLog "已有启动器正在运行，本次请求忽略"
  exit
}

try {
  Write-LaunchLog "=== 启动请求 ==="

  if (-not (Test-Path $electron)) {
    throw "找不到 electron。请先在项目目录执行 npm install。`n`n$electron"
  }

  # 新建的桌面快捷方式可能不带 node 环境，先兜底把 node 目录接上
  $npmCmd = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source
  if (-not $npmCmd) { $npmCmd = "C:\Users\24345\nodejs\npm.cmd" }
  if (Test-Path $npmCmd) {
    $nodeDir = Split-Path -Parent $npmCmd
    if (($env:PATH -split ';') -notcontains $nodeDir) {
      $env:PATH = "$nodeDir;$env:PATH"
    }
  }

  # 1. 判断渲染层产物是否落后于源码
  $needBuild = -not (Test-Path $distIndex)
  $reason = "产物不存在"
  if (-not $needBuild) {
    $distTime = (Get-Item $distIndex).LastWriteTimeUtc
    $extensions = @(".ts", ".tsx", ".css", ".html")
    $newer = Get-ChildItem $rendererRoot -Recurse -File -ErrorAction SilentlyContinue |
      Where-Object {
        $extensions -contains $_.Extension -and
        $_.FullName -notlike "*\dist\*" -and
        $_.LastWriteTimeUtc -gt $distTime
      } |
      Select-Object -First 1
    if (-not $newer) {
      foreach ($cfg in @("vite.config.ts", "package.json", "src\renderer\index.html")) {
        $candidate = Join-Path $root $cfg
        if ((Test-Path $candidate) -and ((Get-Item $candidate).LastWriteTimeUtc -gt $distTime)) {
          $newer = Get-Item $candidate
          break
        }
      }
    }
    if ($newer) {
      $needBuild = $true
      $reason = "源码较新：" + $newer.Name
    }
  }

  # 2. 处理已有实例：单实例锁会让新进程直接退出，看起来就像“启动不了”
  $running = @(Get-Process electron -ErrorAction SilentlyContinue | Where-Object {
    try { $_.Path -eq $electron } catch { $false }
  })
  if ($running.Count -gt 0) {
    $distBuiltAt = if (Test-Path $distIndex) { (Get-Item $distIndex).LastWriteTime } else { Get-Date "2000-01-01" }
    $startedAt = ($running | Measure-Object -Property StartTime -Minimum).Minimum
    $stale = $startedAt -lt $distBuiltAt
    if (-not $needBuild -and -not $stale) {
      # 实例加载的就是当前产物，直接把窗口拉到前台即可
      Write-LaunchLog "已有实例运行中且版本一致，仅聚焦窗口，不重启"
      $needBuild = $false
      $focusOnly = $true
    } else {
      Write-LaunchLog ("旧实例需要替换（构建时间 " + $distBuiltAt + "，实例启动于 " + $startedAt + "）")
      $running | Stop-Process -Force -ErrorAction SilentlyContinue
      Start-Sleep -Milliseconds 1200
      $focusOnly = $false
    }
  } else {
    $focusOnly = $false
  }

  # 3. 按需重建
  if ($needBuild) {
    if (-not (Test-Path $npmCmd)) {
      throw "找不到 npm，无法构建渲染层。请确认 Node.js 已安装并在 PATH 中。"
    }
    Write-LaunchLog ("开始构建渲染层（" + $reason + "）")
    # 用 Start-Process 取退出码：直接 & npm 时，PowerShell 5.1 会把 vite 写到
    # stderr 的警告当成终止性错误，导致构建成功也被判为失败
    $proc = Start-Process -FilePath $npmCmd `
      -ArgumentList "run", "build" `
      -WorkingDirectory $root `
      -WindowStyle Hidden `
      -Wait -PassThru `
      -RedirectStandardOutput $buildOut `
      -RedirectStandardError $buildErr
    if ($proc.ExitCode -ne 0) {
      $detail = (Get-Content $buildErr -ErrorAction SilentlyContinue | Select-Object -Last 5) -join "`n"
      throw "渲染层构建失败（退出码 $($proc.ExitCode)）。`n`n$detail`n`n完整日志：$buildErr"
    }
    if (-not (Test-Path $distIndex)) {
      throw "构建完成但找不到产物：$distIndex"
    }
    Write-LaunchLog ("构建完成，产物时间 " + (Get-Item $distIndex).LastWriteTime)
  } else {
    Write-LaunchLog ("产物已是最新：" + (Get-Item $distIndex).LastWriteTime)
  }

  # 4. 启动（或聚焦已运行的实例）
  if (-not $focusOnly) {
    $target = if ($ProjectDir) { $ProjectDir } else { $root }
    Write-LaunchLog ("启动 electron，项目目录 " + $target)
    Start-Process -FilePath $electron `
      -ArgumentList "`"$root`" --project `"$target`"" `
      -WorkingDirectory $root
  }

  # 5. 等主窗口出现后置顶，避免启动成功却没出现在前台
  try {
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class LianCodeWindow {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@ -ErrorAction SilentlyContinue
  } catch {}

  $deadline = (Get-Date).AddSeconds(25)
  $handle = [IntPtr]::Zero
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 400
    $proc = Get-Process electron -ErrorAction SilentlyContinue |
      Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } |
      Select-Object -First 1
    if ($proc) { $handle = $proc.MainWindowHandle; break }
  }
  if ($handle -ne [IntPtr]::Zero) {
    try {
      [LianCodeWindow]::ShowWindow($handle, 9) | Out-Null
      [LianCodeWindow]::SetForegroundWindow($handle) | Out-Null
      Write-LaunchLog "窗口已置顶"
    } catch {
      Write-LaunchLog ("置顶窗口失败：" + $_.Exception.Message)
    }
  } else {
    Write-LaunchLog "警告：25 秒内没有发现主窗口，请检查上面的构建与启动日志"
  }
} catch {
  Show-Failure $_.Exception.Message
} finally {
  if ($lock) {
    $lock.Close()
    Remove-Item $lockPath -Force -ErrorAction SilentlyContinue
  }
}
