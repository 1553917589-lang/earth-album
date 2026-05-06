# 🌍 Earth Album · 个人旅行相册 3D 地球可视化

把多年 iPhone 旅行照片做成一颗会自转的 3D 地球，旅行足迹用金色光点标在地表，去过的国家被金色多边形点亮。点击光点弹出抽屉看那座城市的所有照片。

带 **AI 语义搜索**（用 Llama Vision 自动给每张照片打中文描述 + 标签，bge-m3 转 1024 维向量存 Cloudflare Vectorize，访客输入"温暖的回忆""海边日落"也能召回）+ **手势控制**（MediaPipe 摄像头识别，无接触操作地球）。

---

## ✨ 主要功能

- **3D 地球** · CesiumJS + 卫星图 + 实时昼夜 + Bloom 发光效果
- **光点 + 飞行弧线** · 旅行轨迹按时间排序连线
- **国家染色** · 去过的国家自动金色填充
- **照片浏览** · 点光点弹出抽屉、Lightbox 大图
- **AI 语义搜索** · Vectorize 向量搜索，支持模糊语义
- **手势控制** · MediaPipe Hands，5 种手势（旋转/缩放/点击/握拳停/退出）
- **留言系统** · 访客留言 + 客户端指纹采集（GPU/Canvas/电量等）
- **博主说** · 短动态发布（支持 Telegram Bot 远程发）
- **弹幕墙** · 公开弹幕实时滚动
- **管理员模式** · 隐藏照片 / 编辑心得 / 查看留言
- **自动同步** · macOS launchd 每周一凌晨从 Mac 照片库增量同步

---

## 🛠 技术栈

| 类别 | 用了什么 | 用途 |
|---|---|---|
| **前端** | CesiumJS 1.119, 原生 JS / CSS | 3D 地球渲染 + 全部 UI |
| **后端** | Cloudflare Workers | API（心得/留言/AI 搜索/Telegram） |
| **数据库** | Cloudflare D1（SQLite） | 心得、留言、弹幕、博主说、AI 元数据 |
| **对象存储** | Cloudflare R2 | 照片缩略图（256px / 2048px） |
| **AI 视觉** | Workers AI · Llama 3.2 11B Vision | 给照片生成中文描述 + 标签 |
| **AI Embedding** | Workers AI · bge-m3 | 描述 → 1024 维向量 |
| **向量数据库** | Cloudflare Vectorize | 语义搜索的 ANN 索引 |
| **手势识别** | MediaPipe Hands | 摄像头 → 21 个手部关键点 |
| **托管** | Cloudflare Pages | 静态前端（无限带宽免费） |
| **数据管道** | Python 3.11 + osxphotos + Pillow + boto3 | Mac 照片库 → R2 |
| **定时同步** | macOS launchd | 每周一 03:00 自动跑同步脚本 |
| **通知** | Telegram Bot API | 留言通知 + 远程发布博主说 |

> **总成本**：完全免费（在 Cloudflare 免费额度内）。Workers AI 每天 10,000 Neurons 免费，足够建库 + 日常搜索。

---

## 🏗 整体架构

### 数据管道（每周自动跑一次）

```mermaid
flowchart LR
    A[iPhone 照片<br/>iCloud 同步] --> B[Mac 照片库]
    B --> C[osxphotos<br/>过滤有 GPS 的]
    C --> D[Pillow 生成<br/>256/2048 缩略图]
    D --> E[BigDataCloud<br/>反向地理编码]
    E --> F[Haversine 聚合<br/>5km 阈值]
    F --> G[locations.json]
    D --> H[boto3 上传 R2]
    G --> I[wrangler pages deploy]
    H --> J[(R2)]
    I --> K[(Pages)]
```

### 在线请求（用户访问时）

```mermaid
flowchart TD
    U[浏览器] -->|加载页面| P[Cloudflare Pages]
    P -->|index.html + locations.json| U
    U -->|加载图片| R[(R2)]
    U -->|心得/留言/弹幕<br/>AI 搜索| W[Cloudflare Worker]
    W --> D1[(D1)]
    W --> V[(Vectorize)]
    W --> AI[Workers AI<br/>Llama / bge-m3]
    W -->|留言通知| TG[Telegram Bot]
```

### AI 搜索流程

```mermaid
flowchart LR
    Q[用户输入<br/>'温暖的回忆'] -->|2| E[bge-m3<br/>embedding]
    E --> Vec[1024 维向量]
    Vec --> VQ[Vectorize.query<br/>topK=30]
    VQ -->|photo_id 列表| DJ[D1 JOIN<br/>取 description/tags]
    DJ --> R[结果列表]
    R --> UI[前端展示<br/>+ 高亮地球光点]
    
    subgraph 离线建库（每张照片只跑一次）
      P[R2 缩略图] --> LV[Llama Vision<br/>生成中文描述 + tags]
      LV --> D1W[写 D1<br/>photo_ai_meta]
      LV --> EMB[bge-m3<br/>描述 → 向量]
      EMB --> VW[写 Vectorize]
    end
```

