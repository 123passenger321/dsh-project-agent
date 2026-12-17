param([string[]]$Path)
Write-Output ("COUNT {0}" -f @($Path).Count)
foreach ($p in $Path) {
  $full = [System.IO.Path]::GetFullPath($p)
  Write-Output ("CHECK {0}" -f $full)
  if (-not (Test-Path -LiteralPath $full)) { Write-Output "MISSING"; continue }
  $bytes = [System.IO.File]::ReadAllBytes($full)
  if ($bytes.Length -ge 3 -and $bytes[0] -eq 239 -and $bytes[1] -eq 187 -and $bytes[2] -eq 191) { Write-Output "BOM-OK"; continue }
  $text = [System.Text.Encoding]::UTF8.GetString($bytes)
  [System.IO.File]::WriteAllText($full, $text, (New-Object System.Text.UTF8Encoding $true))
  Write-Output "BOM-ADD"
}
