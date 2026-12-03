<#
  文件：tools/greenscreen_to_webm.ps1
  说明：将任意绿幕猫/狗短视频一键去绿幕并转为带 Alpha 透明通道的高清 WebM，
        可直接导入 Pet Gatekeeper 作为出场动画或趴睡陪伴动画。
#>

param(
  [Parameter(Mandatory = $true)]
  [string]$InputPath,

  [string]$OutputPath = "",
  [string]$KeyColor = "0x00FF00",
  [double]$Similarity = 0.24,
  [double]$Blend = 0.08,
  [int]$MaxHeight = 760,
  [int]$Fps = 24,
  [int]$Crf = 24
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $InputPath)) {
  Write-Error "未找到输入视频文件：$InputPath"
  exit 1
}

$ffmpegCmd = Get-Command ffmpeg -ErrorAction SilentlyContinue
if (-not $ffmpegCmd) {
  Write-Error "未检测到 ffmpeg，请先安装 ffmpeg 并加入系统 PATH。"
  exit 1
}

$resolvedInput = (Resolve-Path $InputPath).Path
if ([string]::IsNullOrWhiteSpace($OutputPath)) {
  $dir = Split-Path $resolvedInput -Parent
  $baseName = [System.IO.Path]::GetFileNameWithoutExtension($resolvedInput)
  $OutputPath = Join-Path $dir "$baseName-transparent.webm"
}

# 滤镜链：限制高度与帧率 -> 绿幕色度抠图 -> 去绿边溢色(despill) -> 输出带透明通道的 yuva420p
$filterChain = "fps=$Fps,scale=-2:'min($MaxHeight,ih)':flags=lanczos,colorkey=${KeyColor}:${Similarity}:${Blend},despill=type=green:mix=0.6:expand=0,format=yuva420p"

Write-Host "[Pet Gatekeeper] 正在转换高清透明 WebM..." -ForegroundColor Cyan
Write-Host "  输入：$resolvedInput"
Write-Host "  输出：$OutputPath"

& ffmpeg -y -i $resolvedInput -an -vf $filterChain -c:v libvpx-vp9 -pix_fmt yuva420p -b:v 0 -crf $Crf -deadline good -cpu-used 2 -auto-alt-ref 0 $OutputPath

if ($LASTEXITCODE -eq 0 -and (Test-Path $OutputPath)) {
  $kb = [math]::Round((Get-Item $OutputPath).Length / 1024, 1)
  Write-Host "[完成] 已生成高清透明萌宠视频（${kb} KB）：$OutputPath" -ForegroundColor Green
} else {
  Write-Error "转换失败，请检查输入视频是否为纯色绿幕素材。"
  exit 1
}
