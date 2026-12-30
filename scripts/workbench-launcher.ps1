param(
  [ValidateSet('start', 'stop')]
  [string]$Action = 'start',
  [switch]$NoOpen,
  [switch]$NoUi
)

$ErrorActionPreference = 'Stop'
$Repo = Split-Path -Parent $PSScriptRoot
$ConfigPath = Join-Path $Repo 'config\workbench.json'

function Show-Info([string]$Text) {
  if ($NoUi) { Write-Host $Text; return }
  Add-Type -AssemblyName System.Windows.Forms
  [void][System.Windows.Forms.MessageBox]::Show($Text, 'AgentOS 工作台',
    [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Information)
}

function Show-Error([string]$Text) {
  if ($NoUi) { [Console]::Error.WriteLine($Text); return }
  Add-Type -AssemblyName System.Windows.Forms
  [void][System.Windows.Forms.MessageBox]::Show($Text, 'AgentOS 工作台',
    [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Error)
}

function Read-Config {
  if (-not (Test-Path -LiteralPath $ConfigPath)) { return $null }
  try {
    return (Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json)
  } catch {
    Show-Error ("无法读取配置 $ConfigPath`n" + $_.Exception.Message)
    exit 1
  }
}

function Save-Config($Allow, $Port, $DataDir, $Node) {
  $dir = Split-Path -Parent $ConfigPath
  if (-not (Test-Path -LiteralPath $dir)) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
  }
  $values = [ordered]@{ allow = @($Allow) }
  if ($Port -and [int]$Port -ne 8765) { $values.port = [int]$Port }
  if ($DataDir) { $values.dataDir = [string]$DataDir }
  if ($Node) { $values.node = [string]$Node }
  Set-Content -LiteralPath $ConfigPath -Value ($values | ConvertTo-Json -Depth 5) -Encoding UTF8
}

function Select-Directory {
  if ($NoUi) { return $null }
  Add-Type -AssemblyName System.Windows.Forms
  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
  $dialog.Description = '选择包含你的 Git 仓库的目录（工作台只允许访问这个目录内的项目）'
  $dialog.ShowNewFolderButton = $false
  if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { return $null }
  return $dialog.SelectedPath
}

function Test-NodeVersion([string]$Path) {
  try {
    $version = (& $Path --version 2>$null | Select-Object -First 1)
    if ($version -match '^v(\d+)\.(\d+)') {
      $major = [int]$Matches[1]
      $minor = [int]$Matches[2]
      return (($major -gt 22) -or ($major -eq 22 -and $minor -ge 16))
    }
  } catch { }
  return $false
}

function Find-Node([string]$Configured) {
  if ($Configured) {
    if ((Test-Path -LiteralPath $Configured -PathType Leaf) -and (Test-NodeVersion $Configured)) {
      return (Resolve-Path -LiteralPath $Configured).Path
    }
    return $null
  }
  $candidates = @()
  $command = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($command) { $candidates += $command.Source }
  if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'nodejs\node.exe') }
  if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe') }
  if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe') }
  if ($env:NVM_SYMLINK) { $candidates += (Join-Path $env:NVM_SYMLINK 'node.exe') }
  if ($env:USERPROFILE) {
    $dsh = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes'
    if (Test-Path -LiteralPath $dsh) {
      Get-ChildItem -LiteralPath $dsh -Directory -ErrorAction SilentlyContinue | ForEach-Object {
        $candidates += (Join-Path $_.FullName 'dependencies\node\bin\node.exe')
      }
    }
  }
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf) -and (Test-NodeVersion $candidate)) {
      return $candidate
    }
  }
  return $null
}

