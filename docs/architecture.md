# 地球相册 · 完整技术文档 v2.2

> 更新日期：2026-05-02（v2.2 新增：互动功能完整层 — Stories / 留言 / 博主说 / 弹幕 / Telegram Bot）  
> 状态：阶段 0-5 完成，线上运行中  
> 适用对象：接手此项目的开发者 / AI

---

## 一、项目概览

把 iPhone 多年旅行照片做成 **3D 地球形态的私人记忆可视化网站**。打开页面，一颗真实地球缓缓自转，旅行足迹以金色光点散布其上，去过的国家被金色半透明多边形点亮。点击光点，镜头飞行落地，右侧抽屉展示该地点照片和个人心得。

**核心情感**：「原来这些年我去过这么多地方」

---

## 二、域名与服务映射

| 域名 | 服务 | 实际用途 | 状态 |
|------|------|---------|------|
| `your-album.example.com` | Cloudflare Pages | 网站主页面（index.html + locations.json） | ✅ 使用中 |
| `r2.your-domain.com` | Cloudflare R2 | 照片缩略图 CDN（thumbs/256/ 和 thumbs/2048/） | ✅ 使用中 |
| `api.your-domain.com` | Cloudflare Worker | 心得读写 + 隐藏照片状态读写 API | ✅ 使用中 |
| `earth-album.pages.dev` | Cloudflare Pages | Pages 默认域名，**无人使用，无法删除** | 闲置 |
| `earth-album-api.alyssa-e2b.workers.dev` | Cloudflare Worker | Worker 默认域名，**无人使用，可在 Dashboard 禁用** | 闲置 |

> ⚠️ `pub-XXXXXXXXXXXXXXXXXXXXXX.r2.dev` 是 R2 旧默认公开 URL，已全部替换为 `r2.your-domain.com`，可在 R2 bucket Settings 里关闭 Public Access 禁用它（关闭不影响自定义域名）。

---

## 三、各操作使用的域名

| 操作 | 域名 | 协议 |
|------|------|------|
| **访问网站** | `your-album.example.com` | HTTPS → Pages CDN |
| **加载照片缩略图** | `r2.your-domain.com` | HTTPS → R2 CDN |
| **上传照片到 R2** | `{account_id}.r2.cloudflarestorage.com` | S3 API（内部，不经过公开域名） |
| **读取心得** | `api.your-domain.com` | HTTPS → Worker → D1 |
| **保存心得** | `api.your-domain.com` | HTTPS → Worker → D1 |
| **设置隐藏照片** | `api.your-domain.com` | HTTPS → Worker → D1 |
| **读取隐藏状态** | `api.your-domain.com` | HTTPS → Worker → D1 |
| **验证管理员密码** | `api.your-domain.com` | HTTPS → Worker（环境变量比对） |
| **部署网站** | wrangler CLI → Pages API | 无公开域名 |

---

## 四、整体技术架构

```
iPhone「网站可见相册」
    │  iCloud 自动同步
    ▼
Mac 照片 App（Photos Library）
    │  每周一 launchd 定时任务触发 sync.sh
    ▼
export_and_process.py（Python 3.11）
    ├─ osxphotos 读取照片库
    ├─ 过滤：有 GPS + 在「网站可见相册」+ 或历史缩略图已存在
    ├─ macOS sips 转换 HEIC → JPEG
    ├─ Pillow 生成 256px / 2048px 缩略图
    ├─ BigDataCloud API 反向地理编码（中文城市名，写死进 JSON）
    ├─ Haversine 公式地点聚合（5km 阈值）
    └─ 输出 locations.json（含 cityName、country、R2 URL）
    │
    ▼
upload_to_r2.py（boto3 + 8 线程并发）
    └─ 通过 S3 API 上传 thumbs/ 到 Cloudflare R2（已有文件跳过）
    │  ⚠️ 上传走内部 API，不经过 r2.your-domain.com
    │
    ▼
Cloudflare R2（对象存储）
    ├─ thumbs/256/<uuid>.jpg    约 40KB/张，抽屉预览用
    └─ thumbs/2048/<uuid>.jpg   约 1.8MB/张，Lightbox 大图用
    │
    ▼
wrangler pages deploy（Cloudflare Pages）
    ├─ index.html     前端全部逻辑（CesiumJS + 原生 JS）
    └─ locations.json 地点数据（含城市名 + R2 URL）
    │
    ▼（每次部署后自动清除缓存）
Cloudflare Cache Purge API
    └─ 只清除 locations.json 的 CDN 缓存

用户浏览器
    ├─ fetch('locations.json')          ← your-album.example.com（Pages CDN）
    ├─ CesiumJS 渲染 3D 地球
    ├─ 图片 src → r2.your-domain.com/...  ← R2 CDN 直出，不经 Pages
    ├─ 心得/隐藏读写 → api.your-domain.com → Worker → D1
    └─ 密码验证 → api.your-domain.com/verify → Worker（环境变量）
```

