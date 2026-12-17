#requires -Version 5.1
<#
  小贴（Xiaotie）桌面悬浮贴 · Windows PowerShell 5.1 + WinForms + GDI+
  ------------------------------------------------------------------
  启动示例：
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File Xiaotie.ps1
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File Xiaotie.ps1 -Mock
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File Xiaotie.ps1 -BridgeFile "C:\...\bridge.json"

  说明：
  - 单实例（Global\DSH-Xiaotie-Overlay Mutex），已有实例时直接退出。
  - 无边框 / 置顶 / 不抢焦点（WS_EX_NOACTIVATE + ShowWithoutActivation）/ 无任务栏图标。
  - 状态圆点：DSH 未运行（红）/ 空闲（灰）/ 工作中（绿呼吸）/ 审批（琥珀）。
  - 数据来源：插件本地桥 GET /state（800ms）、POST /heartbeat（3s）、审批 POST /decision。
  - 位置、透明度、鼠标穿透、显示状态持久化到 <StateDir>\overlay.json；
    日志 <StateDir>\overlay.log（超过 1MB 时滚动为 overlay.log.1）。
  - -Mock 内置演示状态机，无需 DSH 即可验收截图。
#>

[CmdletBinding()]
param(
    # 演示模式：不连接 DSH，内置状态机轮转（空闲 → 工作中 → 审批 → 处理中）
    [switch]$Mock,
    # 桥接状态文件，默认 %LOCALAPPDATA%\DSH\Xiaotie\bridge.json；指定后状态目录取该文件所在目录
    [string]$BridgeFile = '',
    # 强制指定状态目录（overlay.json / overlay.log 所在目录）
    [string]$StateDir = '',
    # 演示状态机初始状态
    [ValidateSet('', 'idle', 'working', 'approval', 'processing', 'offline')]
    [string]$MockStage = '',
    # 轮询 / 心跳 / 桥接文件检测间隔（毫秒）
    [int]$PollMs = 800,
    [int]$HeartbeatMs = 3000,
    [int]$BridgeCheckMs = 2000,
    # 演示轮转间隔（毫秒），默认 6000
    [int]$MockCycleMs = 6000,
    # 联调/截图用：给单实例互斥体加后缀，允许同时跑第二个贴（正常使用不要传）
    [string]$InstanceTag = ''
)

$ErrorActionPreference = 'Stop'
$script:AppVersion = '0.1.0'
$script:StartTime = Get-Date
$script:Running = $true
$script:NewLine = [Environment]::NewLine

# ============================================================
# 路径 / 日志
# ============================================================

$script:ScriptDir = $PSScriptRoot
if ([string]::IsNullOrEmpty($script:ScriptDir)) {
    $script:ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}

function Get-DefaultStateDir {
    if ($env:DSH_XIAOTIE_DIR) { return $env:DSH_XIAOTIE_DIR }
    if ($env:LOCALAPPDATA) { return (Join-Path $env:LOCALAPPDATA 'DSH\Xiaotie') }
    return (Join-Path $env:USERPROFILE 'AppData\Local\DSH\Xiaotie')
}

if ($StateDir) {
    $script:StateDir = [System.IO.Path]::GetFullPath($StateDir)
} elseif ($BridgeFile) {
    $script:StateDir = Split-Path -Parent ([System.IO.Path]::GetFullPath($BridgeFile))
} else {
    $script:StateDir = Get-DefaultStateDir
}

if ($BridgeFile) {
    $script:BridgeFile = [System.IO.Path]::GetFullPath($BridgeFile)
} else {
    $script:BridgeFile = Join-Path $script:StateDir 'bridge.json'
}
$script:ConfigPath = Join-Path $script:StateDir 'overlay.json'
$script:LogPath = Join-Path $script:StateDir 'overlay.log'
$script:LogMaxBytes = 1MB

function Write-Log {
    param([string]$Level = 'INFO', [string]$Message = '')
    try {
        if (-not (Test-Path -LiteralPath $script:StateDir)) {
            New-Item -ItemType Directory -Force -Path $script:StateDir | Out-Null
        }
        if ((Test-Path -LiteralPath $script:LogPath) -and ((Get-Item -LiteralPath $script:LogPath).Length -gt $script:LogMaxBytes)) {
            $bak = "$($script:LogPath).1"
            Move-Item -LiteralPath $script:LogPath -Destination $bak -Force
        }
        $line = '{0} [{1}] {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss.fff'), $Level, $Message
        [System.IO.File]::AppendAllText($script:LogPath, ($line + $script:NewLine), (New-Object System.Text.UTF8Encoding $false))
    } catch { }
}

function Initialize-Directories {
    if (-not (Test-Path -LiteralPath $script:StateDir)) {
        New-Item -ItemType Directory -Force -Path $script:StateDir | Out-Null
    }
}

# ============================================================
# 配置（位置 / 透明度 / 穿透 / 显示状态）
# ============================================================

$script:Cfg = @{
    X                = $null
    Y                = $null
    Opacity          = 0.88
    ClickThrough     = $false
    Visible          = $true
    UserExpanded     = $false
    AutoShowOnNoPage = $true
    LayoutVersion    = 0
}

$script:Visible = $true
$script:Opacity = 0.88
$script:ClickThrough = $false
$script:UserExpanded = $false
$script:AutoShowOnNoPage = $true
$script:LastSavedPos = ''
$script:LayoutMigrated = $false

function Load-Config {
    try {
        if (-not (Test-Path -LiteralPath $script:ConfigPath -PathType Leaf)) { return }
        $raw = [System.IO.File]::ReadAllText($script:ConfigPath, [System.Text.Encoding]::UTF8)
        if (-not $raw) { return }
        $j = $raw | ConvertFrom-Json
        if ($null -ne $j.x) { $script:Cfg.X = [int]$j.x }
        if ($null -ne $j.y) { $script:Cfg.Y = [int]$j.y }
        if ($null -ne $j.opacity) { $script:Cfg.Opacity = [double]$j.opacity }
        if ($null -ne $j.clickThrough) { $script:Cfg.ClickThrough = [bool]$j.clickThrough }
        if ($null -ne $j.visible) { $script:Cfg.Visible = [bool]$j.visible }
        if ($null -ne $j.userExpanded) { $script:Cfg.UserExpanded = [bool]$j.userExpanded }
        if ($null -ne $j.autoShowOnNoPage) { $script:Cfg.AutoShowOnNoPage = [bool]$j.autoShowOnNoPage }
        if ($null -ne $j.layoutVersion) { $script:Cfg.LayoutVersion = [int]$j.layoutVersion }
        Write-Log 'INFO' "已读取配置：x=$($script:Cfg.X) y=$($script:Cfg.Y) opacity=$($script:Cfg.Opacity) clickThrough=$($script:Cfg.ClickThrough) visible=$($script:Cfg.Visible)"
    } catch {
        Write-Log 'WARN' "读取配置失败，使用默认值：$($_.Exception.Message)"
    }
}

