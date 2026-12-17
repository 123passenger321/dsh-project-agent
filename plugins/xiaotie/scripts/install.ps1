<#
.SYNOPSIS
  小贴（Xiaotie）Host 插件安装器。

.DESCRIPTION
  把 @local/xiaotie 挂进指定的 DSH profile，四步：
    1) 备份 profile 的 package.json 为 <文件名>.xiaotie-backup-<时间戳>；
    2) dependencies 写入 "@local/xiaotie": "link:<工作区>/xiaotie/plugin"（正斜杠）；
    3) dsh.profile.bundles 去重追加 @local/xiaotie；
    4) 在 <profile>/node_modules/@local 下创建指向插件目录的 junction。

  幂等：重复执行不会重复追加，也不会覆盖无关内容。
  写入前先备份，写入后重新解析校验，失败自动回滚。

.PARAMETER ProfileDir
  DSH profile 目录。默认取环境变量 DSH_PROFILE_DIR，否则 $HOME/.dsh/profiles/desktop。

.PARAMETER DryRun
  只演练：打印将做的改动，不写任何文件。

.PARAMETER Check
  只体检：检查当前安装状态，全部通过退出码 0，否则 1。

.PARAMETER Uninstall
  卸载：删除 junction，并从 dependencies / dsh.profile.bundles 移除本插件。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File xiaotie/scripts/install.ps1
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File xiaotie/scripts/install.ps1 -Check
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File xiaotie/scripts/install.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [string]$ProfileDir,
    [switch]$DryRun,
    [switch]$Check,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$PluginName = '@local/xiaotie'
$ScriptVersion = '0.1.0'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$script:ProblemCount = 0

# ---------------------------------------------------------------- 输出

function Write-Banner {
    Write-Host ''
    Write-Host ('小贴（Xiaotie）Host 插件安装器 v' + $ScriptVersion) -ForegroundColor Cyan
    Write-Host '--------------------------------------------------------' -ForegroundColor DarkGray
}

function Write-Ok([string]$Text) {
    Write-Host ('  [完成] ' + $Text) -ForegroundColor Green
}

function Write-Info([string]$Text) {
    Write-Host ('  [信息] ' + $Text) -ForegroundColor Gray
}

function Write-Plan([string]$Text) {
    Write-Host ('  [将做] ' + $Text) -ForegroundColor Yellow
}

function Write-Warn([string]$Text) {
    Write-Host ('  [注意] ' + $Text) -ForegroundColor Yellow
}

function Write-Bad([string]$Text) {
    Write-Host ('  [失败] ' + $Text) -ForegroundColor Red
    $script:ProblemCount = $script:ProblemCount + 1
}

# ---------------------------------------------------------------- 路径

function Convert-ToPosix([string]$Value) {
    if ($null -eq $Value) { return '' }
    return ($Value -replace '\\', '/')
}

function Resolve-Workspace {
    # PSScriptRoot 是 <工作区>/xiaotie/scripts
    $xiaotieDir = Split-Path -Parent $PSScriptRoot
    if ([string]::IsNullOrWhiteSpace($xiaotieDir)) {
        throw '无法从脚本位置推断 xiaotie 目录，请从 xiaotie/scripts 下运行本脚本'
    }
    $workspace = Split-Path -Parent $xiaotieDir
    if ([string]::IsNullOrWhiteSpace($workspace)) {
        throw '无法从脚本位置推断工作区目录，请从 xiaotie/scripts 下运行本脚本'
    }
    return [System.IO.Path]::GetFullPath($workspace)
}

function Resolve-TargetProfileDir {
    if (-not [string]::IsNullOrWhiteSpace($ProfileDir)) {
        return [System.IO.Path]::GetFullPath($ProfileDir)
    }
    if (-not [string]::IsNullOrWhiteSpace($env:DSH_PROFILE_DIR)) {
        return [System.IO.Path]::GetFullPath($env:DSH_PROFILE_DIR)
    }
    return [System.IO.Path]::Combine($HOME, '.dsh', 'profiles', 'desktop')
}

function Get-LinkPath([string]$TargetProfile) {
    return [System.IO.Path]::Combine($TargetProfile, 'node_modules', '@local', 'xiaotie')
}

# ---------------------------------------------------------------- JSON 读写