---

## 📁 目录结构

```
earth-album/
├── index.html                    # 前端全部逻辑（CesiumJS + AI搜索 + 手势）
├── schema.sql                    # D1 数据库建表（含 AI 相关 3 张表）
├── wrangler.toml                 # Cloudflare Pages 配置
├── wrangler-worker.toml.example  # Worker 配置模板（复制改名后填）
├── .env.example                  # R2/CF/TG 凭证模板
├── _headers                      # Pages 缓存头规则
├── locations.example.json        # 数据格式示例
│
├── worker/
│   └── index.js                  # Cloudflare Worker 后端
│                                 # 路由：/notes /hidden /message /danmaku
│                                 #       /owner-posts /telegram-webhook
│                                 #       /ai/* (search, tag-one, index-photos…)
│
├── scripts/                      # 数据管道脚本
│   ├── export_and_process.py     # 从 Mac 照片库导出 + 缩略图 + 地理编码
│   ├── upload_to_r2.py           # boto3 多线程上传 R2
│   ├── geocode_locations.py      # 单独跑反向地理编码
│   ├── sync.sh                   # 一键同步（导出+上传+部署+清缓存）
│   ├── com.earthalbum.sync.plist # macOS launchd 定时配置
│   └── ...                       # cleanup_r2 / clear_r2 / scan_sensitive
│
└── docs/
    ├── architecture.md           # 完整架构文档（数据流、缓存、部署）
    └── implementation.md         # 技术细节（CesiumJS / 弹幕 / 指纹 / AI）
```

---

## 🚀 部署指南

### 0. 准备

- Node.js 18+
- Python 3.11
- 一个 Cloudflare 账号（免费）
- 一个域名（可选，CF 也能给免费 *.pages.dev）

### 1. 克隆

```bash
git clone https://github.com/<你的用户名>/earth-album.git
cd earth-album
```

### 2. 创建 Cloudflare 资源

```bash
npm install -g wrangler
wrangler login

# D1 数据库
wrangler d1 create earth-album-notes
# ↑ 把返回的 database_id 填进 wrangler-worker.toml

# R2 桶
wrangler r2 bucket create earth-album

# Vectorize 索引（AI 搜索用）
wrangler vectorize create earth-album-photos --dimensions=1024 --metric=cosine

# Pages 项目
wrangler pages project create earth-album
```

### 3. 填配置

```bash
cp wrangler-worker.toml.example wrangler-worker.toml
cp .env.example .env
# 编辑这两个文件，填上你的真实值
```

### 4. 建数据库表

```bash
wrangler d1 execute earth-album-notes --remote --file=schema.sql
```

### 5. 设密码 / TG token（推荐用 secret 而不是写 toml）

```bash
wrangler secret put EDIT_PASSWORD --config wrangler-worker.toml
wrangler secret put TG_BOT_TOKEN  --config wrangler-worker.toml   # 可选
wrangler secret put TG_CHAT_ID    --config wrangler-worker.toml   # 可选
```

### 6. 部署 Worker

```bash
wrangler deploy --config wrangler-worker.toml
```

### 7. 改前端的 Worker URL

打开 `index.html`，搜索 `api.your-domain.com`，改成你部署后的 Worker URL（默认是 `https://earth-album-api.<你的子域>.workers.dev`，也可以绑自定义域名）。同样把 R2 公开域名 `r2.your-domain.com` 也改了。

### 8. 跑一遍同步脚本（导出 + 上传 + 部署）

```bash
cd scripts
bash sync.sh
```

第一次会比较慢（导出 + 上传所有缩略图）。完成后访问你的 Pages URL 就能看到效果。

### 9. 启用 AI 搜索（可选）

把所有照片入队 + 跑 AI 索引（要消耗 Workers AI Neurons，~5,000 张照片预计 5 天免费额度内跑完）：

```bash
# 1. 把 locations.json 里的所有 photo 入队
python3 -c "
import json
d = json.load(open('locations.json'))
photos = [{'photo_id': p['id'], 'location_id': loc['id']} for loc in d for p in loc['photos']]
print(json.dumps({'photos': photos}))
" | curl -X POST https://<你的 worker>/ai/seed-queue \
  -H "Authorization: Bearer <你的密码>" \
  -H "Content-Type: application/json" \
  --data-binary @-

# 2. 循环跑批量索引
while true; do
  R=$(curl -s -X POST https://<你的 worker>/ai/index-photos \
    -H "Authorization: Bearer <你的密码>" \
    -H "Content-Type: application/json" \
    -d '{"batch": 5}')
  echo "$R" | python3 -c "import json,sys; r=json.loads(sys.stdin.read()); q=r['queue']; print(f\"done={q['done']}/{q['total']} pending={q['pending']}\")"
  [ "$(echo "$R" | python3 -c 'import json,sys; print(json.loads(sys.stdin.read())["queue"]["pending"])')" = "0" ] && break
  sleep 2
done
```

