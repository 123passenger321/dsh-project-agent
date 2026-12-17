# =============================================================================
# PromptBridge —— 常驻 OCR 宿主（负责 A）
#
# 职责：用 Windows.Media.Ocr（WinRT）对 PNG 图片做 OCR，常驻进程避免每次冷启动。
#
# 协议（JSON-lines）：
#   stdin  每行一个 UTF-8 JSON 请求：
#     {"id":1,"op":"ping"}
#     {"id":2,"op":"read","path":"C:\\...\\shot.png","lang":"zh-Hans-CN","max_dim":2400}
#     {"id":3,"op":"close"}
#   stdout 每行一个 UTF-8 JSON 响应：
#     启动完成：{"id":0,"ok":true,"ready":true,"lang":"...","max_dim":N,"elapsed_ms":N}
#     ping    ：{"id":1,"ok":true,"ready":true,...}
#     read    ：{"id":2,"ok":true,"text":"...","lines":[{"text","x","y","w","h"}],
#                        "words":[{...}],"elapsed_ms":N,"size":{"width","height"},"lang":"..."}
#     失败    ：{"id":N,"ok":false,"error":"中文错误","elapsed_ms":N}
#
# 约束（已实测）：
#   1. 必须先加载 [Windows.Globalization.Language, ...] 等 WinRT 类型，否则 New-Object 失败。
#   2. 不要用 StorageFile.GetFileFromPathAsync —— 本机沙箱下 RuntimeBroker 拒绝访问文件。
#      改用 [System.IO.File]::ReadAllBytes + InMemoryRandomAccessStream + BitmapDecoder.CreateAsync。
#   3. PowerShell 5.1 是 MTA，WinRT 异步必须用 System.WindowsRuntimeSystemExtensions.AsTask 桥接。
#   4. 诊断信息只写 stderr（[Console]::Error），stdout 只允许 JSON 行，绝不能 Write-Host。
#
# 退出码：0 正常关闭；3 初始化致命错误。
# =============================================================================

param(
  [string]$DefaultLang = "zh-Hans-CN",
  [int]$MaxDim = 2400
)

$ErrorActionPreference = 'Stop'

# ---- stdout / stdin 用显式 UTF-8，避免控制台代码页污染协议 --------------------
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$stdout = [Console]::OpenStandardOutput()
$outWriter = New-Object System.IO.StreamWriter($stdout, $utf8NoBom)
$outWriter.AutoFlush = $true

$stdin = [Console]::OpenStandardInput()
$inReader = New-Object System.IO.StreamReader($stdin, $utf8NoBom, $false, 4096, $false)

function Write-Log([string]$msg) {
  try { [Console]::Error.WriteLine("[ocr_host] " + $msg) } catch { }
}

function Write-Response($obj) {
  try {
    $json = ConvertTo-Json -InputObject $obj -Depth 8 -Compress
  } catch {
    $json = '{"ok":false,"error":"JSON 序列化失败"}'
  }
  $outWriter.WriteLine($json)
}

# ---- WinRT 初始化 ------------------------------------------------------------
$script:initOk = $false
$script:initError = $null
$script:asTask = $null
$script:engines = @{}
$script:defaultLang = $DefaultLang
$script:maxDim = $MaxDim