function New-Backup([string]$FilePath) {
    $directory = Split-Path -Parent $FilePath
    $leaf = Split-Path -Leaf $FilePath
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $base = $leaf + '.xiaotie-backup-' + $stamp
    $candidate = [System.IO.Path]::Combine($directory, $base)
    $index = 2
    while (Test-Path -LiteralPath $candidate) {
        $candidate = [System.IO.Path]::Combine($directory, ($base + '-' + $index))
        $index = $index + 1
    }
    Copy-Item -LiteralPath $FilePath -Destination $candidate -Force
    return $candidate
}

function Read-ProfilePackage([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) {
        throw ('找不到 profile 的 package.json：' + $Path + '（profile 可能不存在，请用 -ProfileDir 指定）')
    }
    $text = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
    $parsed = $null
    try {
        $parsed = $text | ConvertFrom-Json
    }
    catch {
        throw ('profile 的 package.json 不是合法 JSON：' + $Path + '（' + $_.Exception.Message + '）')
    }
    if ($null -eq $parsed) {
        throw ('profile 的 package.json 内容为空或不是对象：' + $Path)
    }
    return $parsed
}

function Write-ProfilePackage($Package, [string]$Path) {
    $json = $Package | ConvertTo-Json -Depth 100
    # 写盘前必须能重新解析，避免把 profile 写坏
    $null = $json | ConvertFrom-Json
    [System.IO.File]::WriteAllText($Path, ($json + [Environment]::NewLine), $Utf8NoBom)
}

function Get-JsonProperty($Object, [string]$Name) {
    if ($null -eq $Object) { return $null }
    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property) { return $null }
    return $property.Value
}

function Ensure-JsonObject($Parent, [string]$Name) {
    $existing = Get-JsonProperty $Parent $Name
    if ($null -ne $existing) { return $existing }
    $created = New-Object System.Management.Automation.PSCustomObject
    $Parent | Add-Member -NotePropertyName $Name -NotePropertyValue $created -Force
    return $created
}

function Get-BundleList($Package) {
    $dsh = Get-JsonProperty $Package 'dsh'
    if ($null -eq $dsh) { return @() }
    $profileNode = Get-JsonProperty $dsh 'profile'
    if ($null -eq $profileNode) { return @() }
    $bundles = Get-JsonProperty $profileNode 'bundles'
    if ($null -eq $bundles) { return @() }
    return @($bundles | Where-Object { $null -ne $_ })
}

# ---------------------------------------------------------------- 链接

