<#
.SYNOPSIS
  ccs-ssh-sync 自动安装入口 (PowerShell)
  若当前系统 PowerShell 执行策略限制脚本运行，请直接运行根目录 .\install.cmd 或 node scripts/install.js
#>
$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error "未检测到 Node.js，请先安装 Node.js >= 22.13（推荐 v24+）：https://nodejs.org/"
  exit 1
}

Push-Location $RepoRoot
try {
  & node (Join-Path $RepoRoot "scripts\install.js") @args
  exit $LASTEXITCODE
} finally {
  Pop-Location
}
