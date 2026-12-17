<#
.SYNOPSIS
  小贴（Xiaotie）体检脚本：检查插件安装、本地桥与悬浮贴是否在线。

.DESCRIPTION
  只读检查，不修改任何文件：
    1) profile 的 package.json 里有 @local/xiaotie 依赖与 bundle；
    2) %LOCALAPPDATA%\DSH\Xiaotie\bridge.json 存在且 /health 正常；
    3) 悬浮贴最近 5 秒内发过心跳；
    4) 打印当前展示的会话、阶段与最近活动。
  全部通过退出码 0，否则 1。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File xiaotie/scripts/verify.ps1
#>
[CmdletBinding()]
param(
    [string]$ProfileDir
)

$ErrorActionPreference = 'Stop'
$StateDir = if ($env:DSH_XIAOTIE_DIR) { $env:DSH_XIAOTIE_DIR } else { Join-Path $env:LOCALAPPDATA 'DSH\Xiaotie' }
$BridgeFile = Join-Path $StateDir 'bridge.json'
$fail = 0

function Ok([string]$Text) { Write-Host ('  [通过] ' + $Text) -ForegroundColor Green }
function Bad([string]$Text) { Write-Host ('  [失败] ' + $Text) -ForegroundColor Red; $script:fail++ }
function Info([string]$Text) { Write-Host ('  [信息] ' + $Text) -ForegroundColor Gray }

Write-Host ''
Write-Host '小贴（Xiaotie）体检' -ForegroundColor Cyan
Write-Host '----------------------------------------' -ForegroundColor DarkGray

# 1) profile 安装状态
$profile = if ($ProfileDir) { $ProfileDir } elseif ($env:DSH_PROFILE_DIR) { $env:DSH_PROFILE_DIR } else { Join-Path $HOME '.dsh\profiles\desktop' }
$pkgPath = Join-Path $profile 'package.json'
if (-not (Test-Path -LiteralPath $pkgPath)) {
    Bad "找不到 profile：$pkgPath"
} else {
    $pkg = Get-Content -LiteralPath $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $dep = $null
    if ($pkg.dependencies) { $dep = $pkg.dependencies.'@local/xiaotie' }
    if ($dep) { Ok "profile 依赖已声明（$dep）" } else { Bad 'profile dependencies 缺少 @local/xiaotie' }
    $bundles = @()
    if ($pkg.dsh -and $pkg.dsh.profile -and $pkg.dsh.profile.bundles) { $bundles = @($pkg.dsh.profile.bundles) }
    if ($bundles -contains '@local/xiaotie') { Ok 'profile bundles 已启用 @local/xiaotie' } else { Bad 'profile bundles 未包含 @local/xiaotie' }
}

# 2) bridge.json 与 /health
if (-not (Test-Path -LiteralPath $BridgeFile)) {
    Bad "找不到桥接文件：$BridgeFile（DSH 是否已启动并加载插件？）"
} else {
    $bridge = Get-Content -LiteralPath $BridgeFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $port = [int]$bridge.port
    $token = [string]$bridge.token
    Ok "bridge.json 存在：port=$port pid=$($bridge.pid)"
    Info "DSH 可执行文件：$($bridge.exePath)"
    try {
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -UseBasicParsing -TimeoutSec 3
        if ($health.ok) { Ok '/health 正常' } else { Bad '/health 返回异常' }
    } catch {
        Bad "连不上本地桥：$($_.Exception.Message)"
    }

    # 3) 贴是否在线
    try {
        $state = Invoke-RestMethod -Uri "http://127.0.0.1:$port/state" -Headers @{ 'x-xiaotie-token' = $token } -UseBasicParsing -TimeoutSec 3
        if ($state.overlay -and $state.overlay.connected) {
            Ok "悬浮贴在线（最近心跳 $($state.overlay.lastSeenAt)）"
        } else {
            Bad '悬浮贴未发心跳（可能被关闭或尚未启动）'
        }
        $cur = $state.current
        if ($cur) {
            $phase = if ($cur.phase -eq 'working') { '工作中' } else { '空闲' }
            Info "当前会话：$($cur.title)（$phase，最近活动：$($cur.activity)）"
            if ($cur.pendingApprovals -gt 0) { Info "待处理审批：$($cur.pendingApprovals)" }
        } else {
            Info '当前没有会话'
        }
    } catch {
        Bad "读取 /state 失败：$($_.Exception.Message)"
    }
}

# 4) 日志位置
Info "贴日志：$StateDir\overlay.log"
Info "插件日志：$StateDir\plugin.log"

Write-Host '----------------------------------------' -ForegroundColor DarkGray
if ($fail -eq 0) {
    Write-Host '结论：全部通过，小贴应在运行中。' -ForegroundColor Green
    exit 0
}
Write-Host "结论：$fail 项未通过，见上。" -ForegroundColor Red
exit 1