---

## 五、Cloudflare 产品使用清单

| 产品 | 用途 | 免费额度 |
|------|------|---------|
| **Pages** | 托管静态网站 | 无限带宽 |
| **R2** | 照片缩略图存储 | 10GB 存储 + 1000万次读/月 |
| **Worker** | 心得 & 隐藏照片 API + 密码验证 | 10万次请求/天 |
| **D1** | SQLite 数据库（心得 + 隐藏状态） | 5GB 存储 |

**R2 当前用量**：约 1GB（661 张 × 两档缩略图）

---

## 六、自动同步流程（每周一凌晨 3 点）

```
launchd 触发 sync.sh
  │
  ├─ 步骤 1：export_and_process.py
  │    从 Mac 照片库导出新照片 → 生成缩略图 → 反向地理编码 → 输出 locations.json
  │
  ├─ 步骤 2：upload_to_r2.py
  │    新缩略图上传到 R2（已有的跳过，UUID 文件名永不变）
  │
  ├─ 步骤 3：wrangler pages deploy
  │    把 index.html + locations.json 部署到 Cloudflare Pages
  │
  ├─ 步骤 4：CF Cache Purge API
  │    清除 locations.json 的 CDN 缓存（让新照片立即对访客可见）
  │
  └─ macOS 系统通知提示完成
```

---

## 七、前端功能详解（index.html）

### 7.1 CesiumJS 地球

| 配置 | 值 | 说明 |
|------|-----|------|
| 图层 | `AERIAL_WITH_LABELS` | 卫星图 + 城市标注 |
| 地形 | World Terrain | 真实 3D 地形 |
| 基础颜色 | `#000000`（黑色） | 无贴图区域显示黑色 |
| 大气层 | 关闭 | 避免蓝色光晕 |
| 昼夜 | `enableLighting = true` | 真实昼夜分界 |
| Bloom | 开启 | 光点和边缘发光效果 |
| 图层饱和度 | 0.55 | 卫星图色彩偏暗沉稳 |

### 7.2 光点系统

- **大小分级**：100+ 张→16px，30+→13px，10+→10px，其余→7px
- **脉冲动画**：`CallbackProperty` 每帧回调，全局共享 `_pulseT`（2 秒周期），所有光点同步呼吸
- **颜色**：金色 `#FFD56B`，外圈光晕同色低透明度
- **国家染色**：从 CDN 加载 GeoJSON，射线法 PiP 判断覆盖的国家，金色半透明填充

### 7.3 飞行弧线

- 按照片拍摄时间排序地点，相邻地点间画抛物线弧（高度按距离比例）
- 最多 60 条弧线，距离 < 1.5° 跳过（避免同城短弧）
- 越新的弧线越亮（透明度渐变）
- 使用 `PolylineGlowMaterialProperty` 发光材质

### 7.4 左侧面板

**组件结构**（从上到下）：

