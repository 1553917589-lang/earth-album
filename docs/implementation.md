# 地球相册 · 技术实现细节文档

> 写给自己和 AI 助手：本文聚焦「怎么实现的」，讲清楚每个功能背后的技术选型、数据流、坑和权衡。
> 配合阶段二文档（架构总览）一起读。

---

## 1. CesiumJS 地球渲染

### 核心初始化

```javascript
const viewer = new Cesium.Viewer('cesium-container', {
  terrainProvider: Cesium.createWorldTerrain(),
  imageryProvider: new Cesium.IonImageryProvider({ assetId: 2 }), // AERIAL_WITH_LABELS
  // 关闭所有内置 UI 控件
  animation: false, timeline: false, geocoder: false, ...
});
viewer.scene.globe.enableLighting = true; // 真实昼夜
viewer.scene.postProcessStages.bloom.enabled = true;
viewer.imageryLayers.get(0).saturation = 0.55; // 卫星图偏暗
```

### 光点实体（Billboard）

所有地点光点通过 `viewer.entities.add()` 创建，大小按照片数分级。  
**脉冲动画**用 `CallbackProperty` 而非 CSS 动画——Cesium 是 WebGL 渲染，不走 DOM：

```javascript
const _pulseT = { v: 0 }; // 全局共享，所有光点同步呼吸
setInterval(() => { _pulseT.v = (Date.now() % 2000) / 2000; }, 16);

pixelSize: new Cesium.CallbackProperty(() => {
  const s = Math.sin(_pulseT.v * Math.PI * 2);
  return baseSize + s * 2; // 振幅 ±2px
}, false)
```

### 国家染色

从 `https://cdn.jsdelivr.net/npm/world-atlas@2/countries-110m.json` 加载 TopoJSON，  
解析出每个国家的 GeoJSON Polygon/MultiPolygon，逐一检查 `locations.json` 的 GPS 坐标是否在其中（射线法 PiP），命中则用 `viewer.entities.add` 创建金色半透明面。

### 飞行弧线

```javascript
// 两点间抛物线：取中间插值点，高度 = 地理距离(度) × 比例系数
const arcHeight = dist * 50000; // 粗略经验值
const midPoint = Cesium.Cartesian3.lerp(start, end, 0.5, new Cesium.Cartesian3());
// 用 PolylineGlowMaterialProperty 发光效果
```

---

## 2. 左侧面板与照片分组

### 数据分组逻辑

`locations.json` 加载后，**纯前端**计算两种视图：

```javascript
const RECENTLY_DAYS = 15;
const cutoff = new Date(Date.now() - RECENTLY_DAYS * 86400000);

locations.forEach(loc => {
  loc.photos.forEach(p => {
    const taken = new Date(p.takenAt);
    if (taken > cutoff) recentlyPhotos.push(p);  // → RECENTLY 横向滚动
    // else → ALL LOCATIONS 按 cityName 分组（不按 loc.id 分，同城市合并）
  });
});
```

重要：同名城市会合并展示（展示合并后总照片数），但相机飞行目标取合并组中第一个地点的坐标。

### 面板 z-index 层级

```
z-index 9999  密码弹窗、留言弹窗、Stories 全屏
z-index 500   Lightbox 大图
z-index 200   右上角操作按钮（#action-btns）
z-index 150   左侧面板（#panel）
z-index 100   地点抽屉（#drawer）
z-index 50    弹幕面板（#danmaku-panel）
z-index 1     CesiumJS canvas
```

---

## 3. 密码验证流程

```
用户输入密码
  │
  └─ POST /verify { Authorization: Bearer <密码> }
        │
        ├─ Worker 比对环境变量 EDIT_PASSWORD
        │
        ├─ 成功 → 前端将密码存 sessionPassword（内存变量）
        │         后续所有写操作都带上 Authorization 头
        │
        └─ 失败 → 401，提示错误
```

密码**不存 localStorage / Cookie**，只活在内存（`sessionPassword` 变量），刷新页面即失效。  
Worker 源码和 Pages 源码均不含密码明文，密码只在 Worker 环境变量里。

---

## 4. 照片隐藏机制

隐藏列表在 D1，以 `photo_id`（UUID）为主键。  
**Admin 写入**：`POST /hidden { ids: [...] }` — 全量覆盖（先 DELETE 全部，再批量 INSERT）：

```javascript
await env.DB.prepare('DELETE FROM hidden_photos').run();
const stmts = ids.map(id =>
  env.DB.prepare('INSERT OR IGNORE INTO hidden_photos (photo_id) VALUES (?)').bind(id)
);
await env.DB.batch(stmts); // D1 批量操作
```