function Save-Config {
    try {
        if (-not $script:Form) { return }
        $cfg = [ordered]@{
            schema           = 1
            x                = [int]$script:Form.Location.X
            y                = [int]$script:Form.Location.Y
            opacity          = [Math]::Round([double]$script:Opacity, 3)
            clickThrough     = [bool]$script:ClickThrough
            visible          = [bool]$script:Visible
            userExpanded     = [bool]$script:UserExpanded
            autoShowOnNoPage = [bool]$script:AutoShowOnNoPage
            layoutVersion    = 2
            updatedAt        = (Get-Date).ToString('o')
        }
        $json = $cfg | ConvertTo-Json -Depth 4
        $tmp = "$($script:ConfigPath).tmp"
        [System.IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding $false))
        Move-Item -LiteralPath $tmp -Destination $script:ConfigPath -Force
        $script:LastSavedPos = "$($script:Form.Location.X),$($script:Form.Location.Y)"
    } catch {
        Write-Log 'WARN' "保存配置失败：$($_.Exception.Message)"
    }
}

# ============================================================
# 工具函数
# ============================================================

# 会话标题兜底：空值或纯 8 位 id 一律显示成「未命名会话」，不把内部 id 当标题
function Get-DisplayTitle {
    param([string]$Title)
    if ([string]::IsNullOrWhiteSpace($Title)) { return '未命名会话' }
    if ($Title -match '^[0-9a-fA-F]{8}$') { return '未命名会话' }
    return $Title
}

function Format-Duration {
    param([double]$Seconds)
    if ($Seconds -lt 0 -or [double]::IsNaN($Seconds)) { $Seconds = 0 }
    $t = [int][Math]::Floor($Seconds)
    if ($t -lt 60) { return "$t 秒" }
    if ($t -lt 3600) {
        $m = [int][Math]::Floor($t / 60)
        $s = $t % 60
        if ($s -eq 0) { return "$m 分" }
        return "$m 分 $s 秒"
    }
    $h = [int][Math]::Floor($t / 3600)
    $m2 = [int][Math]::Floor(($t % 3600) / 60)
    return "$h 时 $m2 分"
}

function ConvertTo-EpochSeconds {
    param($Value)
    if ($null -eq $Value) { return $null }
    try {
        if ($Value -is [string]) {
            if (-not $Value) { return $null }
            $dt = [DateTimeOffset]::Parse($Value, [System.Globalization.CultureInfo]::InvariantCulture)
            return ($dt.ToUnixTimeMilliseconds() / 1000.0)
        }
        $d = [double]$Value
        if ($d -le 0) { return $null }
        if ($d -gt 1e14) { return ($d / 1000000.0) }
        if ($d -gt 1e11) { return ($d / 1000.0) }
        return $d
    } catch { return $null }
}

# ============================================================
# 单实例
# ============================================================

function Acquire-SingleInstance {
    $created = $false
    $names = @('Global\DSH-Xiaotie-Overlay', 'Local\DSH-Xiaotie-Overlay')
    if (-not [string]::IsNullOrWhiteSpace($InstanceTag)) {
        $names = @("Global\DSH-Xiaotie-Overlay-$InstanceTag", "Local\DSH-Xiaotie-Overlay-$InstanceTag")
    }
    foreach ($name in $names) {
        try {
            $script:Mutex = [System.Threading.Mutex]::new($false, $name, [ref]$created)
            return [bool]$created
        } catch {
            Write-Log 'WARN' "创建互斥体 $name 失败：$($_.Exception.Message)"
        }
    }
    return $true
}

# ============================================================
# 桥接 HTTP 客户端
# ============================================================

$script:Bridge = @{
    Known     = $false
    Port      = 0
    Token     = ''
    Pid       = 0
    StartedAt = ''
    ExePath   = ''
    LastOk    = $null
}
$script:BridgeStamp = ''
$script:FailCount = 0
$script:HeartbeatFailing = $false

function Invoke-BridgeApi {
    param([string]$Method = 'GET', [string]$Path = '/state', $Body = $null)
    $uri = 'http://127.0.0.1:{0}{1}' -f $script:Bridge.Port, $Path
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    # 不用 Invoke-RestMethod：PowerShell 5.1 会按 Content-Type 猜编码，
    # 桥没写 charset 时中文会被当成 Latin-1 解成乱码；这里一律按 UTF-8 读原始字节。
    try {
        $req = [System.Net.HttpWebRequest]::Create($uri)
        $req.Method = $Method.ToUpperInvariant()
        $req.Timeout = 2000
        $req.ReadWriteTimeout = 2000
        $req.KeepAlive = $false
        [void]$req.Headers.Add('x-xiaotie-token', [string]$script:Bridge.Token)
        if ($null -ne $Body) {
            $payload = $utf8.GetBytes((($Body | ConvertTo-Json -Compress)))
            $req.ContentType = 'application/json; charset=utf-8'
            $req.ContentLength = $payload.Length
            $stream = $req.GetRequestStream()
            try { $stream.Write($payload, 0, $payload.Length) } finally { $stream.Close() }
        }
        $resp = $req.GetResponse()
        $status = 0
        $text = ''
        try {
            $status = [int]$resp.StatusCode
            $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), $utf8)
            try { $text = $reader.ReadToEnd() } finally { $reader.Close() }
        } finally { $resp.Close() }
        $data = $null
        if ($text -ne '') {
            try { $data = $text | ConvertFrom-Json } catch { $data = $null }
        }
        return @{ Ok = $true; Data = $data; HttpStatus = $status; Error = '' }
    } catch {
        $status = 0
        $text = ''
        try {
            $webResp = $_.Exception.Response
            if ($webResp) {
                $status = [int]$webResp.StatusCode
                $reader = New-Object System.IO.StreamReader($webResp.GetResponseStream(), $utf8)
                try { $text = $reader.ReadToEnd() } finally { $reader.Close() }
            }
        } catch { }
        return @{ Ok = $false; Data = $null; HttpStatus = $status; Error = $_.Exception.Message }
    }
}

function Set-OfflineUi {
    param([string]$Reason = '')
    $note = if ($script:Bridge.Known) { '桥已断开 · 每 2 秒自动重连' } else { '未检测到 DSH · 每 2 秒重试' }
    $script:Tasks = @()
    $script:RunningCount = 0
    if ($script:LastUiKind -ne 'offline') {
        Write-Log 'WARN' "进入「DSH 未运行」状态：$note $Reason"
        $script:LastUiKind = 'offline'
    }
    Apply-Ui @{
        Kind = 'offline'; Title = 'DSH 未运行'; Activity = $note
        Meta = '托盘菜单可打开 DSH'; StateLabel = 'DSH 未运行'
        SessionTitle = ''; Duration = ''
        HasApproval = $false; Tool = ''; Reason = ''; ApprovalMeta = ''
        Busy = $false; Expanded = $false
    }
}

