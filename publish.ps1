# 发布脚本：升级版本号 -> 语法检查 -> 提交 -> 推送（如有远端）
# 分发渠道：GitHub Pages 分发主页（docs/index.html）、Greasy Fork、OpenUserJS：
#   推送后 GitHub 仓库与 Pages 自动更新；Greasy Fork / OpenUserJS 需手动上传 .user.js 更新版本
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
$remote = git remote get-url origin 2>$null
if ($LASTEXITCODE -eq 0 -and $remote) {
  git push
  Write-Host "已推送，绑定的分发站将自动同步"
} else {
  Write-Host "无 GitHub 远端，已本地提交。请手动上传 .user.js 到 Greasy Fork / OpenUserJS"
}