**前端过滤**：渲染照片格 grid 时跳过 `hiddenIds.has(photo.id)` 的条目；Admin 模式下渲染但加 `🚫` 遮罩。

---

## 5. 访客留言：客户端指纹收集

### 信息来源分层

| 来源 | 数据 | 可信度 |
|------|------|--------|
| Cloudflare CF 对象（服务器端） | IP、国家、城市、运营商、TLS版本、加密套件、HTTP协议 | 高（用户无法伪造） |
| HTTP 请求头（服务器端） | User-Agent、Accept-Language | 中（可伪造，但通常真实） |
| JS 前端采集（客户端） | GPU、Canvas指纹、网络类型、屏幕、电量、传感器、Referrer | 中（隐私模式/防指纹浏览器会屏蔽） |

### 前端 `collectFingerprintInfo()` 采集项

```javascript
// Referrer（来源页）
fp.referrer = document.referrer || null;

// 精确浏览器版本 —— User-Agent Client Hints（仅 Chromium 系支持）
const uaData = await navigator.userAgentData.getHighEntropyValues([
  'architecture', 'model', 'platform', 'platformVersion', 'fullVersionList'
]);
// fullVersionList 示例：[{brand:"Google Chrome", version:"124.0.6367.82"}, ...]
fp.browserFull = `${brand.brand} ${brand.version}`;  // Chrome 124.0.6367.82
fp.deviceModel = uaData.model;      // Android 可得 "Pixel 7"，iOS 始终为空（Apple 隐私政策）
fp.osFull      = `${uaData.platform} ${uaData.platformVersion}`;

// GPU 型号 —— WebGL WEBGL_debug_renderer_info 扩展
const ext = gl.getExtension('WEBGL_debug_renderer_info');
fp.gpu = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
// 示例："ANGLE (Apple, APPLE M3, OpenGL 4.1)"、"ANGLE (NVIDIA GeForce RTX 4080 Direct3D11)"

// Canvas 指纹 —— 同一浏览器+GPU 的渲染结果是唯一的
// 绘制相同图形，对 base64 dataURL 做 FNV-1a hash → 8位十六进制
let h = 0x811c9dc5;
for (let i = 0; i < data.length; i++) { h ^= data.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
fp.canvasFp = h.toString(16).padStart(8, '0');

// 网络类型 —— navigator.connection（Android Chrome 支持，iOS Safari 不支持）
fp.network = conn.type === 'wifi' ? 'WiFi' : `移动网络 · ${conn.effectiveType.toUpperCase()}`;
fp.downlink = `↓${conn.downlink} Mbps`;

// 硬件
fp.cpu    = `${navigator.hardwareConcurrency} 核`;  // CPU 线程数
fp.memory = `约 ${navigator.deviceMemory} GB RAM`;  // 近似值（1/2/4/8GB 几档）
fp.battery = `${Math.round(bat.level * 100)}%${bat.charging ? ' ⚡充电中' : ''}`;

// 传感器（不申请权限，只检测 API 是否存在）
fp.sensors = [
  typeof DeviceMotionEvent !== 'undefined' && '加速度计',
  typeof DeviceOrientationEvent !== 'undefined' && '陀螺仪',
].filter(Boolean).join(' + ');
```

### Worker 端 TLS 信息（免费可用）

```javascript
const tlsVersion = request.cf?.tlsVersion;  // "TLSv1.3"
const tlsCipher  = request.cf?.tlsCipher;   // "AEAD-AES256-GCM-SHA384"
const httpProto  = request.cf?.httpProtocol;// "HTTP/2" 或 "HTTP/3"
```

这三个字段组合后相当于 TLS 握手特征，是 JA3/JA4 的降级替代。真正的 JA3/JA4（TLS ClientHello 完整指纹）需要 Cloudflare Enterprise Bot Management，个人项目无法使用。

### UA 解析：完整版本号

```javascript
// 完整版本优先用前端 userAgentData（Chromium 系）
// 降级用 UA 正则，提取完整 major.minor.patch.build
if (/Chrome\/([\d.]+)/.test(ua) && !/Edg/.test(ua)) browser = `Chrome ${ua.match(/Chrome\/([\d.]+)/)?.[1]}`;
if (/Version\/([\d.]+).*Safari/.test(ua))            browser = `Safari ${ua.match(/Version\/([\d.]+)/)?.[1]}`;
// 旧代码只提取 major，现在提取完整版本
```

### D1 存储：extra JSON 列