function Update-BridgeBinding {
    # 每 2 秒检查 bridge.json：出现 / 变化（端口或 token）时重新绑定
    try {
        if (-not (Test-Path -LiteralPath $script:BridgeFile -PathType Leaf)) {
            if ($script:Bridge.Known) {
                Write-Log 'WARN' '桥接文件已消失，进入离线状态'
                $script:Bridge.Known = $false
                $script:FailCount = 3
                $script:BridgeStamp = ''
                Set-OfflineUi
            }
            return $false
        }
        $item = Get-Item -LiteralPath $script:BridgeFile
        $stamp = '{0}:{1}' -f $item.LastWriteTimeUtc.Ticks, $item.Length
        if ($stamp -eq $script:BridgeStamp -and $script:Bridge.Known) { return $true }
        $script:BridgeStamp = $stamp
        $raw = [System.IO.File]::ReadAllText($script:BridgeFile, [System.Text.Encoding]::UTF8)
        if (-not $raw) { return $false }
        $obj = $raw | ConvertFrom-Json
        if (-not $obj.port -or -not $obj.token) { return $false }
        $changed = ([int]$obj.port -ne $script:Bridge.Port) -or ([string]$obj.token -ne $script:Bridge.Token)
        $script:Bridge.Port = [int]$obj.port
        $script:Bridge.Token = [string]$obj.token
        if ($obj.pid) { $script:Bridge.Pid = [int]$obj.pid }
        if ($obj.startedAt) { $script:Bridge.StartedAt = [string]$obj.startedAt }
        if ($obj.exePath) { $script:Bridge.ExePath = [string]$obj.exePath }
        $script:Bridge.Known = $true
        if ($changed) {
            Write-Log 'INFO' "已绑定桥接：port=$($script:Bridge.Port) pid=$($script:Bridge.Pid) exe=$($script:Bridge.ExePath)"
            $script:FailCount = 0
            $script:HeartbeatFailing = $false
            # 换了桥（插件重启）：完成序号从零开始，避免把上一轮的历史完成再弹一遍
            $script:LastCompletionSeq = $null
        }
        return $true
    } catch {
        Write-Log 'WARN' "读取桥接文件失败：$($_.Exception.Message)"
        return $false
    }
}

function Update-BridgeState {
    $r = Invoke-BridgeApi -Method 'GET' -Path '/state'
    if ($r.Ok) {
        if ($script:FailCount -ge 3) { Write-Log 'INFO' '桥接已恢复' }
        $script:FailCount = 0
        $script:Bridge.LastOk = Get-Date
        Apply-BridgeState $r.Data
        return $true
    }
    $script:FailCount++
    if ($script:FailCount -eq 3) {
        Write-Log 'WARN' "连续 3 次无法访问桥接（status=$($r.HttpStatus)）：$($r.Error)"
    }
    if ($script:FailCount -ge 3) { Set-OfflineUi "status=$($r.HttpStatus)" }
    return $false
}

# 任务完成提示：记录新的完成序号，弹一次绿色提示。
function Update-CompletionToast {
    param($Data, [double]$NowSec)
    $c = $Data.completed
    if ($null -eq $c) {
        if ($null -eq $script:LastCompletionSeq) { $script:LastCompletionSeq = 0 }
        return
    }
    $seq = [int]$c.seq
    if ($null -eq $script:LastCompletionSeq) {
        # 刚绑上桥：只记住序号，不把历史完成再弹一遍
        $script:LastCompletionSeq = $seq
        return
    }
    if ($seq -le $script:LastCompletionSeq) { return }
    $script:LastCompletionSeq = $seq
    $at = ConvertTo-EpochSeconds $c.at
    $age = 0
    if ($at) { $age = $NowSec - $at }
    if ($age -le 120) { Show-CompletionToast $c }
}

function Show-CompletionToast {
    param($Completion)
    $title = Get-DisplayTitle ([string]$Completion.title)
    $secs = [int]$Completion.durationSec
    $detail = $title
    if ($secs -gt 0) { $detail += " · 用时 $(Format-Duration $secs)" }
    Write-Log 'INFO' "任务完成：$title（用时 $secs 秒）"
    if (-not $script:Visible) { Set-OverlayVisible $true '任务完成提示' }
    if ($script:Form) { $script:Form.ShowToast($detail, 8) }
    if ($script:NotifyIcon) {
        try { $script:NotifyIcon.ShowBalloonTip(4000, '小贴 · 任务完成', $title, [System.Windows.Forms.ToolTipIcon]::Info) } catch { }
    }
}