跑光每日额度会 4006 报错，第二天再来；UTC 0 点重置。

### 10. 设置 macOS 自动同步（可选）

```bash
# 改 plist 里的路径
cp scripts/com.earthalbum.sync.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.earthalbum.sync.plist
```

之后每周一凌晨 3 点自动跑同步。

---

## 📝 主要 API 路由

Worker 暴露的所有 endpoint：

| 方法 | 路径 | 认证 | 说明 |
|---|---|---|---|
| POST | `/verify` | Bearer | 验证管理员密码 |
| GET  | `/notes` | 无 | 读所有心得 |
| POST | `/notes` | Bearer | 写心得 |
| GET  | `/hidden` | 无 | 读隐藏照片列表 |
| POST | `/hidden` | Bearer | 设隐藏列表 |
| GET  | `/danmaku` | 无 | 读最新 50 条弹幕 |
| POST | `/danmaku` | 无 | 发弹幕（脏话过滤） |
| GET  | `/owner-posts` | 无 | 读公开博主说 |
| POST | `/owner-posts` | Bearer | 发/删/切换博主说 |
| POST | `/message` | 无 | 留言 + 客户端指纹 |
| GET  | `/messages` | Bearer | 看所有留言（admin） |
| POST | `/telegram-webhook` | TG_CHAT_ID 校验 | TG Bot 指令 |
| POST | `/ai/seed-queue` | Bearer | AI 索引入队 |
| POST | `/ai/index-photos` | Bearer | 批量索引（每次 N 张） |
| POST | `/ai/tag-one` | Bearer | 单张索引（调试用） |
| POST | `/ai/search` | 无（IP 限流 30/min） | AI 语义搜索 |
| GET  | `/ai/stats` | 无 | 索引进度 |

---

## 🤖 手势控制

打开 `https://<your-album>/?gesture=1`（或访问后按 `G` 键）：

| 手势 | 动作 |
|---|---|
| ✋ 张开手 | 操控杆模式（手位置 → 旋转地球，手前后 → 缩放） |
| ✌️ 拇指+食指伸出（其他三指弯） | 点击模式（光标变金色，地球冻结） |
| 🤏 在点击模式下捏合 0.2 秒 | 触发点击（命中光点开抽屉/命中照片开 Lightbox/空白关抽屉） |
| ✊ 握拳 | 暂停一切（光标变灰） |
| ⌨ G / ESC | 退出手势模式 |

**抽屉打开时**：张开手的 Y 偏移 → 滚动照片列表（替代地球操控）。

> 摄像头视频帧只在浏览器本地处理（MediaPipe WebAssembly），不上传任何服务器。

---

## 🧠 AI 搜索原理（核心实现）

```
照片 ──[Llama 3.2 Vision]──> 中文描述+tags ──[bge-m3]──> 1024 维向量 ──> Vectorize
                              ↓
                              D1 (description, tags, scene_type, ...)

用户输入 ──[bge-m3]──> 查询向量 ──> Vectorize.query topK=30 ──> JOIN D1 ──> 结果
```

- **Vision 模型**给照片生成 60-150 字中文描述 + 8-12 个标签 + scene_type
- **Embedding 模型**把描述转成向量（同一模型，搜索时也用，保证向量空间一致）
- **Vectorize**做 ANN（近似最近邻）相似度搜索
- 搜索时不用 LLM —— 纯向量相似度计算，速度快（~200ms）

详情见 [docs/implementation.md](docs/implementation.md)。

---

## 📜 License

[MIT](LICENSE) · 自由使用 / 修改 / 商用，保留版权声明即可。

---

## 🙋 常见问题

**Q: 没有 Mac 也能用吗？**
A: 前端 + Worker 部分跨平台。但同步脚本依赖 macOS 的 osxphotos（读 Mac 照片库）和 sips 命令。Linux/Windows 用户需要换照片来源（比如直接处理目录里的图片文件）。

**Q: AI 搜索免费够用吗？**
A: 建库一次性消耗大（一张照片 ~50-80 Neurons），600 张需要分 3-6 天免费额度跑完。日常搜索极便宜（每次 ~2 Neurons），10000 Neurons/天免费 = 5000 次搜索/天。

**Q: 不想用 Cloudflare 怎么办？**
A: 主要架构能搬：D1 → SQLite/Postgres，R2 → S3/MinIO，Workers → Node.js/Deno，Vectorize → Pinecone/Qdrant。但需要自己搭服务器、付费、运维。Cloudflare 全家桶适合个人项目。

**Q: 手势识别不准怎么办？**
A: 1) 光线要充足；2) 手离摄像头 30-60cm；3) MediaPipe `modelComplexity=0` 速度快但精度低，可改成 `1` 提高识别率（在 `index.html` 搜索这个常量）；4) 手机端识别效果远不如电脑。