新字段不单独建列，全部序列化为 JSON 存入 `messages.extra`（`ALTER TABLE messages ADD COLUMN extra TEXT`）。优点：schema 不频繁变更，新增字段无需 migration。

```javascript
const extra = JSON.stringify({ tls, referrer, gpu, canvasFp, network, screenFull, cpu, memory, battery, sensors, ... });
```

### Telegram 通知格式（含新字段）

```
🌍 有人来你的地球相册留言啦！

👤 昵称：Alyssa
💬 留言：「你好啊」

── 侦探小助手收集到的线索 🔍 ──
📍 位置：深圳，中国 🇨🇳
🏢 运营商：UNICOM
🌐 IP：1.2.3.4
🔗 来源：直接访问
🔐 协议：HTTP/2  TLSv1.3  AEAD-AES256-GCM-SHA384
📱 设备：iPhone · iOS 17.4
🖥 浏览器：Chrome 124.0.6367.82
🎮 显卡：ANGLE (Apple, APPLE M3, OpenGL 4.1)
🖱 Canvas指纹：a3f7c2b1
📡 网络：WiFi  ↓45.2 Mbps
📐 屏幕：390×844 @3x 30bit
💻 硬件：6 核  约 6 GB RAM
🔋 电量：78% ⚡充电中
📡 传感器：加速度计 + 陀螺仪
🗣 语言：zh-CN
🕐 时区：Asia/Shanghai
⏰ 时间：2026/5/2 22:30:00
```

null 字段自动过滤，不展示空行。

---

## 6. 博主说（Owner Posts）双通道发布

**通道一：Web Admin**
```
登录 ADMIN → 点「＋」→ 输内容 → POST /owner-posts {content}
                        Worker INSERT into owner_posts (is_published=1)
```

**通道二：Telegram Bot**
```
发 /publish 今天在上海   (Telegram App)
  ↓
POST /telegram-webhook  (Telegram → Worker)
  ↓
校验 chat.id === TG_CHAT_ID
  ↓
INSERT INTO owner_posts (content, is_published=1)
  ↓
回复 ✅ 已发布：「今天在上海」
```

Webhook 安全性：只校验 `chat.id`（自己的 chat），外人发消息给 Bot 会被直接 `return new Response('ok')`，不执行任何操作。

---

## 7. 弹幕系统：无缝循环滚动实现

### 为什么不用 CSS animation

弹幕内容动态变化（5 秒轮询），CSS `@keyframes` 无法在运行时插入新条目；JS 控制的 `transform: translateY` 可以随时重新计算。

### 克隆双轨技术

```
DOM 结构（renderDanmakuMsgs 生成）：
  .danmaku-msg  ← 原始列表（0..N-1）
  .danmaku-msg  ←
  ...
  .dm-clone     ← 克隆列表（0..N-1 的副本，紧接原始列表末尾）
  .dm-clone
  ...
```

滚动时只操作 `danmakuScrollIdx`（原始列表的下标）。到达 `N-1` 时：

```javascript
// 1. 动画滚进克隆的第 0 条（用户看到"下一条"）
danmakuMsgsEl.style.transition = 'transform 0.6s ...';
danmakuMsgsEl.style.transform = `translateY(-${clone0.offsetTop}px)`;

// 2. 动画结束（650ms）后无动画重置到原始第 0 条（内容一样，用户看不出）
setTimeout(() => {
  danmakuScrollIdx = 0;
  danmakuMsgsEl.style.transition = 'none';
  danmakuMsgsEl.style.transform = `translateY(-${originals[0].offsetTop}px)`;
  _dmWrapping = false;
}, 650);
```

`_dmWrapping` 标志防止 `setInterval` 在动画期间触发下一跳。

### 发送去重机制

**问题**：乐观渲染用 `temp_xxx` 占位，5 秒内 `fetchDanmaku` 从 DB 拿到真实 id，由于 `knownIds` 里只有 `temp_xxx` 不认识真实 id，导致重复。

**双重保险**：
1. `sendDanmaku` 拿到 Worker 返回的 `last_row_id` 后立即替换 temp 条目 id 并加入 `knownIds`
2. `fetchDanmaku` 扫描时额外做 content+alias 匹配，命中临时条目则替换 id 而非追加

```javascript
// Worker POST /danmaku 返回
const result = await env.DB.prepare('INSERT INTO danmaku ...').bind(...).run();
return json({ ok: true, content: filtered, alias: safeAlias, id: result.meta.last_row_id });
```

---

## 8. Stories（旅行故事）实现

### 数据源

不需要后端，从前端已有的 `recentlyPhotos` 数组随机取最多 20 张：
```javascript
const pool = [...recentlyPhotos].sort(() => Math.random() - 0.5).slice(0, 20);
```