function Apply-BridgeState {
    param($Data)
    $nowSec = ConvertTo-EpochSeconds $Data.now
    if ($null -eq $nowSec) { $nowSec = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() / 1000.0 }

    # 最近一次任务完成 → 弹提示（只提示比上次新的、2 分钟内的）
    Update-CompletionToast $Data $nowSec

    # 多任务列表：运行中优先，最多展示 4 个；RunningCount 统计所有运行中会话
    $script:Tasks = @()
    $script:RunningCount = 0
    if ($Data.sessions) {
        foreach ($s in @($Data.sessions)) {
            if ($null -eq $s) { continue }
            # 运行中的子代理不算“任务”，否则会把 N 个任务虚高
            if ([bool]$s.running -and [string]$s.origin -ne 'subagent') { $script:RunningCount += 1 }
        }
        foreach ($s in @($Data.sessions)) {
            if ($null -eq $s) { continue }
            if ($script:Tasks.Count -ge 4) { break }
            if (-not [bool]$s.running) { continue }   # 只列正在跑的任务，空闲/陈旧会话不占位置
            if ([string]$s.origin -eq 'subagent') { continue }  # 子代理不当作任务
            $metaText = '运行中'
            $since2 = ConvertTo-EpochSeconds $s.phaseSince
            if ($since2) {
                $dur2 = [Math]::Max(0, $nowSec - $since2)
                $mm = [int][Math]::Floor($dur2 / 60)
                $ss = [int]($dur2 % 60)
                $metaText = '{0} {1}:{2:00}' -f $metaText, $mm, $ss
            }
            $script:Tasks += @{ Title = (Get-DisplayTitle ([string]$s.title)); Meta = $metaText; Running = $true }
        }
        # 只有 1 个任务时标题行已经显示了它，列表属于多余信息
        if ($script:RunningCount -lt 2) { $script:Tasks = @() }
    }

    $approvals = @()
    if ($Data.approvals) { $approvals = @($Data.approvals | Where-Object { $null -ne $_ }) }
    $script:Approvals = $approvals

    if ($approvals.Count -gt 0) {
        $ap = $approvals[0]
        $newId = [string]$ap.id
        if ($script:LastApprovalId -ne $newId) {
            Write-Log 'INFO' "收到审批请求：tool=$($ap.toolName) id=$newId"
            $script:LastApprovalId = $newId
            $script:LastUiKind = 'approval'
        }
        $reqAt = ConvertTo-EpochSeconds $ap.requestedAt
        $age = 0
        if ($reqAt) { $age = [Math]::Max(0, $nowSec - $reqAt) }
        $tool = if ($ap.toolName) { [string]$ap.toolName } else { '未知工具' }
        $reason = if ($ap.displayReason) { [string]$ap.displayReason } elseif ($ap.reason) { [string]$ap.reason } else { '（未提供原因）' }
        $sessionTitle = if ($ap.sessionTitle) { [string]$ap.sessionTitle } else { '未知会话' }
        $meta = "会话：$sessionTitle · 已等待 $(Format-Duration $age)"
        if ($approvals.Count -gt 1) { $meta += " · 另有 $($approvals.Count - 1) 个待审批" }
        $script:CurrentApproval = $ap
        Apply-Ui @{
            Kind = 'approval'; Title = "审批请求 · $tool"; Activity = '等待你的选择'
            Meta = $meta; StateLabel = '等待审批'; SessionTitle = $sessionTitle
            Duration = (Format-Duration $age)
            ApprovalId = $newId
            HasApproval = $true; Tool = $tool; Reason = $reason; ApprovalMeta = $meta
            Busy = [bool]$script:Ui.Busy; Expanded = $true
        }
        return
    }

    $script:CurrentApproval = $null
    if ($script:LastApprovalId) {
        Write-Log 'INFO' "审批已处理：id=$($script:LastApprovalId)"
        $script:LastApprovalId = $null
        $script:LastUiKind = ''
    }

    # 模型提问（ask_user_question）：优先级次于审批，高于普通详情
    $q = $Data.question
    if ($null -ne $q) {
        $list = @($q.questions | Where-Object { $null -ne $_ })
        $qq = $null
        if ($list.Count -gt 0) { $qq = $list[0] }
        if ($null -ne $qq) {
            $opts = @()
            if ($qq.options) {
                $opts = @($qq.options | ForEach-Object { [string]$_.label } | Where-Object { $_ -ne '' })
            }
            $canAnswer = ($list.Count -eq 1 -and $opts.Count -ge 1 -and $opts.Count -le 3 -and -not [bool]$qq.multiSelect)
            $qAt = ConvertTo-EpochSeconds $q.requestedAt
            $qAge = 0
            if ($qAt) { $qAge = [Math]::Max(0, $nowSec - $qAt) }
            $qText = [string]$qq.question
            if ($qText -eq '') { $qText = '（问题内容为空）' }
            Apply-Ui @{
                Kind = 'question'; Title = '模型提问'; Activity = $qText
                Meta = "等待回答 · 已等待 $(Format-Duration $qAge)"; StateLabel = '等待回答'
                SessionTitle = [string]$q.sessionTitle; Duration = (Format-Duration $qAge)
                QuestionId = [string]$q.id; QuestionText = $qText; QuestionHeader = [string]$qq.header
                QuestionOptions = $opts; QuestionCanAnswer = $canAnswer; QuestionCount = $list.Count
                HasQuestion = $true
                HasApproval = $false; Tool = ''; Reason = ''; ApprovalMeta = ''
                Busy = $false; Expanded = $true
            }
            return
        }
    }

    $cur = $Data.current
    if ($null -eq $cur) {
        if ($script:LastUiKind -ne 'idle') { $script:LastUiKind = 'idle' }
        Apply-Ui @{
            Kind = 'idle'; Title = 'DSH · 暂无会话'; Activity = '空闲 · 等待新会话'
            Meta = '等待指令'; StateLabel = '空闲'; SessionTitle = ''; Duration = ''
            HasApproval = $false; Tool = ''; Reason = ''; ApprovalMeta = ''
            Busy = $false; Expanded = $script:UserExpanded
        }
        return
    }

    $title = '未命名会话'
    if ($cur.title) { $title = [string]$cur.title }
    elseif ($cur.sessionId) {
        $sid = [string]$cur.sessionId
        $title = $sid.Substring(0, [Math]::Min(8, $sid.Length))
    }
    $phase = 'idle'
    if ($cur.phase) { $phase = [string]$cur.phase }
    $since = ConvertTo-EpochSeconds $cur.phaseSince
    $durSec = 0
    if ($since) { $durSec = [Math]::Max(0, $nowSec - $since) }
    $actText = if ($cur.activity) { [string]$cur.activity } else { '空闲' }

    if ($phase -eq 'working') {
        if ($script:LastUiKind -ne 'working') { Write-Log 'INFO' "进入「工作中」：会话=$title 活动=$actText"; $script:LastUiKind = 'working' }
        $durText = if ($script:RunningCount -gt 1) { "$($script:RunningCount) 个任务" } else { Format-Duration $durSec }
        Apply-Ui @{
            Kind = 'working'; Title = "DSH · $title"; Activity = $actText
            Meta = '工作中 · 最近活动'; StateLabel = '工作中'; SessionTitle = $title
            Duration = $durText
            HasApproval = $false; Tool = ''; Reason = ''; ApprovalMeta = ''
            Busy = $false; Expanded = $script:UserExpanded
        }
    } else {
        $lastAt = ConvertTo-EpochSeconds $cur.activityAt
        $idleSec = $durSec
        if ($lastAt) { $idleSec = [Math]::Max(0, $nowSec - $lastAt) }
        if ($script:LastUiKind -ne 'idle') { Write-Log 'INFO' "进入「空闲」：会话=$title"; $script:LastUiKind = 'idle' }
        Apply-Ui @{
            Kind = 'idle'; Title = "DSH · $title"; Activity = '空闲'
            Meta = "最后活动：$actText"; StateLabel = '空闲'; SessionTitle = $title
            Duration = (Format-Duration $idleSec)
            HasApproval = $false; Tool = ''; Reason = ''; ApprovalMeta = ''
            Busy = $false; Expanded = $script:UserExpanded
        }
    }
}

# ============================================================
# 界面状态（Ui）与推送
# ============================================================

$script:Ui = @{
    Kind = 'offline'; Title = 'DSH 未运行'; Activity = '正在启动…'; Meta = ''
    StateLabel = 'DSH 未运行'; SessionTitle = ''; Duration = ''
    ApprovalId = ''
    QuestionId = ''; QuestionText = ''; QuestionHeader = ''; QuestionOptions = @()
    QuestionCanAnswer = $false; QuestionCount = 0
    HasApproval = $false; Tool = ''; Reason = ''; ApprovalMeta = ''
    HasQuestion = $false
    Busy = $false; Expanded = $false
}
$script:Tasks = @()
$script:RunningCount = 0
$script:LastCompletionSeq = $null
$script:LastUiKind = ''
$script:LastApprovalId = $null
$script:ShownAskId = ''
$script:CurrentApproval = $null
$script:Approvals = @()

function Apply-Ui {
    param([hashtable]$Ui)
    $expanded = [bool]$Ui.Expanded
    $hasAsk = ([bool]$Ui.HasApproval) -or ([bool]$Ui.HasQuestion)
    if ($hasAsk) {
        $expanded = $true
        # 每条审批/提问只自动弹出一次：用户中途手动隐藏时，后续轮询不再强行显示
        $askId = if ([bool]$Ui.HasApproval) { [string]$Ui.ApprovalId } else { [string]$Ui.QuestionId }
        if ($askId -ne '' -and $askId -ne $script:ShownAskId) {
            $script:ShownAskId = $askId
            if (-not $script:Visible) { Set-OverlayVisible $true '审批/提问自动显示' }
        }
    } elseif ($script:UserExpanded) { $expanded = $true }
    if (-not $hasAsk) { $script:ShownAskId = '' }
    $Ui.Expanded = $expanded
    $script:Ui = $Ui
    Push-Ui
}