```
FOOTPRINT · LIVE（统计卡）
  ├─ 总照片数（大数字）
  ├─ 年份范围
  └─ LOCATIONS / YEARS 次级统计

ALL LOCATIONS（城市列表）
  ├─ 按 cityName 合并同名城市
  ├─ 只显示拍摄时间 > 15 天的照片（旧照片）
  ├─ 默认显示前 10 个，底部「展开全部 N 个城市」
  └─ 点击城市 → 相机飞行 + 打开抽屉

RECENTLY（近期动态）
  ├─ 仅显示拍摄时间 ≤ 15 天的照片
  ├─ 横向缩略图滚动条（最多 12 张预览）
  └─ 点击 / 「查看全部」→ 打开抽屉
```

**面板收起**：左侧 `◀/▶` 按钮，手机端改为 `☰/×` 从底部弹出

### 7.5 照片分类逻辑（纯前端，无需后端）

```javascript
const RECENTLY_DAYS = 15;
const cutoff = new Date(Date.now() - 15 * 86400000);

// 拍摄时间 ≤ 15天 → RECENTLY
// 拍摄时间 > 15天 → ALL LOCATIONS（按 cityName 分组）
```

每次打开网页自动重算，不需要重新部署。

### 7.6 右侧抽屉

- 英雄图：取该地点第一张照片的 256px 缩略图作为背景
- 城市名 + 国家（来自 `locations.json` 的 `cityName`/`country`，无延迟）
- 坐标或合并说明（多个同名地点合并时显示「X 个地点 · 共 N 张」）
- 按 30 天间隔自动分组旅行次数
- 3 列照片网格，懒加载
- 点缩略图 → Lightbox（加载 2048px 大图）
- 点空白处关闭

### 7.7 心得（Journal）功能

- **读取**：页面加载时 `GET /notes`（`api.your-domain.com`）→ D1 → 返回所有心得
- **编辑**：需要密码验证（`POST /verify` → Worker）
- **保存**：`POST /notes` → D1，同时更新 localStorage 缓存
- **密码存储**：仅在 Worker 环境变量 `EDIT_PASSWORD`，源码不含任何密码

### 7.8 照片隐藏功能

- **Admin 模式**：顶栏 🔒 ADMIN 按钮，输密码 → `POST /verify` 验证
- **单地点操作**：抽屉里多选照片 → 「设为不可见」/ 「恢复可见」
- **全局管理**：「📷 照片管理」按钮 → 全屏展示所有照片，点击单张切换状态
- **存储**：`POST /hidden` → D1，全量覆盖
- **生效**：普通访客加载时隐藏照片不渲染，Admin 可见（带 🚫 标记）

### 7.9 入场动画 & 自动归位

- **入场动画**：页面加载后相机飞行至中国大陆全览（105°E, 35°N, 高度 4,000,000m），3 秒后左侧面板自动打开
- **自动归位**：用户松开鼠标/触摸后，5 秒无操作自动飞回中国全览图（`scheduleAutoReturn()`）
- **关闭抽屉归位**：点击 × 关闭地点抽屉后触发归位动画

### 7.10 移动端适配

- **侧栏统一**：手机/桌面均为左侧侧边栏（`width: 62vw`），不使用底部弹出
- **Viewport meta**：`<meta name="viewport" content="width=device-width, initial-scale=1" />` — 缺少此标签会导致所有移动端 CSS 失效
- **iOS 防缩放**：所有 `<input>` / `<textarea>` 在 `≤768px` 时强制 `font-size: 16px`，防止 iOS Safari 自动缩放页面
- **操作按钮**：右上角三个云朵形按钮（`border-radius: 22px 22px 22px 6px`）竖排：🔒 ADMIN / ✨ 博主去哪了 / 💬 留言

### 7.11 旅行故事（Stories）

- 点击顶栏 ✨ 「博主去哪了」按钮，从 RECENTLY 最新照片中随机取最多 20 张进入故事模式
- **全屏覆盖**：黑底，顶部进度条组，照片居中全屏展示，底部显示城市 + 时间
- **播放逻辑**：每张 2000ms，进度条同步推进，自动顺序播放完毕后显示结束卡
- **手势支持**：左右滑动切换（TouchEvent，`swipeDelta > 30px`），点击左/右半屏切换
- **关闭**：右上角 × 按钮（`z-index: 10`，高于结束卡）