### 进度条

每张 2000ms，用 CSS `transition` 在 `width: 0 → 100%`：
```javascript
bar.style.transition = `width ${STORY_DURATION}ms linear`;
bar.style.width = '100%';
```
切换时 `clearTimeout` + 强制 `width: 0`（取消 transition 再赋值）。

### 手势

```javascript
let touchStartX = 0;
el.addEventListener('touchstart', e => { touchStartX = e.touches[0].clientX; });
el.addEventListener('touchend', e => {
  const delta = e.changedTouches[0].clientX - touchStartX;
  if (delta > 30) prevStory();
  else if (delta < -30) nextStory();
});
```

---

## 9. iOS Safari 防缩放

iOS Safari 在 `font-size < 16px` 的 `<input>` 获得焦点时会自动缩放页面。

**根本解法**（优于 `user-scalable=no`）：
```css
@media (max-width: 768px) {
  input, textarea, select { font-size: 16px !important; }
}
```

`user-scalable=no` 会同时禁止用户手动缩放，无障碍体验差，不推荐。

同时，`sendDanmaku` 发送后主动 `input.blur()` 收起键盘，避免键盘残留引起布局偏移。

---

## 10. 自动归位（Auto-Return）

```javascript
let _autoReturnTimer = null;
const HOME_CAMERA = { lon: 105, lat: 35, alt: 4_000_000, duration: 2.5 };

function scheduleAutoReturn() {
  clearTimeout(_autoReturnTimer);
  _autoReturnTimer = setTimeout(flyHome, 5000);
}

// 绑定到全局 mouseup / touchend
document.addEventListener('mouseup', scheduleAutoReturn);
document.addEventListener('touchend', scheduleAutoReturn);

// 关闭抽屉时也触发
function closeDrawer() {
  drawer.classList.remove('open');
  scheduleAutoReturn();
}
```

用户任何交互（mousedown / touchstart）时取消计时器，松手后重新计 5 秒。

---

## 11. Cloudflare D1 使用要点

### 批量写入用 batch

```javascript
const stmts = ids.map(id => env.DB.prepare('INSERT ...').bind(id));
await env.DB.batch(stmts); // 单次网络往返执行多条语句
```

### last_row_id 获取

```javascript
const result = await env.DB.prepare('INSERT INTO danmaku ...').bind(...).run();
const newId = result.meta.last_row_id;
```

### UPSERT（心得保存）

```sql
INSERT INTO notes (location_id, content, updated_at)
VALUES (?, ?, datetime('now'))
ON CONFLICT(location_id)
DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at
```

---

## 12. 脏话过滤

Worker 端，简单正则替换：
```javascript
const PROFANITY = ['fuck','shit','bitch','ass','damn','bastard','cunt',
  '傻逼','操你','去你妈','妈的','草泥马','废物','滚','白痴','蠢货','臭不要脸','脑残','死去','混蛋'];

function filterProfanity(text) {
  let out = text;
  for (const w of PROFANITY) {
    out = out.replace(new RegExp(w, 'gi'), '***');
  }
  return out;
}
```

alias 和 content 都过滤，过滤后长度限制：content 30 字符，alias 20 字符。

---

## 13. 国旗 Emoji 生成

```javascript
function countryFlag(code) {
  if (!code || code.length !== 2) return '';
  // A=65, 🇦=0x1F1E6，所以偏移量 = 0x1F1E6 - 65 = 0x1F1E1 = 0x1F1E0 + 1
  return String.fromCodePoint(...[...code.toUpperCase()].map(c => 0x1F1E0 + c.charCodeAt(0) - 65));
}
// countryFlag('CN') → '🇨🇳'
```

原理：区域指示符号 A-Z 对应 Unicode U+1F1E6~U+1F1FF，两个区域指示符号组合成国旗 emoji。

---

## 14. 玻璃态（Glassmorphism）效果

网站背景是黑色 CesiumJS 地球，玻璃效果的原理是 `backdrop-filter: blur()` 模糊**背景后方**的内容。  
相机对准中国时，地球表面的卫星图（山脉/城市/海洋色彩）透过玻璃面板，产生磨砂玻璃效果。  
如果对着宇宙黑色区域，透出来的是纯黑，面板就显黑色，这是正常现象。

```css
.panel-card {
  background: rgba(255,255,255,0.05); /* 白色 5% 透明度 */
  backdrop-filter: blur(28px);
  -webkit-backdrop-filter: blur(28px); /* Safari 前缀必须 */
  border: 1px solid rgba(255,255,255,0.12);
}
```