function Push-Ui {
    $form = $script:Form
    if (-not $form) { return }
    $ui = $script:Ui
    try {
        $form.StateKind = [string]$ui.Kind
        $form.TitleText = [string]$ui.Title
        $form.ActivityText = [string]$ui.Activity
        $form.MetaText = [string]$ui.Meta
        $form.SessionTitle = [string]$ui.SessionTitle
        $form.StateLabel = [string]$ui.StateLabel
        $form.DurationText = [string]$ui.Duration
        $form.HasApproval = [bool]$ui.HasApproval
        $form.ApprovalTool = [string]$ui.Tool
        $form.ApprovalReason = [string]$ui.Reason
        $form.ApprovalMeta = [string]$ui.ApprovalMeta
        $form.ApprovalBusy = [bool]$ui.Busy
        $questionOptions = @()
        if ($ui.QuestionOptions) {
            $questionOptions = @($ui.QuestionOptions | Where-Object { $null -ne $_ -and "$_" -ne '' })
        }
        $form.HasQuestion = [bool]$ui.HasQuestion
        $form.QuestionId = [string]$ui.QuestionId
        $form.QuestionText = [string]$ui.QuestionText
        $form.QuestionHeader = [string]$ui.QuestionHeader
        $form.QuestionOptions = [string[]]$questionOptions
        $form.QuestionCanAnswer = [bool]$ui.QuestionCanAnswer
        $form.QuestionCount = [int]$ui.QuestionCount
        $taskTitles = @()
        $taskMetas = @()
        $taskRunning = @()
        foreach ($t in @($script:Tasks)) {
            if ($null -eq $t) { continue }
            $taskTitles += [string]$t.Title
            $taskMetas += [string]$t.Meta
            $taskRunning += [bool]$t.Running
        }
        $form.TaskTitles = [string[]]$taskTitles
        $form.TaskMetas = [string[]]$taskMetas
        $form.TaskRunning = [bool[]]$taskRunning
        $form.RunningCount = [int]$script:RunningCount
        $form.SetExpanded([bool]$ui.Expanded)
        $form.Invalidate()
    } catch {
        Write-Log 'ERROR' "刷新界面失败：$($_.Exception.Message)"
    }
    Update-TrayTooltip
}

# ============================================================
# 动作
# ============================================================

function Set-OverlayOpacity {
    param([double]$Value)
    if ($Value -lt 0.35) { $Value = 0.35 }
    if ($Value -gt 1.0) { $Value = 1.0 }
    $script:Opacity = $Value
    if ($script:Form) { $script:Form.ApplyOpacity($Value) }
    Update-TrayMenu
    Save-Config
    Write-Log 'INFO' ("透明度调整为 {0:N0}%" -f ($Value * 100))
}

function Set-ClickThrough {
    param([bool]$On)
    $script:ClickThrough = $On
    if ($script:Form) { $script:Form.ApplyClickThrough($On) }
    Update-TrayMenu
    Save-Config
    if ($On) { Write-Log 'INFO' '已开启鼠标穿透（Ctrl+Alt+L 或托盘菜单可恢复）' }
    else { Write-Log 'INFO' '已关闭鼠标穿透' }
}

function Set-OverlayVisible {
    param([bool]$Show, [string]$Reason = '')
    $script:Visible = $Show
    if ($script:Form) {
        if ($Show) { $script:Form.ShowNoActivate(); $script:Form.SetTopMostNow() }
        else { $script:Form.HideNoActivate() }
    }
    Update-TrayMenu
    Save-Config
    $text = if ($Show) { '显示' } else { '隐藏' }
    if ($Reason) { Write-Log 'INFO' "小贴已$text（$Reason）" } else { Write-Log 'INFO' "小贴已$text" }
}

function Toggle-Expanded {
    if ([bool]$script:Ui.HasApproval) {
        Write-Log 'INFO' '审批进行中，暂不折叠'
        return
    }
    $script:UserExpanded = -not $script:UserExpanded
    Write-Log 'INFO' "折叠状态切换：$(if ($script:UserExpanded) { '展开' } else { '收起' })"
    $ui = $script:Ui
    $ui.Expanded = $script:UserExpanded
    Apply-Ui $ui
    Save-Config
}

function Open-Dsh {
    $exe = $script:Bridge.ExePath
    if (-not $exe) { $exe = $env:DSH_EXE_PATH }
    if (-not $exe) { $exe = $env:DSH_NODE_EXECUTABLE }
    if (-not $exe -or -not (Test-Path -LiteralPath $exe -PathType Leaf)) {
        Write-Log 'WARN' "找不到 DSH 可执行文件：$exe"
        return
    }
    try {
        Start-Process -FilePath $exe -WindowStyle Normal -ErrorAction Stop | Out-Null
        Write-Log 'INFO' "已启动 DSH：$exe"
    } catch {
        Write-Log 'ERROR' "启动 DSH 失败：$($_.Exception.Message)"
    }
}

function Show-TrayMenu {
    try {
        if ($script:TrayMenu) { $script:TrayMenu.Show([System.Windows.Forms.Cursor]::Position) }
    } catch {
        Write-Log 'WARN' "显示菜单失败：$($_.Exception.Message)"
    }
}

function Complete-MockApproval {
    param([string]$Decision)
    Write-Log 'INFO' "（演示）审批决定：$Decision，清除演示审批"
    $script:CurrentApproval = $null
    $script:LastApprovalId = $null
    Set-MockStage 'processing'
    $ui = $script:Ui
    $ui.Busy = $true
    $ui.Activity = '处理中…'
    $ui.ApprovalMeta = '正在提交决定…'
    Apply-Ui $ui
}

function Invoke-Decision {
    param([string]$Decision)
    if ([bool]$script:Ui.Busy) { Write-Log 'INFO' '审批正在处理中，忽略重复操作'; return }
    $ap = $script:CurrentApproval
    if (-not $ap) { Write-Log 'WARN' "当前没有待处理审批，忽略 $Decision"; return }

    if ($Mock) { Complete-MockApproval $Decision; return }

    $ui = $script:Ui
    $ui.Busy = $true
    $ui.Activity = '处理中…'
    Apply-Ui $ui
    Write-Log 'INFO' "提交审批决定：tool=$($ap.toolName) id=$($ap.id) decision=$Decision"
    $r = Invoke-BridgeApi -Method 'POST' -Path '/decision' -Body @{ id = $ap.id; decision = $Decision }
    if ($r.Ok) { Write-Log 'INFO' '审批决定已提交' }
    elseif ($r.HttpStatus -eq 409) { Write-Log 'WARN' '审批已过期（409），刷新状态' }
    else { Write-Log 'WARN' "提交审批失败（status=$($r.HttpStatus)）：$($r.Error)" }
    $null = Update-BridgeState
    $ui = $script:Ui
    $ui.Busy = $false
    Apply-Ui $ui
}

function Invoke-QuestionAnswer {
    param([int]$Index)
    $ui = $script:Ui
    if (-not [bool]$ui.HasQuestion) { Write-Log 'WARN' '当前没有待回答提问，忽略'; return }
    $opts = @($ui.QuestionOptions)
    if ($Index -lt 0 -or $Index -ge $opts.Count) { Write-Log 'WARN' "选项下标越界：$Index"; return }
    $label = [string]$opts[$Index]
    if ($label -eq '') { return }
    if ($Mock) {
        Write-Log 'INFO' "（演示）选择：$label"
        $ui.HasQuestion = $false
        Apply-Ui $ui
        return
    }
    Write-Log 'INFO' "回答模型提问：$label"
    $r = Invoke-BridgeApi -Method 'POST' -Path '/answer' -Body @{ id = [string]$ui.QuestionId; selected = @($label) }
    if ($r.Ok) {
        $ui.HasQuestion = $false
        $ui.Kind = 'working'
        Apply-Ui $ui
    } elseif ($r.HttpStatus -eq 409) {
        Write-Log 'WARN' '提问已失效（409），刷新状态'
        $null = Update-BridgeState
    } else {
        Write-Log 'WARN' "回答提问失败（status=$($r.HttpStatus)）：$($r.Error)"
        $null = Update-BridgeState
    }
}