### 7.12 访客留言

- 点击 💬 「留言」按钮弹出玻璃态弹窗（`rgba(8,14,28,0.35)` + `blur(32px)`）
- **表单字段**：昵称（可选）+ 留言内容（必填）
- **客户端指纹采集**（前端 `collectFingerprintInfo()`，与网络请求并行执行）：

  | 字段 | 采集方式 | 备注 |
  |------|---------|------|
  | Referrer | `document.referrer` | 为空则显示「直接访问」 |
  | 精确浏览器版本 | `navigator.userAgentData.getHighEntropyValues()` | 仅 Chromium；Safari 降级用 UA 正则 |
  | 设备型号 | `userAgentData.model` | Android 可得（如 Pixel 7）；iOS 始终为空 |
  | GPU 型号 | WebGL `WEBGL_debug_renderer_info` 扩展 | 可得显卡完整名称 |
  | Canvas 指纹 | 绘图后 FNV-1a hash → 8位十六进制 | 同浏览器+GPU 唯一 |
  | 网络类型 | `navigator.connection.type/effectiveType` | WiFi / 移动网络·5G；iOS Safari 不支持 |
  | 屏幕详情 | `screen.width×height @devicePixelRatio colorDepth` | — |
  | CPU 核数 | `navigator.hardwareConcurrency` | — |
  | 内存 | `navigator.deviceMemory` | 近似值（1/2/4/8 GB） |
  | 电量 | `navigator.getBattery()` | 百分比 + 是否充电 |
  | 传感器 | `typeof DeviceMotionEvent/OrientationEvent` | 仅检测可用性，不申请权限 |

- **服务器端采集**（Worker，用户无法伪造）：IP / 国家 / 城市 / 运营商 / `TLS版本` / `加密套件` / `HTTP协议`（TLS 信息为 JA3/JA4 的降级替代，真正的 JA3/JA4 需 Cloudflare Enterprise）
- **存储**：`POST /message` → D1 `messages` 表，新增字段存入 `extra` JSON 列（`ALTER TABLE ... ADD COLUMN extra TEXT`）
- **Telegram 通知**：null 字段自动过滤，只展示有值的侦探信息
- **Admin 查看**：`GET /messages`（需密码）→ 返回最新 100 条留言（含所有客户端信息）

### 7.13 博主说（Owner Posts）

- **展示**：左侧面板内 RECENTLY 区域上方，展示最新 10 条已发布动态
- **发布方式一（Admin 面板）**：登录 ADMIN 后点「＋ 发布新动态」，输入内容 → `POST /owner-posts`
- **发布方式二（Telegram Bot）**：发送 `/publish 你想说的话` 给 Bot，自动写入 D1
- **管理**：支持删除（`action: delete`）/ 发布切换（`action: toggle`），Bot 用 `/posts` 查看列表、`/delete ID` 删除
- **存储**：D1 `owner_posts` 表，`is_published` 字段控制可见性

### 7.14 弹幕系统

| 项目 | 值 |
|------|-----|
| 面板位置 | 右下角固定（`position:fixed; bottom:20px; right:16px`） |
| 默认状态 | **收起**（`collapsed` class），有人发弹幕时自动展开 |
| 可见行数 | 6 行（`#danmaku-messages-wrap height: 156px`） |
| 单行高度 | 可变（`min-height: 26px`，长文本自动换行） |
| 滚动方向 | 持续向上，无缝循环（克隆双轨技术，不弹回顶部） |
| 滚动节奏 | 每 2500ms 上移一条 |
| 字体 | `-apple-system, 'PingFang SC'`，`font-size: 11.5px`，`font-weight: 300` |
| 数据来源 | D1 `danmaku` 表，5 秒轮询最新 50 条 |
| 去重 | `danmakuKnownIds`（Set），发送后用 DB `last_row_id` 替换临时 id |
| 别名 | 自动生成（形容词 + 名词随机组合，存 localStorage） |
| 脏话过滤 | Worker 端正则替换为 `***` |
| 保留数量 | 最新 100 条（旧数据自动清理） |