function Initialize-WinRt {
  [void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
  [void][Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
  [void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
  [void][Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]
  [void][Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]
  [void][Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
  [void][Windows.Storage.Streams.DataWriter, Windows.Storage.Streams, ContentType=WindowsRuntime]

  Add-Type -AssemblyName System.Runtime.WindowsRuntime -ErrorAction SilentlyContinue

  # AsTask 泛型桥接（MTA 下同步等待 WinRT 异步）
  $script:asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and
      $_.GetParameters().Count -eq 1 -and
      $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]
  if ($script:asTask -eq $null) { throw "找不到 System.WindowsRuntimeSystemExtensions.AsTask 桥接方法" }
}

function Await-Op($op, [Type]$type) {
  $task = $script:asTask.MakeGenericMethod($type).Invoke($null, @($op))
  $task.Wait(-1) | Out-Null
  if ($task.IsFaulted) {
    $inner = $task.Exception
    if ($inner -ne $null -and $inner.InnerException -ne $null) { throw $inner.InnerException }
    throw $inner
  }
  return $task.Result
}

function Get-Engine([string]$langTag) {
  if ([string]::IsNullOrWhiteSpace($langTag)) { $langTag = $script:defaultLang }
  if ($script:engines.ContainsKey($langTag)) { return $script:engines[$langTag] }
  $engine = $null
  try {
    $language = New-Object Windows.Globalization.Language($langTag)
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
  } catch {
    Write-Log ("TryCreateFromLanguage(" + $langTag + ") 失败: " + $_.Exception.Message)
  }
  if ($engine -eq $null) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    $langTag = "<user-profile>"
    Write-Log "指定语言不可用，回退到用户配置语言"
  }
  if ($engine -eq $null) { throw "系统未安装可用的 Windows OCR 语言包（尝试语言: $langTag）" }
  $script:engines[$langTag] = $engine
  return $engine
}

function New-MemoryStreamFromBytes([byte[]]$bytes) {
  $ms = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
  $writer = New-Object Windows.Storage.Streams.DataWriter($ms.GetOutputStreamAt(0))
  $writer.WriteBytes($bytes)
  $storeOp = $writer.StoreAsync()
  $task = $script:asTask.MakeGenericMethod([uint32]).Invoke($null, @($storeOp))
  $task.Wait(-1) | Out-Null
  $writer.DetachStream() | Out-Null
  $ms.Seek(0)
  return $ms
}

# 把 OCR 的 words 拼成可读一行：中文之间不加空格，纯 ASCII 字母数字之间补一个空格。
function Join-WordText($words) {
  $sb = New-Object System.Text.StringBuilder
  $prev = $null
  foreach ($w in $words) {
    $t = [string]$w.Text
    if ([string]::IsNullOrEmpty($t)) { continue }
    if ($sb.Length -gt 0 -and $prev -ne $null) {
      $p = [char]$prev[$prev.Length - 1]
      $c = [char]$t[0]
      $pAscii = ([int]$p -lt 128) -and ([char]::IsLetterOrDigit($p) -or $p -eq '.' -or $p -eq ',' -or $p -eq '%')
      $cAscii = ([int]$c -lt 128) -and ([char]::IsLetterOrDigit($c))
      if ($pAscii -and $cAscii) { [void]$sb.Append(' ') }
    }
    [void]$sb.Append($t)
    $prev = $t
  }
  return $sb.ToString()
}

function Read-Image([string]$path, [string]$langTag, [int]$maxDim) {
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  if ([string]::IsNullOrWhiteSpace($path)) { throw "path 为空" }
  if (-not [System.IO.File]::Exists($path)) { throw "图片不存在: $path" }
  $bytes = [System.IO.File]::ReadAllBytes($path)
  if ($bytes.Length -eq 0) { throw "图片为空: $path" }
  if ($maxDim -le 0) { $maxDim = $script:maxDim }
  $stream = New-MemoryStreamFromBytes $bytes
  $decoder = Await-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])

  $pw = [int]$decoder.PixelWidth
  $ph = [int]$decoder.PixelHeight

  # 注意：PS 5.1 的 WinRT 投影**不暴露** BitmapDecoder.BitmapTransform（实测），
  # 所以缩放统一由 Python 侧用 PIL 完成；这里只做尺寸上限校验，避免引擎报错难懂。
  $engine = Get-Engine $langTag
  $limit = [int][Windows.Media.Ocr.OcrEngine]::MaxImageDimension
  if ($limit -le 0) { $limit = 10000 }
  if ($pw -gt $limit -or $ph -gt $limit) {
    throw ("图片尺寸 {0}x{1} 超过 Windows OCR 上限 {2}px，请先缩放" -f $pw, $ph, $limit)
  }

  $bitmap = Await-Op ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  try {
    $result = Await-Op ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  } finally {
    try { $bitmap.Dispose() } catch { }
  }

  $lines = New-Object System.Collections.ArrayList
  $wordsOut = New-Object System.Collections.ArrayList
  foreach ($line in $result.Lines) {
    $lineWords = @()
    foreach ($w in $line.Words) { $lineWords += $w }
    $text = Join-WordText $lineWords

    $minX = 0; $minY = 0; $maxX = 0; $maxY = 0; $first = $true
    foreach ($w in $lineWords) {
      $r = $w.BoundingRect
      $x = [int][Math]::Floor($r.X); $y = [int][Math]::Floor($r.Y)
      $right = [int][Math]::Ceiling($r.X + $r.Width); $bottom = [int][Math]::Ceiling($r.Y + $r.Height)
      if ($first) { $minX = $x; $minY = $y; $maxX = $right; $maxY = $bottom; $first = $false }
      else {
        if ($x -lt $minX) { $minX = $x }
        if ($y -lt $minY) { $minY = $y }
        if ($right -gt $maxX) { $maxX = $right }
        if ($bottom -gt $maxY) { $maxY = $bottom }
      }
      [void]$wordsOut.Add(@{
          text = [string]$w.Text
          x    = $x; y = $y
          w    = [int][Math]::Ceiling($r.Width)
          h    = [int][Math]::Ceiling($r.Height)
        })
    }
    [void]$lines.Add(@{
        text = $text
        x = $minX; y = $minY
        w = [Math]::Max(0, $maxX - $minX)
        h = [Math]::Max(0, $maxY - $minY)
      })
  }

  $sw.Stop()
  return @{
    ok        = $true
    text      = (($lines | ForEach-Object { $_.text }) -join "`n")
    lines     = $lines.ToArray()
    words     = $wordsOut.ToArray()
    elapsed_ms = [int]$sw.ElapsedMilliseconds
    size      = @{ width = $pw; height = $ph }
    lang      = $langTag
  }
}