function Invoke-QuestionRelease {
    $ui = $script:Ui
    if (-not [bool]$ui.HasQuestion) { return }
    if ($Mock) { Write-Log 'INFO' '（演示）提问交还页面'; return }
    Write-Log 'INFO' '把提问交还 DSH 页面'
    $r = Invoke-BridgeApi -Method 'POST' -Path '/question-release' -Body @{ id = [string]$ui.QuestionId }
    if ($r.Ok) {
        $ui.HasQuestion = $false
        Apply-Ui $ui
    } else {
        Write-Log 'WARN' "交还提问失败（status=$($r.HttpStatus)）：$($r.Error)"
        $null = Update-BridgeState
    }
}

function Invoke-OverlayAction {
    param([string]$Action)
    try {
        if ($Action -like 'qopt:*') {
            $index = 0
            if ([int]::TryParse($Action.Substring(5), [ref]$index)) { Invoke-QuestionAnswer $index }
            return
        }
        switch ($Action) {
            'allow' { Invoke-Decision 'allowed-once' }
            'deny' { Invoke-Decision 'rejected' }
            'q-release' { Invoke-QuestionRelease }
            'menu' { Show-TrayMenu }
            'collapse' { Toggle-Expanded }
            'open-dsh' { Open-Dsh }
            'toggle-passthrough' { Set-ClickThrough (-not $script:ClickThrough) }
            'toggle-visible' { Set-OverlayVisible (-not $script:Visible) '托盘操作' }
            'opacity-up' { Set-OverlayOpacity ($script:Opacity + 0.05) }
            'opacity-down' { Set-OverlayOpacity ($script:Opacity - 0.05) }
            'moved' { Save-Config }
            'exit' { Stop-Overlay }
            default { }
        }
    } catch {
        Write-Log 'ERROR' "动作 $Action 处理异常：$($_.Exception.Message)"
    }
}

function Stop-Overlay {
    Write-Log 'INFO' '收到退出指令，准备退出'
    $script:Running = $false
    try { if ($script:PollTimer) { $script:PollTimer.Stop() } } catch { }
    try { if ($script:HeartbeatTimer) { $script:HeartbeatTimer.Stop() } } catch { }
    try { if ($script:SlowTimer) { $script:SlowTimer.Stop() } } catch { }
    try { Save-Config } catch { }
    [System.Windows.Forms.Application]::Exit()
}

# ============================================================
# 演示状态机（-Mock）
# ============================================================

$script:MockState = @{
    Stage      = 'idle'
    StageStart = Get-Date
    Cycle      = $MockCycleMs
}

function Set-MockStage {
    param([string]$Stage)
    $script:MockState.Stage = $Stage
    $script:MockState.StageStart = Get-Date
    Write-Log 'INFO' "（演示）切换状态：$Stage"
}

function Step-Mock {
    $m = $script:MockState
    $elapsedMs = ((Get-Date) - $m.StageStart).TotalMilliseconds
    switch ($m.Stage) {
        'idle' { if ($elapsedMs -ge $m.Cycle) { Set-MockStage 'working' } }
        'working' { if ($elapsedMs -ge $m.Cycle) { Set-MockStage 'approval' } }
        'approval' {
            if ($elapsedMs -ge 30000) {
                Write-Log 'INFO' '（演示）审批超时自动清除'
                Set-MockStage 'idle'
            }
        }
        'processing' {
            if ($elapsedMs -ge 1800) {
                Write-Log 'INFO' '（演示）审批处理完成，回到空闲'
                Set-MockStage 'idle'
            }
        }
        default { }
    }
}

function Get-MockUi {
    $m = $script:MockState
    $elapsed = ((Get-Date) - $m.StageStart).TotalSeconds
    $dur = Format-Duration $elapsed
    switch ($m.Stage) {
        'working' {
            $acts = @('生成回复', '工具完成', '收到指令', '开始本轮')
            $idx = [int]([Math]::Floor($elapsed / 2)) % $acts.Count
            $act = $acts[$idx]
            return @{
                Kind = 'working'; Title = 'DSH · 桌面端开发'; Activity = "$act · 已用 $dur"
                Meta = '工作中 · 最近活动'; StateLabel = '工作中'; SessionTitle = '桌面端开发'
                Duration = $dur
                HasApproval = $false; Tool = ''; Reason = ''; ApprovalMeta = ''
                Busy = $false; Expanded = $script:UserExpanded
            }
        }
        'approval' {
            return @{
                Kind = 'approval'; Title = '审批请求 · Bash'; Activity = '等待你的选择'
                Meta = "会话：桌面端开发 · 已等待 $dur"; StateLabel = '等待审批'
                SessionTitle = '桌面端开发'; Duration = $dur
                HasApproval = $true; Tool = 'Bash'
                Reason = '执行命令前的确认：git commit -m "小贴悬浮窗" 会写入仓库历史，是否允许本次运行？'
                ApprovalMeta = "会话：桌面端开发 · 已等待 $dur"
                Busy = $false; Expanded = $true
            }
        }
        'processing' {
            return @{
                Kind = 'processing'; Title = '审批请求 · Bash'; Activity = '处理中…'
                Meta = "会话：桌面端开发 · 已等待 $dur"; StateLabel = '处理中'
                SessionTitle = '桌面端开发'; Duration = $dur
                HasApproval = $true; Tool = 'Bash'
                Reason = '执行命令前的确认：git commit -m "小贴悬浮窗" 会写入仓库历史，是否允许本次运行？'
                ApprovalMeta = '正在提交决定…'
                Busy = $true; Expanded = $true
            }
        }
        'offline' {
            return @{
                Kind = 'offline'; Title = 'DSH 未运行'; Activity = '演示：桥接断开状态'
                Meta = '托盘菜单可打开 DSH'; StateLabel = 'DSH 未运行'
                SessionTitle = ''; Duration = ''
                HasApproval = $false; Tool = ''; Reason = ''; ApprovalMeta = ''
                Busy = $false; Expanded = $false
            }
        }
        default {
            return @{
                Kind = 'idle'; Title = 'DSH · 桌面端开发'; Activity = "空闲 · 已空闲 $dur"
                Meta = '等待指令'; StateLabel = '空闲'; SessionTitle = '桌面端开发'
                Duration = $dur
                HasApproval = $false; Tool = ''; Reason = ''; ApprovalMeta = ''
                Busy = $false; Expanded = $script:UserExpanded
            }
        }
    }
}

function Render-Mock {
    $ui = Get-MockUi
    if ([bool]$ui.HasApproval) {
        $script:CurrentApproval = @{ id = 'mock-approval'; toolName = [string]$ui.Tool; reason = [string]$ui.Reason }
    } else {
        $script:CurrentApproval = $null
    }
    Apply-Ui $ui
}

# ============================================================
# 托盘
# ============================================================