**无缝循环原理**：DOM 渲染两份列表（原始 + `.dm-clone`），滚到末尾时动画滚进克隆副本的第 0 条，动画结束（650ms）后无动画重置 transform 到真正的第 0 条，用户感知不到跳变。

**发送流程**：乐观渲染（`temp_xxx` 临时 id 立即追加）→ 展开面板 → 滚到新消息 → 后台 POST 写 D1 → 拿到真实 `last_row_id` 替换临时 id → 5 秒后 fetchDanmaku 用 content+alias 匹配临时条目去重。

---

## 八、后端 Worker（earth-album-api）

**文件**：`worker/index.js`  
**配置**：`wrangler-worker.toml`  
**绑定域名**：`api.your-domain.com`  
**数据库**：D1 `earth-album-notes`（ID: `<YOUR_D1_DATABASE_ID>`）

### API 接口

| 方法 | 路径 | 认证 | 说明 |
|------|------|------|------|
| POST | `/verify` | Bearer 密码 | 验证管理员密码，返回 `{ok:true}` 或 401 |
| GET | `/notes` | 无 | 返回所有心得 `{locId: text}` |
| POST | `/notes` | Bearer 密码 | 保存/删除单条心得 `{locationId, text}` |
| GET | `/hidden` | 无 | 返回隐藏照片 UUID 列表 `[id1, id2...]` |
| POST | `/hidden` | Bearer 密码 | 全量更新隐藏列表 `{ids: [...]}` |
| POST | `/message` | 无 | 访客留言（存 D1 + 推送 Telegram），收集客户端信息 |
| GET | `/messages` | Bearer 密码 | Admin 查看所有留言（最新 100 条，含完整客户端信息） |
| GET | `/owner-posts` | 无 | 返回已发布的博主说（最新 10 条） |
| POST | `/owner-posts` | Bearer 密码 | 新增 / 删除 / 切换发布状态 `{content}` / `{action:'delete',id}` / `{action:'toggle',id}` |
| GET | `/danmaku` | 无 | 返回最新 50 条弹幕（正序） |
| POST | `/danmaku` | 无 | 发弹幕（脏话过滤 → 存 D1，返回 `{ok,content,alias,id}`） |
| POST | `/telegram-webhook` | TG_CHAT_ID 校验 | 接收 Bot 指令：`/publish`、`/posts`、`/delete`、`/help` |

### D1 表结构

```sql
CREATE TABLE notes (
  location_id TEXT PRIMARY KEY,
  content     TEXT NOT NULL DEFAULT '',
  updated_at  DATETIME DEFAULT (datetime('now'))
);

CREATE TABLE hidden_photos (
  photo_id  TEXT PRIMARY KEY,
  hidden_at DATETIME DEFAULT (datetime('now'))
);

CREATE TABLE messages (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  nickname     TEXT,
  content      TEXT NOT NULL,
  ip           TEXT,
  country      TEXT,
  city         TEXT,
  organization TEXT,
  user_agent   TEXT,
  language     TEXT,
  timezone     TEXT,
  screen       TEXT,
  extra        TEXT,   -- JSON：referrer/gpu/canvasFp/network/screenFull/cpu/memory/battery/sensors/tls 等
  created_at   DATETIME DEFAULT (datetime('now'))
);

CREATE TABLE owner_posts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  content      TEXT NOT NULL,
  is_published INTEGER DEFAULT 1,
  created_at   DATETIME DEFAULT (datetime('now'))
);

CREATE TABLE danmaku (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  content    TEXT NOT NULL,
  alias      TEXT,
  created_at DATETIME DEFAULT (datetime('now'))
);
```

### 密码管理