# ---- 启动：初始化并报告 ready ------------------------------------------------
try {
  $initSw = [System.Diagnostics.Stopwatch]::StartNew()
  Initialize-WinRt
  $engine = Get-Engine $script:defaultLang
  $initSw.Stop()
  $script:initOk = $true
  Write-Response @{
    id = 0; ok = $true; ready = $true
    lang = $script:defaultLang
    max_dim = [int][Windows.Media.Ocr.OcrEngine]::MaxImageDimension
    elapsed_ms = [int]$initSw.ElapsedMilliseconds
    pid = $PID
  }
} catch {
  $script:initError = $_.Exception.Message
  Write-Log ("初始化失败: " + $_.Exception.ToString())
  Write-Response @{ id = 0; ok = $false; fatal = $true; error = ("OCR 初始化失败: " + $script:initError) }
  $outWriter.Flush()
  exit 3
}

# ---- 主循环：读一行请求 → 写一行响应 ----------------------------------------
while ($true) {
  $line = $null
  try {
    $line = $inReader.ReadLine()
  } catch {
    Write-Log ("读取 stdin 失败: " + $_.Exception.Message)
    break
  }
  if ($line -eq $null) { break }             # Python 关闭了 stdin
  $line = $line.Trim()
  if ($line.Length -eq 0) { continue }

  $req = $null
  $id = 0
  $shouldClose = $false
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  try {
    $req = $line | ConvertFrom-Json
    if ($req.id -ne $null) { $id = [int]$req.id }
    $op = [string]$req.op
    if ([string]::IsNullOrWhiteSpace($op)) { $op = "read" }

    switch ($op) {
      "ping" {
        $sw.Stop()
        Write-Response @{
          id = $id; ok = $true; ready = $true
          lang = $script:defaultLang
          elapsed_ms = [int]$sw.ElapsedMilliseconds
          pid = $PID
        }
      }
      "close" {
        $sw.Stop()
        Write-Response @{ id = $id; ok = $true; closing = $true; elapsed_ms = [int]$sw.ElapsedMilliseconds }
        $outWriter.Flush()
        $shouldClose = $true
      }
      "read" {
        $langTag = [string]$req.lang
        if ([string]::IsNullOrWhiteSpace($langTag)) { $langTag = $script:defaultLang }
        $maxDim = 0
        if ($req.max_dim -ne $null) { $maxDim = [int]$req.max_dim }
        $resp = Read-Image ([string]$req.path) $langTag $maxDim
        $resp.id = $id
        Write-Response $resp
      }
      default {
        throw ("未知 op: " + $op)
      }
    }
  } catch {
    $sw.Stop()
    $msg = $_.Exception.Message
    if ([string]::IsNullOrWhiteSpace($msg)) { $msg = "未知错误" }
    Write-Log ("请求失败 id=" + $id + " : " + $_.Exception.ToString())
    Write-Response @{ id = $id; ok = $false; error = $msg; elapsed_ms = [int]$sw.ElapsedMilliseconds }
  }
  if ($shouldClose) { break }
}

$outWriter.Flush()
exit 0
