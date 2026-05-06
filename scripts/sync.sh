#!/bin/bash
# sync.sh · 地球相册一键同步脚本
# 把「网站可见相册」里的新照片同步到网站
#
# 手动运行：bash sync.sh
# 自动定时：见下方 crontab 设置

set -e  # 任何步骤出错就停止

PROJECT="/Users/alyssa/Documents/Code/earth-album"
R2_URL="https://r2.your-domain.com"
LOG="$PROJECT/sync.log"

echo "======================================" | tee -a "$LOG"
echo "🔄 同步开始：$(date)" | tee -a "$LOG"

cd "$PROJECT"

# 从 .env 文件加载凭证（cron 自动运行时也能读到）
if [ -f "$PROJECT/.env" ]; then
  set -a && source "$PROJECT/.env" && set +a
else
  echo "❌ 找不到 .env 文件，请创建 $PROJECT/.env" | tee -a "$LOG"
  exit 1
fi

# 1. 导出新照片 + 生成缩略图
echo "📷 步骤 1/3：导出照片..." | tee -a "$LOG"
python3.11 export_and_process.py --r2-base-url "$R2_URL" 2>&1 | tee -a "$LOG"

# 2. 上传新文件到 R2（已有的自动跳过）
echo "☁️  步骤 2/3：上传到 R2..." | tee -a "$LOG"
python3.11 upload_to_r2.py 2>&1 | tee -a "$LOG"

# 3. 部署到 Cloudflare Pages
echo "🚀 步骤 3/3：部署网站..." | tee -a "$LOG"
mkdir -p /tmp/earth-deploy
cp index.html /tmp/earth-deploy/
cp locations.json /tmp/earth-deploy/
cp notes.json /tmp/earth-deploy/ 2>/dev/null || true
cp hidden.json /tmp/earth-deploy/ 2>/dev/null || true
/opt/homebrew/bin/wrangler pages deploy /tmp/earth-deploy \
  --project-name earth-album \
  --branch production 2>&1 | tee -a "$LOG"

echo "✅ 同步完成：$(date)" | tee -a "$LOG"

# 4. 清除 locations.json 的 CDN 缓存（让新照片立即对访客可见）
echo "🧹 步骤 4/4：清除 CDN 缓存..." | tee -a "$LOG"
curl -s -X POST "https://api.cloudflare.com/client/v4/zones/${CF_ZONE_ID}/purge_cache" \
  -H "Authorization: Bearer ${CF_CACHE_PURGE_TOKEN}" \
  -H "Content-Type: application/json" \
  --data '{"files":["https://your-album.example.com/locations.json"]}' \
  | python3 -c "
import sys, json
d = json.load(sys.stdin)
if d.get('success'):
    print('✅ CDN 缓存已清除')
else:
    print('⚠️  缓存清除失败:', d.get('errors'))
" | tee -a "$LOG"

echo "" | tee -a "$LOG"

# macOS 系统通知
osascript -e 'display notification "地球相册已同步最新照片 🌍" with title "Earth Album" subtitle "同步完成"'