- 密码只存在 Worker 环境变量 `EDIT_PASSWORD`
- **改密码**：Dashboard → Workers → `earth-album-api` → Settings → Variables and Secrets → 编辑 `EDIT_PASSWORD` → Save（立即生效，无需重新部署）
- 前端源码中不含任何密码，任何人查看源码都找不到密码值

---

## 九、Telegram Bot 集成

**Bot Token**：`TG_BOT_TOKEN`（Worker 环境变量）  
**Chat ID**：`TG_CHAT_ID`（Worker 环境变量，仅接受来自此 ID 的指令）

### 通知：访客留言时自动推送

```
🌍 有人来你的地球相册留言啦！

👤 昵称：xxx
💬 留言：「xxx」

── 侦探小助手收集到的线索 🔍 ──
📍 位置：城市，国家 🇨🇳
🏢 运营商：xxx
🌐 IP：1.2.3.4
📱 设备：iPhone · iOS 18.0
🖥 浏览器：Safari 18.0
🗣 语言：zh-CN
📐 屏幕：390x844
🕐 时区：Asia/Shanghai
⏰ 时间：2026/5/2 18:00:00
```

### 指令：管理博主说

| 指令 | 说明 |
|------|------|
| `/publish 内容` | 发布一条博主说（立即上线） |
| `/posts` | 查看最近 10 条博主说（含 ID 和发布状态） |
| `/delete ID` | 删除指定 ID 的博主说 |
| `/help` | 查看指令列表 |

### Webhook 配置

在 Telegram Bot 设置中将 Webhook 指向：  
`https://api.your-domain.com/telegram-webhook`

安全校验：Worker 只处理 `chat.id === TG_CHAT_ID` 的消息，其他来源直接忽略。

---

## 十、数据文件说明

| 文件 | 内容 | 更新方式 |
|------|------|---------|
| `locations.json` | 所有地点数据（含城市名、R2 URL） | 每次 sync.sh 重新生成 |
| `hidden.json` | 隐藏照片 UUID 列表（本地备份） | 已改为 D1，此文件仅作本地备份 |
| `notes.json` | 心得备份（本地） | 已改为 D1，此文件仅作本地备份 |
| `.env` | R2 凭证 + CF Cache Purge 凭证（不可提交 git） | 手动维护 |
| `sync.log` | 自动同步日志 | 每次 sync.sh 追加 |

### locations.json 单条格式

```json
{
  "id": "loc-0001",
  "lat": 31.2304,
  "lng": 121.4737,
  "cityName": "上海市",
  "country": "中国",
  "photos": [
    {
      "id": "A85E4C4F-944A-4A81-9B7D-9D7C113C7FB3",
      "filename": "IMG_3187.HEIC",
      "takenAt": "2026-04-25T14:23:11",
      "lat": 31.2304,
      "lng": 121.4737,
      "thumb256": "https://r2.your-domain.com/thumbs/256/<uuid>.jpg",
      "thumb2048": "https://r2.your-domain.com/thumbs/2048/<uuid>.jpg"
    }
  ]
}
```

---

## 十一、缓存策略与注意事项

### Cloudflare Cache Rules 配置（your-domain.com Zone）

已在 Dashboard → your-domain.com → Caching → Cache Rules 配置以下规则，**顺序很重要**：

| Order | 规则名 | 匹配条件 | 动作 | 状态 |
|-------|--------|---------|------|------|
| 1 | 全部文件不缓存 | All incoming requests | Browser TTL Bypass | ⚠️ Disabled（保留备用） |
| 2 | css固定缓存2h | File extension = css | Eligible, Browser TTL 2h | Active |
| 3 | json固定缓存 | File extension = json | Eligible | Active |
| 4 | **earthalbum_Worker API 完全不缓存** | Hostname = `api.your-domain.com` | **Bypass cache** | ✅ Active |
| 5 | **earthalbum_R2照片永久缓存** | Hostname = `r2.your-domain.com` | Eligible, Edge TTL 1年, Browser TTL 1年 | ✅ Active |
| 6 | **earthalbum_locations.json 短 Browser TTL** | Hostname = `your-album.example.com` AND URI Path = `/locations.json` | Eligible, Browser TTL 5分钟 | ✅ Active |

