<#
.SYNOPSIS
  小贴（Xiaotie）Host 插件卸载器。

.DESCRIPTION
  等价于 install.ps1 -Uninstall：删除 profile 中指向插件目录的 junction，
  并从 package.json 的 dependencies / dsh.profile.bundles 移除 @local/xiaotie。
  改动前会自动备份 profile 的 package.json。

.PARAMETER ProfileDir
  DSH profile 目录。默认取环境变量 DSH_PROFILE_DIR，否则 $HOME/.dsh/profiles/desktop。

.PARAMETER DryRun
  只演练：打印将做的改动，不写任何文件。

.PARAMETER Check
  只体检：检查当前状态，全部通过退出码 0，否则 1。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File xiaotie/scripts/uninstall.ps1
#>
[CmdletBinding()]
param(
    [string]$ProfileDir,
    [switch]$DryRun,
    [switch]$Check
)

$ErrorActionPreference = 'Stop'

$installer = [System.IO.Path]::Combine($PSScriptRoot, 'install.ps1')
if (-not (Test-Path -LiteralPath $installer)) {
    Write-Host ('找不到安装器脚本：' + $installer) -ForegroundColor Red
    exit 1
}

$installerArgs = @{ Uninstall = $true }
if (-not [string]::IsNullOrWhiteSpace($ProfileDir)) { $installerArgs['ProfileDir'] = $ProfileDir }
if ($DryRun) { $installerArgs['DryRun'] = $true }
if ($Check) { $installerArgs['Check'] = $true }

try {
    & $installer @installerArgs
    exit $LASTEXITCODE
}
catch {
    Write-Host ('卸载失败：' + $_.Exception.Message) -ForegroundColor Red
    exit 1
}
