# 临时启动器：双击桌面快捷方式即可打开 My Agent（正式打包前使用）
# 渲染层源码有改动时会先自动重建，避免打开的是旧代码。

param(
  [string]$ProjectDir
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$electron = Join-Path $root "node_modules\electron\dist\electron.exe"
$distIndex = Join-Path $root "src\renderer\dist\index.html"
$rendererRoot = Join-Path $root "src\renderer"

function Show-Failure([string]$message) {
  Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
  [System.Windows.Forms.MessageBox]::Show(
    $message,
    "My Agent 启动失败",
    [System.Windows.Forms.MessageBoxButtons]::OK,
    [System.Windows.Forms.MessageBoxIcon]::Error
  ) | Out-Null
}

try {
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

  # 判断是否需要重建：产物不存在，或渲染层源码比产物新
  $needBuild = -not (Test-Path $distIndex)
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
    $needBuild = $null -ne $newer
  }

  if ($needBuild) {
    if (-not (Test-Path $npmCmd)) {
      throw "找不到 npm，无法构建渲染层。请确认 Node.js 已安装并在 PATH 中。"
    }
    # 用 Start-Process 取退出码：直接 & npm 时，PowerShell 5.1 会把 vite 写到
    # stderr 的警告当成终止性错误，导致构建成功也被判为失败
    $buildOut = Join-Path $env:TEMP "my-agent-build.log"
    $buildErr = Join-Path $env:TEMP "my-agent-build.err.log"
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
  }

  $target = if ($ProjectDir) { $ProjectDir } else { $root }
  Start-Process -FilePath $electron `
    -ArgumentList "`"$root`" --project `"$target`"" `
    -WorkingDirectory $root
} catch {
  Show-Failure $_.Exception.Message
}