function New-XiaotieTrayIcon {
    $size = 32
    $bmp = [System.Drawing.Bitmap]::new($size, $size)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.Clear([System.Drawing.Color]::Transparent)
    $bg = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(255, 20, 22, 28))
    $g.FillEllipse($bg, 1, 1, 30, 30)
    $ring = [System.Drawing.Pen]::new([System.Drawing.Color]::FromArgb(255, 78, 88, 108), 1.8)
    $g.DrawEllipse($ring, 1.6, 1.6, 28.8, 28.8)
    $green = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(255, 61, 220, 132))
    $g.FillEllipse($green, 10, 10, 12, 12)
    $hl = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(190, 255, 255, 255))
    $g.FillEllipse($hl, 12.5, 12.5, 4.5, 4.5)
    $hicon = $bmp.GetHicon()
    $icon = [System.Drawing.Icon]::FromHandle($hicon)
    $script:TrayBitmap = $bmp
    $script:TrayHIcon = $hicon
    $script:TrayGraphics = $g
    $script:TrayIconSource = $icon
    return $icon
}

function Initialize-Tray {
    $script:NotifyIcon = [System.Windows.Forms.NotifyIcon]::new()
    $script:NotifyIcon.Icon = (New-XiaotieTrayIcon)
    $script:NotifyIcon.Text = '小贴 · DSH 状态'
    $script:NotifyIcon.Visible = $true
    Build-TrayMenu
    $script:NotifyIcon.add_MouseDoubleClick({
            param($sender, $eventArgs)
            Invoke-OverlayAction 'toggle-visible'
        })
}

function Build-TrayMenu {
    $menu = [System.Windows.Forms.ContextMenuStrip]::new()
    $menu.ShowImageMargin = $false
    $script:TrayMenu = $menu

    $itemShow = [System.Windows.Forms.ToolStripMenuItem]::new()
    $itemShow.add_Click({ param($sender, $eventArgs) Invoke-OverlayAction 'toggle-visible' })
    [void]$menu.Items.Add($itemShow)
    $script:TrayItemShow = $itemShow

    $subOpacity = [System.Windows.Forms.ToolStripMenuItem]::new('透明度')
    $script:OpacityItems = @()
    foreach ($p in @(40, 55, 70, 80, 88, 95)) {
        $it = [System.Windows.Forms.ToolStripMenuItem]::new("$p%")
        $it.Tag = $p
        $it.add_Click({ param($sender, $eventArgs) Set-OverlayOpacity ((([int]$sender.Tag) / 100.0)) })
        [void]$subOpacity.DropDownItems.Add($it)
        $script:OpacityItems += $it
    }
    [void]$menu.Items.Add($subOpacity)
    $script:TrayItemOpacity = $subOpacity

    $itemCt = [System.Windows.Forms.ToolStripMenuItem]::new('鼠标穿透')
    $itemCt.add_Click({ param($sender, $eventArgs) Invoke-OverlayAction 'toggle-passthrough' })
    [void]$menu.Items.Add($itemCt)
    $script:TrayItemClickThrough = $itemCt

    [void]$menu.Items.Add([System.Windows.Forms.ToolStripSeparator]::new())

    $itemOpen = [System.Windows.Forms.ToolStripMenuItem]::new('打开 DSH')
    $itemOpen.add_Click({ param($sender, $eventArgs) Invoke-OverlayAction 'open-dsh' })
    [void]$menu.Items.Add($itemOpen)

    $itemExit = [System.Windows.Forms.ToolStripMenuItem]::new('退出小贴')
    $itemExit.add_Click({ param($sender, $eventArgs) Invoke-OverlayAction 'exit' })
    [void]$menu.Items.Add($itemExit)

    $script:NotifyIcon.ContextMenuStrip = $menu
    Update-TrayMenu
}

function Update-TrayMenu {
    try {
        if ($script:TrayItemShow) {
            $script:TrayItemShow.Text = if ($script:Visible) { '隐藏小贴' } else { '显示小贴' }
        }
        if ($script:TrayItemClickThrough) {
            $script:TrayItemClickThrough.Checked = [bool]$script:ClickThrough
            $script:TrayItemClickThrough.Text = if ($script:ClickThrough) { '鼠标穿透（已开启）' } else { '鼠标穿透' }
        }
        if ($script:OpacityItems) {
            foreach ($it in $script:OpacityItems) {
                $it.Checked = ([Math]::Abs(($script:Opacity * 100) - [int]$it.Tag) -lt 1.0)
            }
        }
    } catch { }
}

function Update-TrayTooltip {
    try {
        if ($script:NotifyIcon) {
            $label = [string]$script:Ui.StateLabel
            if (-not $label) { $label = 'DSH 状态' }
            $text = "小贴 · $label"
            if ($text.Length -gt 62) { $text = $text.Substring(0, 62) }
            $script:NotifyIcon.Text = $text
        }
    } catch { }
}

# ============================================================
# 定时任务
# ============================================================

function On-PollTick {
    try {
        if ($Mock) {
            Step-Mock
            Render-Mock
            return
        }
        if (-not $script:Bridge.Known) {
            if ($script:FailCount -lt 3) { $script:FailCount = 3; Set-OfflineUi }
            return
        }
        if ($script:FailCount -ge 3) { return }
        $null = Update-BridgeState
    } catch {
        Write-Log 'ERROR' "轮询异常：$($_.Exception.Message)"
    }
}

function On-HeartbeatTick {
    try {
        if ($Mock -or -not $script:Bridge.Known) { return }
        # 用户明确隐藏贴时停止心跳：插件会判定贴离线，审批交还 DSH 页面，
        # 避免“贴被藏起来后审批还一直压在贴里没人处理”。
        if (-not $script:Visible) { return }
        $r = Invoke-BridgeApi -Method 'POST' -Path '/heartbeat' -Body @{ overlaid = $true; version = $script:AppVersion }
        if ($r.Ok) {
            if ($script:HeartbeatFailing) { Write-Log 'INFO' '心跳已恢复'; $script:HeartbeatFailing = $false }
        } else {
            if (-not $script:HeartbeatFailing) { Write-Log 'WARN' "心跳失败：$($r.Error)"; $script:HeartbeatFailing = $true }
        }
    } catch {
        Write-Log 'ERROR' "心跳异常：$($_.Exception.Message)"
    }
}

function Test-DshWindow {
    try { return [bool][XiaotieNative.Native]::HasVisibleWindow('DeepSeek Harness') } catch { return $false }
}

function On-SlowTick {
    try {
        if (-not $Mock) {
            $wasKnown = $script:Bridge.Known
            $null = Update-BridgeBinding
            if ($script:Bridge.Known -and (-not $wasKnown -or $script:FailCount -ge 3)) {
                $null = Update-BridgeState
            }
        }

        if (-not $Mock) {
            $hasDsh = Test-DshWindow
            if ($hasDsh -ne $script:HasDshWindow) {
                $script:HasDshWindow = $hasDsh
                Write-Log 'INFO' "DSH 窗口检测：$(if ($hasDsh) { '存在' } else { '不存在' })"
            }
            if (-not $hasDsh -and $script:AutoShowOnNoPage -and -not $script:Visible) {
                Set-OverlayVisible $true 'autoShowOnNoPage：未检测到 DSH 页面'
            }
        }

        if ($script:Form) {
            $pos = "$($script:Form.Location.X),$($script:Form.Location.Y)"
            if ($pos -ne $script:LastSavedPos) { Save-Config }
        }
    } catch {
        Write-Log 'ERROR' "后台任务异常：$($_.Exception.Message)"
    }
}