function Test-IsReparsePoint([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if ($null -eq $item) { return $false }
    return (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
}

function Get-LinkTarget([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if ($null -eq $item) { return $null }
    $target = $null
    try {
        $target = $item.Target
    }
    catch {
        $target = $null
    }
    if ($null -eq $target) { return $null }
    if ($target -is [array]) { $target = $target[0] }
    return [string]$target
}

function Remove-Link([string]$Path) {
    try {
        [System.IO.Directory]::Delete($Path)
    }
    catch {
        Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    }
}

function Install-Link([string]$LinkPath, [string]$Target, [bool]$Preview) {
    $normalizedTarget = Convert-ToPosix $Target
    if (Test-Path -LiteralPath $LinkPath) {
        if (Test-IsReparsePoint $LinkPath) {
            $current = Get-LinkTarget $LinkPath
            if ($null -ne $current -and ((Convert-ToPosix $current) -ieq $normalizedTarget)) {
                Write-Ok ('node_modules 链接已就绪：' + $LinkPath + ' -> ' + $Target)
                return
            }
            if ($Preview) {
                Write-Plan ('将删除并重建链接：' + $LinkPath + ' -> ' + $Target)
                return
            }
            Remove-Link $LinkPath
        }
        else {
            throw ('目标路径已存在且不是链接，请先手工处理：' + $LinkPath)
        }
    }
    if ($Preview) {
        Write-Plan ('将创建 junction：' + $LinkPath + ' -> ' + $Target)
        return
    }
    $parent = Split-Path -Parent $LinkPath
    if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    try {
        New-Item -ItemType Junction -Path $LinkPath -Target $Target -ErrorAction Stop | Out-Null
    }
    catch {
        $output = & cmd.exe /c mklink /J "$LinkPath" "$Target" 2>&1
        if ($LASTEXITCODE -ne 0) {
            throw ('创建 junction 失败：' + $LinkPath + ' -> ' + $Target + '（' + ($output -join ' ') + '）')
        }
    }
    Write-Ok ('已创建 junction：' + $LinkPath + ' -> ' + $Target)
}

# ---------------------------------------------------------------- 三种模式

function Invoke-CheckMode([string]$ProfilePackagePath, [string]$PluginDir, [string]$LinkPath, [string]$LinkSpec) {
    Write-Host '安装状态体检（只读，不写任何文件）' -ForegroundColor Cyan

    if (Test-Path -LiteralPath (Join-Path $PluginDir 'package.json')) {
        Write-Ok ('插件目录存在：' + $PluginDir)
    }
    else {
        Write-Bad ('插件目录不完整，找不到 package.json：' + $PluginDir)
    }

    $package = $null
    try {
        $package = Read-ProfilePackage $ProfilePackagePath
        Write-Ok ('profile 的 package.json 存在：' + $ProfilePackagePath)
    }
    catch {
        Write-Bad $_.Exception.Message
    }

    if ($null -ne $package) {
        $dependencies = Get-JsonProperty $package 'dependencies'
        $current = Get-JsonProperty $dependencies $PluginName
        if ($null -ne $current -and ([string]$current) -ieq $LinkSpec) {
            Write-Ok ('dependencies 正确：' + $PluginName + ' = ' + $LinkSpec)
        }
        elseif ($null -eq $current) {
            Write-Bad ('dependencies 缺少 ' + $PluginName)
        }
        else {
            Write-Bad ('dependencies 中 ' + $PluginName + ' 为 ' + [string]$current + '，应为 ' + $LinkSpec)
        }

        $bundles = Get-BundleList $package
        if ($bundles -contains $PluginName) {
            Write-Ok ('dsh.profile.bundles 含 ' + $PluginName)
        }
        else {
            Write-Bad ('dsh.profile.bundles 缺少 ' + $PluginName)
        }
    }

    if (Test-Path -LiteralPath $LinkPath) {
        if (Test-IsReparsePoint $LinkPath) {
            $target = Get-LinkTarget $LinkPath
            if ($null -ne $target -and ((Convert-ToPosix $target) -ieq (Convert-ToPosix $PluginDir))) {
                Write-Ok ('node_modules 链接正确：' + $LinkPath + ' -> ' + $PluginDir)
            }
            elseif ($null -eq $target) {
                Write-Bad ('node_modules 链接无法解析：' + $LinkPath)
            }
            else {
                Write-Bad ('node_modules 链接指向 ' + $target + '，应为 ' + $PluginDir)
            }
        }
        else {
            Write-Bad ('node_modules 路径已存在但不是链接：' + $LinkPath)
        }
    }
    else {
        Write-Bad ('node_modules 链接不存在：' + $LinkPath)
    }

    Write-Host ''
    if ($script:ProblemCount -eq 0) {
        Write-Host '体检通过：小贴插件已正确安装。' -ForegroundColor Green
        return 0
    }
    Write-Host ('体检未通过：共 ' + $script:ProblemCount + ' 项问题。') -ForegroundColor Red
    return 1
}

function Invoke-InstallMode([string]$ProfilePackagePath, [string]$PluginDir, [string]$LinkPath, [string]$LinkSpec, [bool]$Preview) {
    $package = Read-ProfilePackage $ProfilePackagePath
    Write-Ok ('profile 的 package.json 存在：' + $ProfilePackagePath)

    $dependencies = Get-JsonProperty $package 'dependencies'
    $current = Get-JsonProperty $dependencies $PluginName
    $needsDependency = ($null -eq $current) -or (([string]$current) -ine $LinkSpec)

    $bundles = Get-BundleList $package
    $needsBundle = -not ($bundles -contains $PluginName)

    if ($Preview) {
        if ($needsDependency) { Write-Plan ('将写入 dependencies["' + $PluginName + '"] = "' + $LinkSpec + '"') }
        else { Write-Ok ('dependencies 已是 ' + $LinkSpec + '，无需修改') }
        if ($needsBundle) { Write-Plan ('将把 ' + $PluginName + ' 追加到 dsh.profile.bundles') }
        else { Write-Ok ('dsh.profile.bundles 已含 ' + $PluginName + '，无需修改') }
        Install-Link $LinkPath $PluginDir $true
        Write-Host ''
        Write-Host '演练结束：未写入任何文件。去掉 -DryRun 即可实际安装。' -ForegroundColor Yellow
        return 0
    }

    if ($needsDependency -or $needsBundle) {
        $backup = New-Backup $ProfilePackagePath
        Write-Info ('已备份 profile 的 package.json：' + $backup)
        try {
            $mutable = Read-ProfilePackage $ProfilePackagePath
            $mutableDependencies = Ensure-JsonObject $mutable 'dependencies'
            if ($null -eq (Get-JsonProperty $mutableDependencies $PluginName)) {
                $mutableDependencies | Add-Member -NotePropertyName $PluginName -NotePropertyValue $LinkSpec -Force
            }
            else {
                $mutableDependencies.PSObject.Properties[$PluginName].Value = $LinkSpec
            }
            $dsh = Ensure-JsonObject $mutable 'dsh'
            $profileNode = Ensure-JsonObject $dsh 'profile'
            $nextBundles = Get-BundleList $mutable
            if (-not ($nextBundles -contains $PluginName)) {
                $nextBundles = @($nextBundles + $PluginName)
            }
            if ($null -eq (Get-JsonProperty $profileNode 'bundles')) {
                $profileNode | Add-Member -NotePropertyName 'bundles' -NotePropertyValue $nextBundles -Force
            }
            else {
                $profileNode.PSObject.Properties['bundles'].Value = $nextBundles
            }

            Write-ProfilePackage $mutable $ProfilePackagePath

            # 写后校验：解析结果必须包含刚写的内容，否则回滚
            $verify = Read-ProfilePackage $ProfilePackagePath
            $verifyDependencies = Get-JsonProperty $verify 'dependencies'
            $verifyLink = Get-JsonProperty $verifyDependencies $PluginName
            $verifyBundles = Get-BundleList $verify
            if (([string]$verifyLink) -ine $LinkSpec -or -not ($verifyBundles -contains $PluginName)) {
                Copy-Item -LiteralPath $backup -Destination $ProfilePackagePath -Force
                throw ('写入后校验失败（依赖或 bundles 未就位），已回滚到备份：' + $backup)
            }
            if ($needsDependency) { Write-Ok ('已写入 dependencies["' + $PluginName + '"] = "' + $LinkSpec + '"') }
            else { Write-Ok ('dependencies 已含 ' + $PluginName + '，未重复写入') }
            if ($needsBundle) { Write-Ok ('已把 ' + $PluginName + ' 追加到 dsh.profile.bundles（共 ' + $verifyBundles.Count + ' 项）') }
            else { Write-Ok ('dsh.profile.bundles 已含 ' + $PluginName + '，未重复追加') }
        }
        catch {
            $message = $_.Exception.Message
            if (-not ($message -like '*已回滚*')) {
                Copy-Item -LiteralPath $backup -Destination $ProfilePackagePath -Force
                $message = $message + '（已回滚到备份 ' + $backup + '）'
            }
            throw $message
        }
    }
    else {
        Write-Ok ('dependencies 与 dsh.profile.bundles 均已含 ' + $PluginName + '，无需修改')
    }

    Install-Link $LinkPath $PluginDir $false

    Write-Host ''
    Write-Host '安装完成：请重启 DSH 后生效。' -ForegroundColor Green
    Write-Host '  1) 完全退出 DSH（含托盘图标），再重新打开；' -ForegroundColor Gray
    Write-Host '  2) 启动后约 1.2 秒会自动拉起小贴悬浮窗；' -ForegroundColor Gray
    Write-Host '  3) 状态文件：%LOCALAPPDATA%/DSH/Xiaotie/bridge.json。' -ForegroundColor Gray
    Write-Host '  卸载：xiaotie/scripts/uninstall.ps1（或 install.ps1 -Uninstall）。' -ForegroundColor Gray
    return 0
}

function Invoke-UninstallMode([string]$ProfilePackagePath, [string]$PluginDir, [string]$LinkPath, [bool]$Preview) {
    $package = Read-ProfilePackage $ProfilePackagePath
    Write-Ok ('profile 的 package.json 存在：' + $ProfilePackagePath)

    $dependencies = Get-JsonProperty $package 'dependencies'
    $hasDependency = $null -ne (Get-JsonProperty $dependencies $PluginName)
    $bundles = Get-BundleList $package
    $hasBundle = $bundles -contains $PluginName

    $linkOwned = $false
    if (Test-Path -LiteralPath $LinkPath) {
        $target = Get-LinkTarget $LinkPath
        if ($null -ne $target -and ((Convert-ToPosix $target) -ieq (Convert-ToPosix $PluginDir))) { $linkOwned = $true }
    }

    if ($Preview) {
        if ($hasDependency) { Write-Plan ('将删除 dependencies["' + $PluginName + '"]') } else { Write-Info ('dependencies 本就不含 ' + $PluginName) }
        if ($hasBundle) { Write-Plan ('将从 dsh.profile.bundles 删除 ' + $PluginName) } else { Write-Info ('dsh.profile.bundles 本就不含 ' + $PluginName) }
        if ($linkOwned) { Write-Plan ('将删除 node_modules 链接：' + $LinkPath) } else { Write-Info 'node_modules 链接不存在或不属于本插件，保持原样' }
        Write-Host ''
        Write-Host '演练结束：未写入任何文件。' -ForegroundColor Yellow
        return 0
    }

    if ($hasDependency -or $hasBundle) {
        $backup = New-Backup $ProfilePackagePath
        Write-Info ('已备份 profile 的 package.json：' + $backup)
        $mutable = Read-ProfilePackage $ProfilePackagePath
        $mutableDependencies = Get-JsonProperty $mutable 'dependencies'
        if ($null -ne $mutableDependencies) {
            $property = $mutableDependencies.PSObject.Properties[$PluginName]
            if ($null -ne $property) { $mutableDependencies.PSObject.Properties.Remove($PluginName) }
        }
        $dsh = Get-JsonProperty $mutable 'dsh'
        $profileNode = Get-JsonProperty $dsh 'profile'
        if ($null -ne $profileNode) {
            $nextBundles = @((Get-BundleList $mutable) | Where-Object { $_ -ne $PluginName })
            if ($null -ne (Get-JsonProperty $profileNode 'bundles')) {
                $profileNode.PSObject.Properties['bundles'].Value = $nextBundles
            }
        }
        Write-ProfilePackage $mutable $ProfilePackagePath
        $verify = Read-ProfilePackage $ProfilePackagePath
        $verifyDependencies = Get-JsonProperty $verify 'dependencies'
        if ($null -ne (Get-JsonProperty $verifyDependencies $PluginName)) {
            Copy-Item -LiteralPath $backup -Destination $ProfilePackagePath -Force
            throw ('卸载后校验失败（dependencies 仍含 ' + $PluginName + '），已回滚：' + $backup)
        }
        Write-Ok ('已从 dependencies 与 dsh.profile.bundles 移除 ' + $PluginName)
    }
    else {
        Write-Info ('profile 本就不含 ' + $PluginName + '，无需修改 package.json')
    }

    if ($linkOwned) {
        Remove-Link $LinkPath
        Write-Ok ('已删除 node_modules 链接：' + $LinkPath)
    }
    elseif (Test-Path -LiteralPath $LinkPath) {
        Write-Warn ('node_modules 链接不属于本插件，保留原样：' + $LinkPath)
    }

    Write-Host ''
    Write-Host '卸载完成：请重启 DSH 后生效。' -ForegroundColor Green
    Write-Host '  备份的 package.json 仍保留在 profile 目录下（*.xiaotie-backup-*），如需回滚请手工复制回去。' -ForegroundColor Gray
    return 0
}

# ---------------------------------------------------------------- 入口

$exitCode = 1
try {
    $workspace = Resolve-Workspace
    $pluginDir = [System.IO.Path]::Combine($workspace, 'xiaotie', 'plugin')
    $targetProfile = Resolve-TargetProfileDir
    $profilePackagePath = [System.IO.Path]::Combine($targetProfile, 'package.json')
    $linkPath = Get-LinkPath $targetProfile
    $linkSpec = 'link:' + (Convert-ToPosix $pluginDir)

    Write-Banner
    Write-Info ('工作区：' + $workspace)
    Write-Info ('插件目录：' + $pluginDir)
    Write-Info ('目标 profile：' + $targetProfile)
    if ($Uninstall) { Write-Info '执行模式：卸载' }
    elseif ($Check) { Write-Info '执行模式：体检（只读）' }
    elseif ($DryRun) { Write-Info '执行模式：演练（不写文件）' }
    else { Write-Info '执行模式：安装' }
    Write-Host ''

    if (-not (Test-Path -LiteralPath (Join-Path $pluginDir 'package.json'))) {
        throw ('插件目录不完整，找不到 package.json：' + $pluginDir)
    }

    if ($Check) {
        $exitCode = Invoke-CheckMode $profilePackagePath $pluginDir $linkPath $linkSpec
    }
    elseif ($Uninstall) {
        $exitCode = Invoke-UninstallMode $profilePackagePath $pluginDir $linkPath ([bool]$DryRun)
    }
    else {
        $exitCode = Invoke-InstallMode $profilePackagePath $pluginDir $linkPath $linkSpec ([bool]$DryRun)
    }
}
catch {
    Write-Bad $_.Exception.Message
    Write-Host ''
    Write-Host '操作失败，未完成的改动请按上面的提示处理。' -ForegroundColor Red
    $exitCode = 1
}

exit $exitCode