function Test-Health {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri "$base/api/v1/health" -TimeoutSec 2 -ErrorAction Stop
    return ($response.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Get-AccessUrl {
  if (-not (Test-Path -LiteralPath $urlFile)) { return $null }
  try {
    $url = (Get-Content -LiteralPath $urlFile -Raw -Encoding UTF8).Trim()
    if ($url) { return $url }
  } catch { }
  return $null
}

function Open-Browser([string]$Url) {
  if ($NoOpen) { Write-Host $Url; return }
  try { Start-Process -FilePath $Url } catch { Show-Error ("无法打开浏览器：`n" + $Url) }
}

function Quote-Argument([string]$Value) {
  if ($Value -eq '') { return '""' }
  if ($Value -notmatch '[\s"]') { return $Value }
  $escaped = [regex]::Replace($Value, '(\\*)"', '$1$1\"')
  $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
  return '"' + $escaped + '"'
}

$config = Read-Config
$port = 8765
if ($config -and $config.port) { $port = [int]$config.port }
$dataDir = ''
if ($config -and $config.dataDir) {
  $dataDir = [string]$config.dataDir
  if (-not [System.IO.Path]::IsPathRooted($dataDir)) { $dataDir = Join-Path $Repo $dataDir }
} else {
  $dataDir = Join-Path $env:LOCALAPPDATA 'agentos-v2'
}
$base = "http://127.0.0.1:$port"
$urlFile = Join-Path $dataDir 'access-url.txt'

if ($Action -eq 'stop') {
  if (-not (Test-Health)) { Show-Info '工作台当前未运行。'; exit 0 }
  $url = Get-AccessUrl
  if (-not $url) {
    Show-Error "工作台正在运行，但找不到访问链接：`n$urlFile`n请先重启工作台或手动结束 Node 进程。"
    exit 1
  }
  $match = [regex]::Match($url, '#access=([A-Za-z0-9_-]+)')
  if (-not $match.Success) { Show-Error '访问链接格式无法识别。'; exit 1 }
  $token = $match.Groups[1].Value
  try {
    Invoke-RestMethod -Method Post -Uri "$base/api/v1/shutdown" -Headers @{
      Authorization = "Bearer $token"
    } -TimeoutSec 10 | Out-Null
  } catch {
    Show-Error ("停止请求失败：`n" + $_.Exception.Message)
    exit 1
  }
  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline) {
    if (-not (Test-Health)) { break }
    Start-Sleep -Milliseconds 300
  }
  if (Test-Health) {
    Show-Error '已发送停止请求，但工作台仍在运行，请查看数据目录中的日志。'
    exit 1
  }
  Show-Info '工作台已停止。'
  exit 0
}

$allow = @()
if ($config -and $config.allow) {
  $allow = @($config.allow | Where-Object { $_ -and ([string]$_).Trim() })
}
if (-not $allow.Count) {
  if ($NoUi) {
    Show-Error '尚未配置授权目录：config\workbench.json 需要 allow 数组。'
    exit 1
  }
  $selected = Select-Directory
  if (-not $selected) { Show-Info '未选择授权目录，已取消。'; exit 0 }
  $allow = @($selected)
  try { Save-Config -Allow $allow -Port $port -DataDir $(if ($config) { $config.dataDir } else { '' }) -Node $(if ($config) { $config.node } else { '' }) }
  catch { Show-Error ("无法保存配置：`n" + $_.Exception.Message); exit 1 }
}

if (Test-Health) {
  $url = Get-AccessUrl
  if ($url) { Open-Browser $url; exit 0 }
  Show-Error "工作台端口 $port 已被占用，但找不到访问链接：`n$urlFile"
  exit 1
}

$node = Find-Node ([string]$(if ($config) { $config.node } else { '' }))
if (-not $node) {
  Show-Error '未找到可用的 Node.js（需要 22.16 或更高版本）。请安装 Node.js，或在 config\workbench.json 中用 "node" 指定 node.exe 的完整路径。'
  exit 1
}
$tsx = Join-Path $Repo 'node_modules\tsx\dist\cli.mjs'
if (-not (Test-Path -LiteralPath $tsx)) {
  Show-Error "缺少依赖：$tsx`n请先在项目目录运行一次 pnpm install。"
  exit 1
}

# Git for Windows is needed for project registration and isolated copies.
if (-not (Get-Command git.exe -ErrorAction SilentlyContinue)) {
  foreach ($gitDir in @((Join-Path $env:ProgramFiles 'Git\cmd'), 'C:\Git\cmd')) {
    if (Test-Path -LiteralPath (Join-Path $gitDir 'git.exe')) {
      $env:PATH = "$gitDir;$env:PATH"
      break
    }
  }
}

if (-not (Test-Path -LiteralPath $dataDir)) {
  New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
}
$outLog = Join-Path $dataDir 'workbench.log'
$errLog = Join-Path $dataDir 'workbench.err.log'
$inLog = Join-Path $dataDir 'workbench.in.log'
[System.IO.File]::WriteAllText($inLog, '')

$arguments = @('--import', 'tsx', (Join-Path $Repo 'src\v2\start.ts'))
foreach ($directory in $allow) {
  $arguments += @('--allow', [string]$directory)
}
$arguments += @('--data-dir', $dataDir, '--port', [string]$port)
$argumentLine = ($arguments | ForEach-Object { Quote-Argument ([string]$_) }) -join ' '

$process = Start-Process -FilePath $node -ArgumentList $argumentLine -WorkingDirectory $Repo `
  -WindowStyle Hidden -RedirectStandardInput $inLog -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru

$url = $null
$deadline = (Get-Date).AddSeconds(30)
while ((Get-Date) -lt $deadline) {
  if ($process.HasExited) { break }
  if (Test-Health) {
    $url = Get-AccessUrl
    if ($url) { break }
  }
  Start-Sleep -Milliseconds 300
}

if (-not $url -and (Test-Health)) {
  # Another launcher may have started the workbench while this one was trying.
  $url = Get-AccessUrl
}
if (-not $url) {
  $tail = ''
  if (Test-Path -LiteralPath $errLog) {
    $tail = (Get-Content -LiteralPath $errLog -Tail 10 -Encoding UTF8) -join "`n"
  }
  Show-Error "工作台启动失败。`n日志：$errLog`n$tail"
  exit 1
}

Open-Browser $url
exit 0