function Initialize-Timers {
    $script:PollTimer = [System.Windows.Forms.Timer]::new()
    $script:PollTimer.Interval = [Math]::Max(120, $PollMs)
    $script:PollTimer.add_Tick({ On-PollTick })
    $script:PollTimer.Start()

    $script:HeartbeatTimer = [System.Windows.Forms.Timer]::new()
    $script:HeartbeatTimer.Interval = [Math]::Max(500, $HeartbeatMs)
    $script:HeartbeatTimer.add_Tick({ On-HeartbeatTick })
    $script:HeartbeatTimer.Start()

    $script:SlowTimer = [System.Windows.Forms.Timer]::new()
    $script:SlowTimer.Interval = [Math]::Max(500, $BridgeCheckMs)
    $script:SlowTimer.add_Tick({ On-SlowTick })
    $script:SlowTimer.Start()
}

# ============================================================
# 启动 / 收尾
# ============================================================

function Resolve-WindowPosition {
    param($Form)
    $scale = [double]$Form.DipScale
    $wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $w = $Form.WindowWidth
    $h = $Form.WindowHeight
    $defaultX = $wa.Right - $w - [int](48 * $scale)
    $defaultY = $wa.Top + [int](96 * $scale)
    $x = $defaultX
    $y = $defaultY
    if ($null -ne $script:Cfg.X) { $x = [int]$script:Cfg.X }
    if ($null -ne $script:Cfg.Y) { $y = [int]$script:Cfg.Y }
    # v1 的收起宽度是 340，v2 收窄到 210：一次性右移 130 DIP，保持右边缘不动
    if ($null -ne $script:Cfg.X -and $script:Cfg.LayoutVersion -lt 2) {
        $x = $x + [int](130 * $scale)
        $script:Cfg.X = $x
        $script:Cfg.LayoutVersion = 2
        $script:LayoutMigrated = $true
    }
    if ($x -lt ($wa.Left - 100) -or $x -gt ($wa.Right - 40)) { $x = $defaultX }
    if ($y -lt ($wa.Top - 100) -or $y -gt ($wa.Bottom - 40)) { $y = $defaultY }
    return @{ X = $x; Y = $y }
}

function Initialize-Host {
    # DPI 感知：保证绘制清晰（进程级 System DPI aware）
    try { [void][XiaotieNative.Native]::SetProcessDPIAware() } catch { }

    [System.Windows.Forms.Application]::EnableVisualStyles()
    [System.Windows.Forms.Application]::SetCompatibleTextRenderingDefault($false)

    $script:Form = [XiaotieNative.OverlayForm]::new()
    $form = $script:Form

    $form.add_ActionRequested({
            param($sender, $eventArgs)
            Invoke-OverlayAction ([string]$sender.LastAction)
        })
    $form.add_FormClosing({
            param($sender, $eventArgs)
            try { Save-Config } catch { }
        })
    $form.add_FormClosed({
            param($sender, $eventArgs)
            try { [System.Windows.Forms.Application]::Exit() } catch { }
        })

    $script:Opacity = [double]$script:Cfg.Opacity
    $script:ClickThrough = [bool]$script:Cfg.ClickThrough
    $script:Visible = [bool]$script:Cfg.Visible
    $script:UserExpanded = [bool]$script:Cfg.UserExpanded
    $script:AutoShowOnNoPage = [bool]$script:Cfg.AutoShowOnNoPage

    $form.ApplyOpacity($script:Opacity)
    $form.ApplyClickThrough($script:ClickThrough)
    $form.SetExpanded($false)

    $pos = Resolve-WindowPosition $form
    $form.Location = [System.Drawing.Point]::new([int]$pos.X, [int]$pos.Y)

    Initialize-Tray
    if ($script:LayoutMigrated) { Save-Config }
}

function Start-OverlayLoop {
    $form = $script:Form
    if ($script:Visible) { $form.ShowNoActivate() } else { $form.HideNoActivate() }
    Push-Ui
    Initialize-Timers

    if ($Mock) {
        if ($MockStage) {
            $script:MockState.Stage = $MockStage
            $script:MockState.StageStart = Get-Date
            Write-Log 'INFO' "（演示）初始状态：$MockStage"
        }
        Render-Mock
    } else {
        $null = Update-BridgeBinding
        if ($script:Bridge.Known) {
            $null = Update-BridgeState
            $hb = Invoke-BridgeApi -Method 'POST' -Path '/heartbeat' -Body @{ overlaid = $true; version = $script:AppVersion }
            if (-not $hb.Ok) { Write-Log 'WARN' "首次心跳失败：$($hb.Error)" }
        } else {
            Write-Log 'INFO' "未找到桥接文件：$($script:BridgeFile)"
            Set-OfflineUi
        }
    }

    Write-Log 'INFO' '进入消息循环'
    [System.Windows.Forms.Application]::Run()
    Write-Log 'INFO' '消息循环结束'
}

function Cleanup-Runtime {
    try { if ($script:PollTimer) { $script:PollTimer.Stop(); $script:PollTimer.Dispose() } } catch { }
    try { if ($script:HeartbeatTimer) { $script:HeartbeatTimer.Stop(); $script:HeartbeatTimer.Dispose() } } catch { }
    try { if ($script:SlowTimer) { $script:SlowTimer.Stop(); $script:SlowTimer.Dispose() } } catch { }
    try { Save-Config } catch { }
    try {
        if ($script:NotifyIcon) {
            $script:NotifyIcon.Visible = $false
            $script:NotifyIcon.Dispose()
            $script:NotifyIcon = $null
        }
    } catch { }
    try {
        if ($script:TrayHIcon) { [void][XiaotieNative.Native]::DestroyIcon($script:TrayHIcon) }
        if ($script:TrayBitmap) { $script:TrayBitmap.Dispose() }
        if ($script:TrayGraphics) { $script:TrayGraphics.Dispose() }
    } catch { }
    try { if ($script:Form) { $script:Form.Dispose(); $script:Form = $null } } catch { }
    try { if ($script:Mutex) { $script:Mutex.Dispose(); $script:Mutex = $null } } catch { }
    try { Write-Log 'INFO' ("小贴已退出，运行 $([int]((Get-Date) - $script:StartTime).TotalSeconds) 秒") } catch { }
}

# ============================================================
# 主流程
# ============================================================

Initialize-Directories
Write-Log 'INFO' "小贴启动 v$script:AppVersion；Mock=$Mock BridgeFile=$script:BridgeFile StateDir=$script:StateDir"

if (-not (Acquire-SingleInstance)) {
    Write-Log 'WARN' '已有一个小贴实例在运行，本次启动退出（单实例）'
    exit 0
}

try {
    . (Join-Path $script:ScriptDir 'Xiaotie.Native.ps1')

    if ($Mock) {
        Write-Log 'INFO' '演示模式（-Mock）：不连接 DSH，内置状态机'
    }

    Load-Config
    $script:HasDshWindow = Test-DshWindow
    Initialize-Host
    Start-OverlayLoop
} catch {
    Write-Log 'ERROR' "启动失败：$($_.Exception.Message) $($_.ScriptStackTrace)"
} finally {
    Cleanup-Runtime
}
