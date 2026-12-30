param([switch]$Startup)

$ErrorActionPreference = 'Stop'
$Repo = Split-Path -Parent $PSScriptRoot
$launcher = Join-Path $PSScriptRoot 'workbench-launcher.ps1'
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

function New-WorkbenchShortcut([string]$Folder, [string]$Name, [string]$Action) {
  $path = Join-Path $Folder ($Name + '.lnk')
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut($path)
  $shortcut.TargetPath = $powershell
  $shortcut.Arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $launcher + '" -Action ' + $Action
  $shortcut.WorkingDirectory = $Repo
  $shortcut.WindowStyle = 7
  $shortcut.Description = 'AgentOS 本机工作台'
  $shortcut.Save()
  return $path
}

$desktop = [Environment]::GetFolderPath('Desktop')
$start = New-WorkbenchShortcut $desktop 'AgentOS 工作台' 'start'
$stop = New-WorkbenchShortcut $desktop '停止 AgentOS 工作台' 'stop'
Write-Host "已创建桌面快捷方式：`n$start`n$stop"

if ($Startup) {
  $folder = [Environment]::GetFolderPath('Startup')
  $entry = New-WorkbenchShortcut $folder 'AgentOS 工作台' 'start'
  Write-Host "已添加到启动文件夹：$entry"
}
