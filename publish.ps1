# 发布脚本：升级版本号 -> 语法检查 -> 提交 -> 推送
# Greasy Fork 与 OpenUserJS 已绑定本仓库，推送后会自动同步
#
# 用法：
#   ./publish.ps1                      # 仅提交并推送当前改动
#   ./publish.ps1 -Bump patch          # 版本号 +0.0.1
#   ./publish.ps1 -Bump minor -Message "feat: 新功能"
param(
  [string]$Message = "chore: update userscript",
  [ValidateSet("", "major", "minor", "patch")]
  [string]$Bump = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

$file = Join-Path $root "bandori-live2d-expression-diff.user.js"
if (-not (Test-Path $file)) { throw "找不到用户脚本：$file" }

if ($Bump) {
  $text = [IO.File]::ReadAllText($file)
  if ($text -notmatch "@version\s+(\d+)\.(\d+)\.(\d+)") { throw "无法解析 @version" }
  $maj = [int]$Matches[1]; $min = [int]$Matches[2]; $pat = [int]$Matches[3]
  switch ($Bump) {
    "major" { $maj++; $min = 0; $pat = 0 }
    "minor" { $min++; $pat = 0 }
    "patch" { $pat++ }
  }
  $newVer = "$maj.$min.$pat"
  $text = [regex]::Replace($text, "@version\s+\d+\.\d+\.\d+", "@version      $newVer", 1)
  [IO.File]::WriteAllText($file, $text, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "版本号 -> $newVer"
}

node --check $file
if ($LASTEXITCODE -ne 0) { throw "语法检查失败，已中止发布" }

git add -A
git diff --cached --quiet
if ($LASTEXITCODE -eq 0) {
  Write-Host "没有需要提交的改动"
  exit 0
}

git commit -m $Message
git push
Write-Host "已推送，Greasy Fork / OpenUserJS 将自动同步"