> ⚠️ **规则 4 必须在规则 3 之前生效**（Order 4 < 3？）— 实际上规则按 Order 从上到下匹配，**一旦命中就停止**。`api.your-domain.com` 的请求会在规则 4 被 Bypass，不会被规则 3 的 json 规则命中，顺序正确。

### 缓存规则解释

| 资源 | 缓存策略 | 原因 |
|------|---------|------|
| `thumbs/256/*.jpg` | 永久缓存（1年，immutable） | UUID 文件名，上传后内容永不变 |
| `thumbs/2048/*.jpg` | 永久缓存（1年，immutable） | 同上 |
| `locations.json` | Edge 由 Pages 管理 + Purge；Browser TTL 5分钟 | 每周同步更新，5分钟内用户自动拿到新数据 |
| `api.your-domain.com` 所有请求 | 完全不缓存（Bypass） | Worker 返回动态数据，缓存会导致心得/隐藏状态读到旧数据 |
| `index.html` | Pages 自动管理 | 每次部署 Pages 自动刷新 |

### ⚠️ 重要：不要轻易改动的配置

1. **R2 自定义域名 `r2.your-domain.com`**  
   所有照片 URL（1300+ 条）都写死在 `locations.json` 里。改域名 = 所有照片 404，需要重新跑脚本替换全部 URL 并重新部署。

2. **Worker 域名 `api.your-domain.com`**  
   前端 `index.html` 里 `WORKER_URL` 写死了这个地址。改域名 = 心得、隐藏照片、密码验证全部失效，需要改代码重新部署 Pages。

3. **R2 Bucket 名称 `earth-album`**  
   `upload_to_r2.py` 和 `wrangler-worker.toml` 里写死。不要改。

4. **照片缩略图的缓存头（immutable）**  
   不要删除或改短。照片 UUID 文件名保证内容不变，永久缓存是正确行为，能极大减少 R2 读取次数和用户加载时间。

5. **不要手动清除照片 URL 的 CDN 缓存**  
   照片是 immutable 的，清除了也不会更新任何内容，只会造成下次访问回源到 R2，浪费免费额度。  
   **每次同步只需清除一个 URL 的缓存**：`https://your-album.example.com/locations.json`（sync.sh 已自动处理）。

6. **D1 数据库 ID**  
   `wrangler-worker.toml` 里的 `database_id` 不要改，改了 Worker 就找不到数据库，心得和隐藏状态全部丢失。

---

## 十二、关键配置参数速查

| 参数 | 位置 | 当前值 | 说明 |
|------|------|--------|------|
| `WORKER_URL` | `index.html` 顶部 | `https://api.your-domain.com` | Worker 地址 |
| `RECENTLY_DAYS` | `index.html` JS | `15` | 多少天内算「近期」 |
| `CITY_PAGE` | `index.html` JS | `10` | 城市列表默认显示数量 |
| `EDIT_PASSWORD` | Worker 环境变量 | （Dashboard 查看） | 管理员密码，**不在源码里** |
| `CLUSTER_DISTANCE_KM` | `export_and_process.py` | `5.0` | 地点聚合阈值（km） |
| `VISIBLE_ALBUM` | `export_and_process.py` | `网站可见相册` | iPhone 相册名 |
| `THUMB_SIZES` | `export_and_process.py` | `[256, 2048]` | 生成的缩略图尺寸 |
| `JPEG quality` | `export_and_process.py` | `95` | 缩略图压缩质量 |
| R2 public domain | `sync.sh` / `.env` | `r2.your-domain.com` | R2 自定义域名 |
| `CF_ZONE_ID` | `.env` | `efeb27dc...` | your-domain.com 的 Zone ID |
| `CF_CACHE_PURGE_TOKEN` | `.env` | （见 .env） | Cache Purge 专用 Token |
| 同步周期 | `com.earthalbum.sync.plist` | 每周一 03:00 | launchd 定时 |
| `WRAP_H` | `index.html` JS | `156` | 弹幕可见区高度（px），= 6行 × 26px |
| `danmakuLimit` | `localStorage / index.html` | `20` | 弹幕队列最大条数 |
| `TG_BOT_TOKEN` | Worker 环境变量 | （Dashboard 查看） | Telegram Bot Token |
| `TG_CHAT_ID` | Worker 环境变量 | （Dashboard 查看） | Telegram Chat ID（仅此 ID 可控制 Bot） |

