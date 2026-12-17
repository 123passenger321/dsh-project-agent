# PromptBridge 一键启动（PowerShell）
# 用法：
#   .\start.ps1                # 默认端口（配置里是 8765，被占用自动 +1）
#   .\start.ps1 -Port 9000     # 指定端口
#   .\start.ps1 -Demo          # 只做环境自检，不启动服务
param(
  [int]$Port = 0,
  [switch]$Demo,
  [switch]$Mock,
  [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$py = $env:PROMPTBRIDGE_PYTHON
if (-not (Test-Path $py)) {
  $cmd = Get-Command python -ErrorAction SilentlyContinue
  if (-not $cmd) { Write-Host "找不到 Python：请安装并加入 PATH，或设置环境变量 PROMPTBRIDGE_PYTHON。" -ForegroundColor Red; exit 1 }
  $py = $cmd.Source
}

Set-Location -LiteralPath $PSScriptRoot
$argsList = @('run.py')
if ($Port -gt 0) { $argsList += @('--port', "$Port") }
if ($Demo) { $argsList += '--demo' }
if ($Mock) { $argsList += '--mock' }
if ($NoBrowser) { $argsList += '--no-browser' }

Write-Host "使用 Python: $py" -ForegroundColor DarkGray
& $py @argsList
exit $LASTEXITCODE
