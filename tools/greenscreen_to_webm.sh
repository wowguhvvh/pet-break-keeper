#!/usr/bin/env bash
# 文件：tools/greenscreen_to_webm.sh
# 说明：macOS / Linux 一键将纯绿幕猫狗短视频转换为带 Alpha 透明通道的高清 VP9 WebM，
#       可直接导入 Pet Gatekeeper 作为出场动画或第二段趴睡陪伴动画。
# 用法：chmod +x tools/greenscreen_to_webm.sh
#       ./tools/greenscreen_to_webm.sh "samples/示例_近景黑猫走步_纯绿幕.mp4"

set -euo pipefail

if [ $# -lt 1 ]; then
  echo "用法：$0 <绿幕视频路径> [输出WebM路径]"
  echo "示例：$0 \"samples/示例_近景黑猫走步_纯绿幕.mp4\""
  exit 1
fi

INPUT_PATH="$1"
if [ ! -f "$INPUT_PATH" ]; then
  echo "[错误] 未找到输入视频文件：$INPUT_PATH" >&2
  exit 1
fi

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "[错误] 未检测到 ffmpeg，在 macOS 上可执行：brew install ffmpeg" >&2
  exit 1
fi

if [ $# -ge 2 ] && [ -n "$2" ]; then
  OUTPUT_PATH="$2"
else
  DIR_NAME="$(dirname "$INPUT_PATH")"
  BASE_NAME="$(basename "$INPUT_PATH")"
  STEM="${BASE_NAME%.*}"
  OUTPUT_PATH="${DIR_NAME}/${STEM}-transparent.webm"
fi

KEY_COLOR="${KEY_COLOR:-0x00FF00}"
SIMILARITY="${SIMILARITY:-0.24}"
BLEND="${BLEND:-0.08}"
MAX_HEIGHT="${MAX_HEIGHT:-760}"
FPS="${FPS:-24}"
CRF="${CRF:-24}"

FILTER_CHAIN="fps=${FPS},scale=-2:'min(${MAX_HEIGHT},ih)':flags=lanczos,colorkey=${KEY_COLOR}:${SIMILARITY}:${BLEND},despill=type=green:mix=0.6:expand=0,format=yuva420p"

echo "[Pet Gatekeeper] 正在转换高清透明 WebM..."
echo "  输入：$INPUT_PATH"
echo "  输出：$OUTPUT_PATH"

ffmpeg -y -i "$INPUT_PATH" -an -vf "$FILTER_CHAIN" \
  -c:v libvpx-vp9 -pix_fmt yuva420p -b:v 0 -crf "$CRF" \
  -deadline good -cpu-used 2 -auto-alt-ref 0 "$OUTPUT_PATH"

SIZE_KB="$(du -k "$OUTPUT_PATH" | awk '{print $1}')"
echo "[完成] 已生成高清透明萌宠视频（约 ${SIZE_KB} KB）：$OUTPUT_PATH"