---

## 十三、项目文件树

```
earth-album/
├── index.html                  # 前端全部逻辑（唯一入口）
├── locations.json              # 地点数据（每次同步更新）
├── notes.json                  # 心得本地备份
├── hidden.json                 # 隐藏照片本地备份
├── _headers                    # Cloudflare Pages 缓存规则
├── .env                        # R2 凭证 + CF 凭证（⚠️ 不提交 git）
├── .gitignore                  # 排除 thumbs/、.env 等
├── .wranglerignore             # 排除 thumbs/ 不上传 Pages
│
├── export_and_process.py       # 照片导出 + 缩略图 + 地理编码
├── upload_to_r2.py             # 上传到 R2（S3 内部 API）
├── geocode_locations.py        # 一次性补充旧数据城市名
├── clear_r2.py                 # 清空 R2 bucket（谨慎使用）
├── sync.sh                     # 一键同步脚本（含自动清缓存）
│
├── worker/
│   └── index.js                # Cloudflare Worker（心得 + 隐藏 + 验证 API）
├── wrangler.toml               # Pages 部署配置
├── wrangler-worker.toml        # Worker 部署配置（含 D1 绑定）
├── schema.sql                  # D1 建表语句
├── com.earthalbum.sync.plist   # macOS launchd 定时任务配置
│
├── thumbs/                     # 本地缩略图（已上传 R2 可删）
│   ├── 256/                    # 小图，约 40KB/张
│   └── 2048/                   # 大图，约 1.8MB/张
│
└── 阶段一文档.md               # 项目历史文档
```

---

## 十四、常用操作命令

```bash
# 手动同步一次（导出 + 上传 + 部署 + 清缓存）
bash sync.sh

# 只重新部署前端（不处理照片）
cp index.html /tmp/earth-deploy/
cp locations.json /tmp/earth-deploy/
wrangler pages deploy /tmp/earth-deploy --project-name earth-album --branch production

# 重新部署 Worker
wrangler deploy --config wrangler-worker.toml

# 给 locations.json 补城市名（一次性）
python3 geocode_locations.py

# 测试：导出前 10 张照片
python3.11 export_and_process.py --limit 10 --r2-base-url https://r2.your-domain.com

# 手动清除 locations.json 缓存
source .env && curl -s -X POST "https://api.cloudflare.com/client/v4/zones/${CF_ZONE_ID}/purge_cache" \
  -H "Authorization: Bearer ${CF_CACHE_PURGE_TOKEN}" \
  -H "Content-Type: application/json" \
  --data '{"files":["https://your-album.example.com/locations.json"]}'

# 查看同步日志
tail -50 sync.log

# 查看 Pages 部署版本列表
wrangler pages deployment list --project-name earth-album
```

---

## 十五、待办

| 功能 | 状态 | 备注 |
|------|------|------|
| 省级行政区染色 | 未做 | 需要省级 GeoJSON |
| 时间轴滑块 | 未做 | 按年份筛选照片 |
| 手机端 UI 精细适配 | 基础完成 | 可继续打磨 |
| iCloud 同步完成后补充照片 | 待做 | iCloud 仍在同步中 |
| 禁用 Worker 默认域名 | 待做 | Dashboard → earth-album-api → Settings → 关闭 workers.dev |
| 更新 schema.sql | ✅ 完成 | 已补充全部 5 张表（含 messages.extra 列） |
| Admin 弹幕条数设置 | 待做 | UI 控件（目前只能改 localStorage `dm-limit`） |
