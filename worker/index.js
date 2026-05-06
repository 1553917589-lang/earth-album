/**
 * earth-album-api · Cloudflare Worker
 *
 * 接口列表：
 *   POST /verify              验证管理员密码
 *   GET  /notes               读取所有心得
 *   POST /notes               保存/删除心得（需密码）
 *   GET  /hidden              读取隐藏照片列表
 *   POST /hidden              更新隐藏照片列表（需密码）
 *   POST /message             访客留言（存 D1 + 发 Telegram）
 *   GET  /messages            读取所有留言（需密码，ADMIN 用）
 *   GET  /owner-posts         读取公开「博主说」
 *   POST /owner-posts         新增/删除「博主说」（需密码）
 *   POST /telegram-webhook    接收 Telegram Bot 指令
 *
 *   ── AI 搜索相关（Layer 1 + Layer 2）──────────────────────────
 *   POST /ai/tag-one          单张照片走完整 AI 流水线（需密码）
 *                             vision → D1 → embedding → Vectorize
 */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { ...cors, 'Content-Type': 'application/json' },
      });

    const authorized = () =>
      request.headers.get('Authorization') === `Bearer ${env.EDIT_PASSWORD}`;

    // ── POST /verify ──────────────────────────────────────────
    if (request.method === 'POST' && url.pathname === '/verify') {
      if (authorized()) return json({ ok: true });
      return json({ error: 'Unauthorized' }, 401);
    }

    // ── GET /notes ────────────────────────────────────────────
    if (request.method === 'GET' && url.pathname === '/notes') {
      const { results } = await env.DB.prepare(
        'SELECT location_id, content FROM notes'
      ).all();
      const map = {};
      results.forEach(r => { map[r.location_id] = r.content; });
      return json(map);
    }

    // ── POST /notes ───────────────────────────────────────────
    if (request.method === 'POST' && url.pathname === '/notes') {
      if (!authorized()) return json({ error: 'Unauthorized' }, 401);
      const { locationId, text } = await request.json();
      if (!locationId) return json({ error: 'missing locationId' }, 400);
      if (text && text.trim()) {
        await env.DB.prepare(`
          INSERT INTO notes (location_id, content, updated_at)
          VALUES (?, ?, datetime('now'))
          ON CONFLICT(location_id)
          DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at
        `).bind(locationId, text.trim()).run();
      } else {
        await env.DB.prepare('DELETE FROM notes WHERE location_id = ?').bind(locationId).run();
      }
      return json({ ok: true });
    }

    // ── GET /hidden ───────────────────────────────────────────
    if (request.method === 'GET' && url.pathname === '/hidden') {
      const { results } = await env.DB.prepare('SELECT photo_id FROM hidden_photos').all();
      return json(results.map(r => r.photo_id));
    }

    // ── POST /hidden ──────────────────────────────────────────
    if (request.method === 'POST' && url.pathname === '/hidden') {
      if (!authorized()) return json({ error: 'Unauthorized' }, 401);
      const { ids } = await request.json();
      await env.DB.prepare('DELETE FROM hidden_photos').run();
      if (Array.isArray(ids) && ids.length > 0) {
        const stmts = ids.map(id =>
          env.DB.prepare('INSERT OR IGNORE INTO hidden_photos (photo_id) VALUES (?)').bind(id)
        );
        await env.DB.batch(stmts);
      }
      return json({ ok: true, count: ids?.length ?? 0 });
    }

    // ── POST /message ─────────────────────────────────────────
    // 访客留言：保存到 D1，并推送 Telegram 通知（含完整客户端信息）
    if (request.method === 'POST' && url.pathname === '/message') {
      const body = await request.json();
      const { nickname, content, timezone, screen, fp = {} } = body;
      if (!content || !content.trim()) return json({ error: 'empty content' }, 400);

      // ── Cloudflare 服务器端信息 ──────────────────────────────
      const ip           = request.headers.get('CF-Connecting-IP') || '未知';
      const country      = request.cf?.country || '未知';
      const city         = request.cf?.city || '未知';
      const organization = request.cf?.asOrganization || '未知';
      const userAgent    = request.headers.get('User-Agent') || '未知';
      const language     = request.headers.get('Accept-Language')?.split(',')[0] || '未知';
      // TLS / 协议（免费 Worker 可用，算半个 JA3）
      const tlsVersion   = request.cf?.tlsVersion   || '';   // e.g. "TLSv1.3"
      const tlsCipher    = request.cf?.tlsCipher     || '';   // e.g. "AEAD-AES256-GCM-SHA384"
      const httpProto    = request.cf?.httpProtocol  || '';   // e.g. "HTTP/2"

      // ── UA 解析（完整版本号） ────────────────────────────────
      const ua = userAgent;
      let device = '未知设备';
      if      (/iPhone/.test(ua))    device = `iPhone · iOS ${ua.match(/CPU iPhone OS ([\d_]+)/)?.[1]?.replace(/_/g,'.') || ''}`.trim();
      else if (/iPad/.test(ua))      device = `iPad · iPadOS ${ua.match(/CPU OS ([\d_]+)/)?.[1]?.replace(/_/g,'.') || ''}`.trim();
      else if (/Android/.test(ua))   device = `Android ${ua.match(/Android ([\d.]+)/)?.[1] || ''}`.trim();
      else if (/Windows NT/.test(ua))device = `Windows ${ua.match(/Windows NT ([\d.]+)/)?.[1] || 'PC'}`;
      else if (/Macintosh/.test(ua)) device = `Mac · macOS ${ua.match(/Mac OS X ([\d_]+)/)?.[1]?.replace(/_/g,'.') || ''}`.trim();
      else if (/Linux/.test(ua))     device = 'Linux';

      // 精确浏览器版本
      let browser = '未知浏览器';
      if (fp.browserFull) {
        browser = fp.browserFull; // 前端通过 User-Agent Client Hints 拿到完整版本
      } else if (/Edg\/([\d.]+)/.test(ua)) {
        browser = `Edge ${ua.match(/Edg\/([\d.]+)/)?.[1]}`;
      } else if (/Chrome\/([\d.]+)/.test(ua) && !/Edg/.test(ua)) {
        browser = `Chrome ${ua.match(/Chrome\/([\d.]+)/)?.[1]}`;
      } else if (/Version\/([\d.]+).*Safari/.test(ua) && !/Chrome/.test(ua)) {
        browser = `Safari ${ua.match(/Version\/([\d.]+)/)?.[1]}`;
      } else if (/Firefox\/([\d.]+)/.test(ua)) {
        browser = `Firefox ${ua.match(/Firefox\/([\d.]+)/)?.[1]}`;
      }

      // ── 存入 D1（含 extra JSON 字段）────────────────────────
      const extra = JSON.stringify({
        tls: [httpProto, tlsVersion, tlsCipher].filter(Boolean).join(' · ') || null,
        referrer:    fp.referrer    || null,
        gpu:         fp.gpu         || null,
        gpuVendor:   fp.gpuVendor   || null,
        canvasFp:    fp.canvasFp    || null,
        network:     fp.network     || null,
        downlink:    fp.downlink    || null,
        screenFull:  fp.screenFull  || null,
        cpu:         fp.cpu         || null,
        memory:      fp.memory      || null,
        battery:     fp.battery     || null,
        sensors:     fp.sensors     || null,
        deviceModel: fp.deviceModel || null,
        osFull:      fp.osFull      || null,
      });

      await env.DB.prepare(`
        INSERT INTO messages (nickname, content, ip, country, city, organization, user_agent, language, timezone, screen, extra)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        nickname?.trim() || null,
        content.trim(),
        ip, country, city, organization,
        userAgent, language,
        timezone || '未知',
        screen   || '未知',
        extra,
      ).run();

      // ── 推送 Telegram ────────────────────────────────────────
      const displayName = nickname?.trim() || '神秘访客';
      const flag = countryFlag(country);
      const tlsLine = [httpProto, tlsVersion, tlsCipher].filter(Boolean).join('  ');

      const lines = [
        `🌍 有人来你的地球相册留言啦！`,
        ``,
        `👤 昵称：${displayName}`,
        `💬 留言：「${content.trim()}」`,
        ``,
        `── 侦探小助手收集到的线索 🔍 ──`,
        `📍 位置：${city !== '未知' ? city + '，' : ''}${country} ${flag}`,
        `🏢 运营商：${organization}`,
        `🌐 IP：${ip}`,
        fp.referrer ? `🔗 来源：${fp.referrer}` : `🔗 来源：直接访问`,
        tlsLine     ? `🔐 协议：${tlsLine}`     : null,
        `📱 设备：${device}`,
        fp.deviceModel ? `📲 型号：${fp.deviceModel}` : null,
        fp.osFull      ? `💿 系统：${fp.osFull}`      : null,
        `🖥 浏览器：${browser}`,
        fp.gpu         ? `🎮 显卡：${fp.gpu}`          : null,
        fp.canvasFp    ? `🖱 Canvas指纹：${fp.canvasFp}` : null,
        fp.network
          ? `📡 网络：${fp.network}${fp.downlink ? '  ' + fp.downlink : ''}`
          : null,
        fp.screenFull  ? `📐 屏幕：${fp.screenFull}`   : null,
        (fp.cpu || fp.memory)
          ? `💻 硬件：${[fp.cpu, fp.memory].filter(Boolean).join('  ')}`
          : null,
        fp.battery     ? `🔋 电量：${fp.battery}`      : null,
        fp.sensors     ? `📡 传感器：${fp.sensors}`    : null,
        `🗣 语言：${language}`,
        `🕐 时区：${timezone || '未知'}`,
        `⏰ 时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`,
      ].filter(l => l !== null).join('\n');

      try {
        await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: env.TG_CHAT_ID, text: lines }),
        });
      } catch(e) { /* Telegram 失败不影响留言保存 */ }

      return json({ ok: true });
    }

    // ── GET /messages ─────────────────────────────────────────
    // ADMIN 查看所有留言
    if (request.method === 'GET' && url.pathname === '/messages') {
      if (!authorized()) return json({ error: 'Unauthorized' }, 401);
      const { results } = await env.DB.prepare(
        'SELECT * FROM messages ORDER BY created_at DESC LIMIT 100'
      ).all();
      return json(results);
    }

    // ── GET /owner-posts ──────────────────────────────────────
    // 公开获取「博主说」（只返回已发布的）
    if (request.method === 'GET' && url.pathname === '/owner-posts') {
      const { results } = await env.DB.prepare(
        'SELECT id, content, created_at FROM owner_posts WHERE is_published = 1 ORDER BY created_at DESC LIMIT 10'
      ).all();
      return json(results);
    }

    // ── POST /owner-posts ─────────────────────────────────────
    // ADMIN 新增或删除「博主说」
    if (request.method === 'POST' && url.pathname === '/owner-posts') {
      if (!authorized()) return json({ error: 'Unauthorized' }, 401);
      const body = await request.json();

      if (body.action === 'delete' && body.id) {
        await env.DB.prepare('DELETE FROM owner_posts WHERE id = ?').bind(body.id).run();
        return json({ ok: true });
      }
      if (body.action === 'toggle' && body.id) {
        await env.DB.prepare(
          'UPDATE owner_posts SET is_published = CASE WHEN is_published = 1 THEN 0 ELSE 1 END WHERE id = ?'
        ).bind(body.id).run();
        return json({ ok: true });
      }
      if (body.content?.trim()) {
        await env.DB.prepare(
          'INSERT INTO owner_posts (content, is_published) VALUES (?, 1)'
        ).bind(body.content.trim()).run();
        return json({ ok: true });
      }
      return json({ error: 'invalid action' }, 400);
    }

    // ── GET /danmaku ──────────────────────────────────────────
    // 获取最新 15 条弹幕
    if (request.method === 'GET' && url.pathname === '/danmaku') {
      const { results } = await env.DB.prepare(
        'SELECT id, content, alias, created_at FROM danmaku ORDER BY id DESC LIMIT 50'
      ).all();
      return json(results.reverse()); // 正序返回
    }

    // ── POST /danmaku ─────────────────────────────────────────
    // 发弹幕：过滤脏话后存 D1
    if (request.method === 'POST' && url.pathname === '/danmaku') {
      const body = await request.json();
      const { content, alias } = body;
      if (!content?.trim()) return json({ error: 'empty' }, 400);

      const filtered = filterProfanity(content.trim()).slice(0, 30);
      if (!filtered) return json({ error: 'filtered' }, 400);
      const safeAlias = alias ? filterProfanity(alias.slice(0, 20)) : '匿名';

      const insertResult = await env.DB.prepare('INSERT INTO danmaku (content, alias) VALUES (?, ?)').bind(filtered, safeAlias).run();
      // 只保留最新 100 条，自动清理老数据
      await env.DB.prepare('DELETE FROM danmaku WHERE id NOT IN (SELECT id FROM danmaku ORDER BY id DESC LIMIT 100)').run();
      // 返回真实 DB id，前端用它去重，避免 5 秒后 fetch 时重复展示
      return json({ ok: true, content: filtered, alias: safeAlias, id: insertResult.meta.last_row_id });
    }

    // ── POST /telegram-webhook ────────────────────────────────
    // 接收 Telegram Bot 指令：/publish /delete /posts
    if (request.method === 'POST' && url.pathname === '/telegram-webhook') {
      const update = await request.json();
      const msg = update?.message;
      if (!msg) return new Response('ok');

      // 只处理来自自己的消息（安全验证）
      if (String(msg.chat?.id) !== String(env.TG_CHAT_ID)) return new Response('ok');

      const text = msg.text?.trim() || '';
      let reply = '';

      if (text.startsWith('/publish ')) {
        const content = text.slice(9).trim();
        if (content) {
          await env.DB.prepare('INSERT INTO owner_posts (content, is_published) VALUES (?, 1)').bind(content).run();
          reply = `✅ 已发布：「${content}」`;
        } else {
          reply = '⚠️ 用法：/publish 你想说的话';
        }
      } else if (text.startsWith('/delete ')) {
        const id = parseInt(text.slice(8).trim());
        if (id) {
          await env.DB.prepare('DELETE FROM owner_posts WHERE id = ?').bind(id).run();
          reply = `🗑 已删除 ID ${id}`;
        }
      } else if (text === '/posts') {
        const { results } = await env.DB.prepare(
          'SELECT id, content, is_published, created_at FROM owner_posts ORDER BY created_at DESC LIMIT 10'
        ).all();
        if (!results.length) {
          reply = '暂无内容';
        } else {
          reply = results.map(r =>
            `[${r.id}] ${r.is_published ? '✅' : '🔴'} ${r.content.slice(0, 40)}${r.content.length > 40 ? '…' : ''}`
          ).join('\n');
        }
      } else if (text === '/help') {
        reply = [
          '📖 地球相册 Bot 指令：',
          '/publish 内容  → 发布「博主说」',
          '/posts         → 查看所有「博主说」',
          '/delete ID     → 删除指定条目',
        ].join('\n');
      }

      if (reply) {
        await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: env.TG_CHAT_ID, text: reply }),
        });
      }
      return new Response('ok');
    }

    // ── POST /ai/accept-license ──────────────────────────────
    // Llama 3.2 系列首次使用前必须接受 Meta Community License
    // 跑一次后整个 CF 账号永久生效，可删除此 endpoint
    if (request.method === 'POST' && url.pathname === '/ai/accept-license') {
      if (!authorized()) return json({ error: 'Unauthorized' }, 401);
      try {
        const r = await env.AI.run('@cf/meta/llama-3.2-11b-vision-instruct', { prompt: 'agree' });
        return json({ ok: true, response: r });
      } catch (e) {
        return json({ error: 'accept failed', detail: e.message }, 500);
      }
    }

    // ── POST /ai/tag-one ──────────────────────────────────────
    // 单张照片走完整 AI 流水线：视觉打标签 + 文本向量化 + 写入 D1 和 Vectorize
    // 用法：POST { photo_id, location_id?, thumb_url? }
    //   - photo_id（必填）：照片的 UUID，对应 locations.json 里 photo.id
    //   - location_id（可选）：照片所属地点 id，存进 Vectorize metadata 用于反查地球光点
    //   - thumb_url（可选）：缩略图 URL，默认从 r2.your-domain.com/thumbs/256/<photo_id>.jpg 拼
    if (request.method === 'POST' && url.pathname === '/ai/tag-one') {
      if (!authorized()) return json({ error: 'Unauthorized' }, 401);

      const body = await request.json();
      const { photo_id, location_id, thumb_url } = body;
      if (!photo_id) return json({ error: 'missing photo_id' }, 400);

      // 默认走 R2 2048px 大图：识别精度优先（256px 在烟花/远景人物等场景下不够）
      // 代价：Neurons 消耗约 ×3-5，但建库是一次性，描述质量收益永久
      const imageUrl = thumb_url || `https://r2.your-domain.com/thumbs/2048/${photo_id}.jpg`;

      // ── 步骤 1：从 R2 拉图片字节 ─────────────────────────────
      let imageBytes;
      try {
        const resp = await fetch(imageUrl);
        if (!resp.ok) {
          return json({ error: `image fetch failed: HTTP ${resp.status}`, url: imageUrl }, 400);
        }
        // Workers AI vision 模型要求 image 字段是 number[]（字节数组）
        imageBytes = [...new Uint8Array(await resp.arrayBuffer())];
      } catch (e) {
        return json({ error: 'image fetch error', detail: e.message, url: imageUrl }, 500);
      }

      // ── 步骤 2：调 Llama 3.2 11B Vision 打标签 ───────────────
      // 设计思路：description 要丰富立体，让 bge-m3 embedding 能覆盖多种模糊语义搜索（如"温暖的回忆""怀旧的傍晚"）
      // 用 Few-shot prompting：给一个完整高质量示例，让模型模仿输出风格
      const visionPrompt = `你是中文图像描述专家，正在为一个旅行相册的「AI 语义搜索」功能打标签。描述质量直接决定搜索效果——访客可能用"温暖的回忆""怀旧的傍晚"这类模糊语义来搜，描述越丰富立体，能召回的相关照片越多。

严格按下面 JSON 格式输出，只输出 JSON 本体，前后不要任何文字、不要包 markdown 代码块：

{
  "description": "...",
  "scene_type": "...",
  "has_people": false,
  "has_text": false,
  "tags": [...]
}

【description 字段】中文 3-5 句、60-150 字，自然流畅的描述性语言，必须涵盖以下七个维度：
1. 场景类型（在哪：海边/街道/餐厅/山顶/室内/咖啡馆…）
2. 主体（有什么/有谁：一对情侣/一碗拉面/一只猫/一栋老建筑…）
3. 动作或状态（在做什么：坐着/牵手/被端上桌/灯光打开…）
4. 时间感（清晨/白天/黄昏/夜晚/深夜）
5. 天气与光线（晴/阴/雨/雪/逆光/柔光/霓虹/烛光…）
6. 主色调（具体说出颜色组合：金黄+橙红 / 蓝紫渐变 / 灰白冷色 / 暖橘+棕…）
7. 氛围情绪（宁静/热闹/温暖/孤独/治愈/浪漫/慵懒/怀旧…）

【tags 字段】8-12 个中文标签，覆盖以下 6 类（每类 1-3 个）：
- 场景类（海边、街道、咖啡馆、山顶、夜市…）
- 主体类（人物、情侣、狗、面条、建筑、花、海浪…）
- 时间类（清晨、黄昏、夜晚、深夜、白天）
- 色彩类（金色、蓝紫色、暖色、冷色、黑白）
- 氛围类（温暖、宁静、热闹、浪漫、治愈、怀旧、孤独）
- 季节类（春、夏、秋、冬、雪景；识别得出再写，否则省略）

【scene_type 字段】必须九选一：风景 / 人像 / 美食 / 建筑 / 夜景 / 动物 / 室内 / 交通 / 其他

【has_people / has_text】布尔值（true 或 false）

参考下面这个高质量示例的风格和详细程度：
{"description":"傍晚的海边沙滩，一对情侣背对镜头牵手望向远方，太阳即将落入海平面。天空呈现橙红到淡紫色的渐变，海面波光粼粼，沙滩上留有零散脚印。整体色调温暖明亮，氛围浪漫宁静。","scene_type":"风景","has_people":true,"has_text":false,"tags":["夕阳","海边","情侣","牵手","黄昏","橙红色","浪漫","温暖","海浪","沙滩"]}

⚠️ 严禁事项：
1. 不要识别具体地标名、人名、品牌名（说"高楼"不说"陆家嘴"，说"咖啡杯"不说"星巴克"）
2. 不要主观评价（不要"很美""非常漂亮""令人惊艳"这类词）
3. tags 数组**只能有 8-12 个不重复元素**，写完立即用 ] 闭合，绝对禁止循环重复同一批 tag
4. 不要识别不确定的元素，宁可省略也不要编造（不确定是什么就不要写出来）
5. 严禁输出 JSON 以外的任何文字、解释、问候语`;

      let aiResp;
      try {
        aiResp = await env.AI.run('@cf/meta/llama-3.2-11b-vision-instruct', {
          image: imageBytes,
          prompt: visionPrompt,
          max_tokens: 512,
        });
      } catch (e) {
        return json({ error: 'vision inference failed', detail: e.message }, 500);
      }

      // CF 返回结构：{ description: "AI 输出的整段文本" }（注意：description 是字段名，里面是模型的全部输出）
      const rawText = aiResp.description ?? aiResp.response ?? aiResp.text ?? '';

      // ── 步骤 3：从模型输出中提取结构化字段（多层容错 parse） ──
      // 三层降级策略：
      //   ① 尝试严格 JSON.parse（最理想情况）
      //   ② 失败则用正则单独抠 description / tags / scene_type / 布尔字段
      //   ③ 即使 JSON 不闭合（模型 repetition collapse 时常见）也能抢救可用数据
      const parsed = robustParseAiOutput(rawText);

      const description = parsed.description;
      const tags        = parsed.tags;
      const sceneType   = parsed.scene_type;
      const hasPeople   = parsed.has_people ? 1 : 0;
      const hasText     = parsed.has_text   ? 1 : 0;

      if (!description) {
        // description 是必需字段，没抠出来就标记 failed
        await env.DB.prepare(`
          INSERT INTO ai_index_queue (photo_id, status, error, attempts, updated_at)
          VALUES (?, 'failed', ?, 1, datetime('now'))
          ON CONFLICT(photo_id) DO UPDATE SET
            status='failed',
            error=excluded.error,
            attempts=ai_index_queue.attempts + 1,
            updated_at=datetime('now')
        `).bind(photo_id, `no description extracted | raw: ${rawText.slice(0, 300)}`).run();
        return json({ error: 'no description extracted', raw: rawText }, 500);
      }

      // ── 步骤 4：写入 D1（photo_ai_meta + photo_tags） ────────
      // INSERT OR REPLACE 让此接口幂等：重跑会覆盖老数据，方便迭代 prompt
      await env.DB.prepare(`
        INSERT OR REPLACE INTO photo_ai_meta
          (photo_id, description, scene_type, has_people, has_text, model_version, generated_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
      `).bind(photo_id, description, sceneType, hasPeople, hasText, 'llama-3.2-11b-vision-v1').run();

      // 标签先清空再写入（避免老标签残留）
      await env.DB.prepare('DELETE FROM photo_tags WHERE photo_id = ?').bind(photo_id).run();
      if (tags.length > 0) {
        const tagStmts = tags
          .map(t => String(t).trim().slice(0, 30))
          .filter(t => t)
          .map(t => env.DB.prepare(
            'INSERT OR IGNORE INTO photo_tags (photo_id, tag) VALUES (?, ?)'
          ).bind(photo_id, t));
        if (tagStmts.length > 0) await env.DB.batch(tagStmts);
      }

      // ── 步骤 5：用 bge-m3 把 description 转成 1024 维向量 ─────
      let embedding;
      try {
        const embResp = await env.AI.run('@cf/baai/bge-m3', { text: [description] });
        // bge-m3 返回结构：{ data: [[0.12, -0.34, ...]], shape: [1, 1024] }
        embedding = embResp.data?.[0];
        if (!Array.isArray(embedding) || embedding.length !== 1024) {
          throw new Error(`unexpected embedding shape: ${JSON.stringify(embResp.shape)}`);
        }
      } catch (e) {
        return json({
          error: 'embedding failed',
          detail: e.message,
          // D1 已经写入，下次重跑会覆盖
          partial_ok: { description, tags },
        }, 500);
      }

      // ── 步骤 6：把向量塞进 Vectorize ─────────────────────────
      // metadata 只放"用于过滤/反查"的轻字段（10KB 限制，长文本放 D1）
      try {
        await env.VECTORIZE.upsert([{
          id: photo_id,
          values: embedding,
          metadata: {
            scene_type: sceneType || '',
            has_people: hasPeople,
            location_id: location_id || '',
          },
        }]);
      } catch (e) {
        return json({ error: 'vectorize upsert failed', detail: e.message }, 500);
      }

      // ── 步骤 7：标记队列为完成 ───────────────────────────────
      await env.DB.prepare(`
        INSERT INTO ai_index_queue (photo_id, status, error, updated_at)
        VALUES (?, 'done', NULL, datetime('now'))
        ON CONFLICT(photo_id) DO UPDATE SET
          status='done',
          error=NULL,
          updated_at=datetime('now')
      `).bind(photo_id).run();

      return json({
        ok: true,
        photo_id,
        description,
        tags,
        scene_type: sceneType,
        has_people: !!hasPeople,
        has_text: !!hasText,
        embedding_dim: embedding.length,
        // 不返回完整向量（太长），只返回前 5 个数让你看一眼
        embedding_preview: embedding.slice(0, 5),
      });
    }

    // ── POST /ai/seed-queue ───────────────────────────────────
    // 把 locations.json 里所有照片入队（一次性操作，重跑安全）
    // POST { photos: [{ photo_id, location_id }, ...] }
    if (request.method === 'POST' && url.pathname === '/ai/seed-queue') {
      if (!authorized()) return json({ error: 'Unauthorized' }, 401);
      const { photos } = await request.json();
      if (!Array.isArray(photos)) return json({ error: 'photos must be array' }, 400);

      // INSERT OR IGNORE：已存在的不动（保留原有 status，避免覆盖 done/failed）
      // 分块 batch 写入：D1 批量太大可能超时，50 条一批稳妥
      const CHUNK = 50;
      let totalNew = 0;
      for (let i = 0; i < photos.length; i += CHUNK) {
        const chunk = photos.slice(i, i + CHUNK)
          .filter(p => p && p.photo_id);
        if (chunk.length === 0) continue;
        const stmts = chunk.map(p => env.DB.prepare(
          'INSERT OR IGNORE INTO ai_index_queue (photo_id, location_id, status) VALUES (?, ?, ?)'
        ).bind(p.photo_id, p.location_id || null, 'pending'));
        const rs = await env.DB.batch(stmts);
        totalNew += rs.reduce((s, r) => s + (r.meta?.changes || 0), 0);
      }

      return json({
        ok: true,
        submitted: photos.length,
        newly_queued: totalNew,
        queue: await queueStats(env),
      });
    }

    // ── POST /ai/index-photos ─────────────────────────────────
    // 从队列取 N 条 pending 跑 AI 流水线（顺序执行，避免 Workers AI 速率限制）
    // POST { batch?: 3 }   建议 1-5；太大 Worker 容易超时
    if (request.method === 'POST' && url.pathname === '/ai/index-photos') {
      if (!authorized()) return json({ error: 'Unauthorized' }, 401);
      const body = await request.json().catch(() => ({}));
      const limit = Math.max(1, Math.min(parseInt(body.batch) || 3, 10));

      const { results: pending } = await env.DB.prepare(
        `SELECT photo_id, location_id FROM ai_index_queue
         WHERE status='pending' ORDER BY photo_id LIMIT ?`
      ).bind(limit).all();

      const processed = [];
      const failed = [];

      // 顺序执行（不用 Promise.all）：避免对 Workers AI 同时发起多个 vision 请求
      for (const row of pending) {
        try {
          const r = await processPhotoAi(env, row.photo_id, row.location_id || '', null);
          processed.push({
            photo_id: row.photo_id,
            description: r.description.slice(0, 60) + (r.description.length > 60 ? '…' : ''),
            tag_count: r.tags.length,
          });
        } catch (e) {
          failed.push({ photo_id: row.photo_id, error: String(e.message || e).slice(0, 200) });
          // processPhotoAi 内部已经把 queue 状态置为 failed，这里不用重复写
        }
      }

      return json({
        ok: true,
        batch_size: pending.length,
        processed_count: processed.length,
        failed_count: failed.length,
        processed,
        failed,
        queue: await queueStats(env),
      });
    }

    // ── GET /ai/stats ─────────────────────────────────────────
    // 查询索引进度（无需密码，前端进度条用）
    if (request.method === 'GET' && url.pathname === '/ai/stats') {
      return json({ ok: true, queue: await queueStats(env) });
    }

    // ── POST /ai/search ───────────────────────────────────────
    // 访客 AI 语义搜索（无需密码，但加了简单速率限制：每 IP 每分钟 30 次）
    // POST { q: "海边日落", topK?: 30, minScore?: 0.55 }
    if (request.method === 'POST' && url.pathname === '/ai/search') {
      // 简易内存级速率限制（Worker 重启会清空，足够防一般刷请求）
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      if (!checkRateLimit(ip)) {
        return json({ error: 'rate limit exceeded, try again in 1 minute' }, 429);
      }

      const body = await request.json().catch(() => ({}));
      const q = String(body.q || '').trim();
      const topK = Math.min(Math.max(parseInt(body.topK) || 30, 1), 50);
      const minScore = Math.min(Math.max(parseFloat(body.minScore) || 0.55, 0), 1);

      if (q.length < 2) return json({ error: 'query too short (min 2 chars)' }, 400);
      if (q.length > 200) return json({ error: 'query too long (max 200 chars)' }, 400);

      const t0 = Date.now();

      // ── ① query 文本 → 向量 ──
      let queryVector;
      try {
        const r = await env.AI.run('@cf/baai/bge-m3', { text: [q] });
        queryVector = r.data?.[0];
        if (!Array.isArray(queryVector) || queryVector.length !== 1024) {
          throw new Error('unexpected embedding shape');
        }
      } catch (e) {
        return json({ error: 'embedding failed', detail: e.message }, 500);
      }

      // ── ② Vectorize topK 查询 ──
      let matches;
      try {
        const r = await env.VECTORIZE.query(queryVector, {
          topK,
          returnMetadata: 'all',
        });
        matches = r.matches || [];
      } catch (e) {
        return json({ error: 'vectorize query failed', detail: e.message }, 500);
      }

      // ── ③ 过滤低分 + 收集 photo_id ──
      const keep = matches.filter(m => m.score >= minScore);
      if (keep.length === 0) {
        return json({ ok: true, q, results: [], took_ms: Date.now() - t0 });
      }

      // ── ④ JOIN D1 取 description / tags ──
      // 用 IN 子句一次性拿所有命中照片的元信息（避免逐条查询）
      const ids = keep.map(m => m.id);
      const placeholders = ids.map(() => '?').join(',');
      const { results: metas } = await env.DB.prepare(
        `SELECT photo_id, description, scene_type, has_people FROM photo_ai_meta WHERE photo_id IN (${placeholders})`
      ).bind(...ids).all();
      const metaMap = Object.fromEntries(metas.map(m => [m.photo_id, m]));

      // tags 也一次拿全
      const { results: tagRows } = await env.DB.prepare(
        `SELECT photo_id, tag FROM photo_tags WHERE photo_id IN (${placeholders})`
      ).bind(...ids).all();
      const tagsMap = {};
      for (const r of tagRows) {
        (tagsMap[r.photo_id] = tagsMap[r.photo_id] || []).push(r.tag);
      }

      // ── ⑤ 组装结果，按相似度排序（保留 Vectorize 顺序）──
      const results = keep
        .map(m => {
          const meta = metaMap[m.id];
          if (!meta) return null;  // D1 里没有就跳过（理论不会，除非数据不一致）
          return {
            photo_id: m.id,
            score: Math.round(m.score * 1000) / 1000,
            description: meta.description,
            scene_type: meta.scene_type,
            has_people: !!meta.has_people,
            location_id: m.metadata?.location_id || '',
            tags: tagsMap[m.id] || [],
          };
        })
        .filter(Boolean);

      return json({ ok: true, q, results, took_ms: Date.now() - t0 });
    }

    return json({ error: 'Not Found' }, 404);
  },
};

// 脏话过滤（中英文常见词）
const PROFANITY = ['fuck','shit','bitch','ass','damn','bastard','cunt',
  '傻逼','操你','去你妈','妈的','草泥马','废物','滚','白痴','蠢货','臭不要脸','脑残','死去','混蛋'];
function filterProfanity(text) {
  let out = text;
  for (const w of PROFANITY) {
    const re = new RegExp(w, 'gi');
    out = out.replace(re, '***');
  }
  return out;
}

// 国家代码转 emoji 旗帜
function countryFlag(code) {
  if (!code || code.length !== 2) return '';
  return String.fromCodePoint(...[...code.toUpperCase()].map(c => 0x1F1E0 + c.charCodeAt(0) - 65));
}

// ─────────────────────────────────────────────────────────────
// 鲁棒 AI 输出解析器
// 处理 vision 模型常见的失败模式：
//   - JSON 不闭合（max_tokens 耗尽前没写完）
//   - tags 数组陷入 repetition collapse（同一批 tag 循环至 max_tokens）
//   - 包了 markdown 代码块或前后多余文字
//   - 字段缺失或类型不对
// 策略：先试严格 parse，失败则逐字段正则抠取，最大限度抢救可用数据
// ─────────────────────────────────────────────────────────────
function robustParseAiOutput(rawText) {
  const result = {
    description: '',
    tags: [],
    scene_type: null,
    has_people: false,
    has_text: false,
  };

  // 类型守卫：rawText 应该是 string，不是就强转（最坏情况下解析全失败但不会 crash）
  if (typeof rawText !== 'string') {
    rawText = String(rawText ?? '');
  }
  if (!rawText) return result;

  // ── 策略 1：严格 JSON parse ─────────────────────────────
  try {
    const match = rawText.match(/\{[\s\S]*\}/);
    if (match) {
      const obj = JSON.parse(match[0]);
      result.description = String(obj.description || '').trim();
      // 即使 JSON 成功解析，tags 也去重（防模型自我重复）
      result.tags = Array.isArray(obj.tags)
        ? dedupTags(obj.tags)
        : [];
      result.scene_type = obj.scene_type ? String(obj.scene_type) : null;
      result.has_people = !!obj.has_people;
      result.has_text   = !!obj.has_text;
      if (result.description) return result;
    }
  } catch (e) { /* 进入降级流程 */ }

  // ── 策略 2：逐字段正则抠取（即使 JSON 截断也能抢救） ───
  // description: 抠 "description":"...内容..." 之间的字符串
  const descMatch = rawText.match(/"description"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (descMatch) {
    result.description = descMatch[1].replace(/\\"/g, '"').replace(/\\n/g, '\n').trim();
  }

  // tags: 找到 "tags":[ 之后所有的字符串字面量，去重
  const tagsBlockMatch = rawText.match(/"tags"\s*:\s*\[([\s\S]*?)(?:\]|$)/);
  if (tagsBlockMatch) {
    const rawTags = (tagsBlockMatch[1].match(/"([^"]+)"/g) || [])
      .map(s => s.slice(1, -1));
    result.tags = dedupTags(rawTags);
  }

  // scene_type: 匹配九个固定枚举值
  const sceneMatch = rawText.match(/"scene_type"\s*:\s*"(风景|人像|美食|建筑|夜景|动物|室内|交通|其他)"/);
  if (sceneMatch) result.scene_type = sceneMatch[1];

  // 布尔字段
  if (/"has_people"\s*:\s*true/.test(rawText))  result.has_people = true;
  if (/"has_text"\s*:\s*true/.test(rawText))    result.has_text   = true;

  return result;
}

// tags 去重 + 截断到 12 个 + 单 tag 长度限制
function dedupTags(arr) {
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const t = String(raw).trim().slice(0, 30);
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= 12) break;
  }
  return out;
}

// 简易速率限制：每 IP 每分钟最多 N 次请求
// 用 Map 存"IP → 时间戳数组"，每次请求剔除 60 秒前的记录
// 注意：Worker 重启会清空 Map，但这对防业余刷流量足够
const _rateLimitMap = new Map();
function checkRateLimit(ip, perMinute = 30) {
  const now = Date.now();
  const cutoff = now - 60 * 1000;
  const arr = (_rateLimitMap.get(ip) || []).filter(t => t > cutoff);
  if (arr.length >= perMinute) return false;
  arr.push(now);
  _rateLimitMap.set(ip, arr);
  // 防 Map 无限膨胀（理论上 Worker 内存有限，几千个 IP 不是问题，但保险起见清一下旧的）
  if (_rateLimitMap.size > 5000) {
    for (const [k, v] of _rateLimitMap) {
      const filtered = v.filter(t => t > cutoff);
      if (filtered.length === 0) _rateLimitMap.delete(k);
      else _rateLimitMap.set(k, filtered);
    }
  }
  return true;
}

// Workers AI 响应文本提取（防御非字符串）
// 不同模型/不同时刻的 AI.run 返回 shape 不一致：
//   - 大多数：{ description: "..." } / { response: "..." }
//   - 偶尔：description 字段是数组、对象、null 等异常形态
//   - 极端：整个 r 是一个奇怪的对象
// 这个函数遍历所有可能的字段名，找到第一个 string 返回；都没找到就 stringify
function extractTextFromAiResponse(r) {
  if (typeof r === 'string') return r;
  if (!r || typeof r !== 'object') return '';
  const candidates = [r.description, r.response, r.text, r.output, r.result, r.content];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c;
  }
  // 兜底：把整个对象 stringify，让正则去抠 description 字段
  // 即使 r 是 { description: { text: "..." } } 这种嵌套，stringify 后也能被正则命中
  try { return JSON.stringify(r); } catch { return ''; }
}

// 队列统计：done / pending / failed / total（给 /ai/stats 和返回里嵌入用）
async function queueStats(env) {
  const { results } = await env.DB.prepare(
    `SELECT status, COUNT(*) as count FROM ai_index_queue GROUP BY status`
  ).all();
  const stats = { pending: 0, done: 0, failed: 0, total: 0 };
  for (const r of results) {
    stats[r.status] = r.count;
    stats.total += r.count;
  }
  return stats;
}

// ─────────────────────────────────────────────────────────────
// AI 流水线（共享函数）：单张照片走完整流程
//   fetch R2 → Vision 打标签 → 解析 → 写 D1 → embedding → 写 Vectorize → 标记完成
// 失败时会更新 ai_index_queue 状态为 failed 并记录 error
// 抛出的 Error 上携带 .details（任何调用方都能拿到）
// ─────────────────────────────────────────────────────────────
const VISION_PROMPT = `你是中文图像描述专家，正在为一个旅行相册的「AI 语义搜索」功能打标签。描述质量直接决定搜索效果——访客可能用"温暖的回忆""怀旧的傍晚"这类模糊语义来搜，描述越丰富立体，能召回的相关照片越多。

严格按下面 JSON 格式输出，只输出 JSON 本体，前后不要任何文字、不要包 markdown 代码块：

{
  "description": "...",
  "scene_type": "...",
  "has_people": false,
  "has_text": false,
  "tags": [...]
}

【description】中文 3-5 句、60-150 字，自然流畅，必须涵盖：场景 / 主体 / 动作或状态 / 时间感（清晨/白天/黄昏/夜晚/深夜）/ 天气与光线 / 主色调 / 氛围情绪

【tags】8-12 个中文标签，覆盖 6 类：场景类 / 主体类 / 时间类 / 色彩类 / 氛围类 / 季节类（适用时）

【scene_type】九选一：风景 / 人像 / 美食 / 建筑 / 夜景 / 动物 / 室内 / 交通 / 其他

【has_people / has_text】布尔值

参考示例（你的输出风格应类似）：
{"description":"傍晚的海边沙滩，一对情侣背对镜头牵手望向远方，太阳即将落入海平面。天空呈现橙红到淡紫色的渐变，海面波光粼粼，沙滩上留有零散脚印。整体色调温暖明亮，氛围浪漫宁静。","scene_type":"风景","has_people":true,"has_text":false,"tags":["夕阳","海边","情侣","牵手","黄昏","橙红色","浪漫","温暖","海浪","沙滩"]}

⚠️ 严禁：
1. 不要识别地标/人名/品牌
2. 不要主观评价（"很美""漂亮"）
3. tags 数组只能 8-12 个不重复元素，写完立即用 ] 闭合，禁止循环重复
4. 不确定就省略，不要编造
5. 严禁输出 JSON 以外的文字`;

async function processPhotoAi(env, photo_id, location_id, thumb_url) {
  const imageUrl = thumb_url || `https://r2.your-domain.com/thumbs/2048/${photo_id}.jpg`;

  // 错误辅助：把错误存到队列 + 抛出
  const failQueue = async (err) => {
    await env.DB.prepare(`
      INSERT INTO ai_index_queue (photo_id, location_id, status, error, attempts, updated_at)
      VALUES (?, ?, 'failed', ?, 1, datetime('now'))
      ON CONFLICT(photo_id) DO UPDATE SET
        status='failed',
        error=excluded.error,
        attempts=ai_index_queue.attempts + 1,
        updated_at=datetime('now')
    `).bind(photo_id, location_id || null, String(err).slice(0, 500)).run();
  };

  // ── ① 拉图片字节 ──
  let imageBytes;
  try {
    const resp = await fetch(imageUrl);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    imageBytes = [...new Uint8Array(await resp.arrayBuffer())];
  } catch (e) {
    await failQueue(`fetch image: ${e.message}`);
    throw new Error(`fetch image failed: ${e.message}`);
  }

  // ── ② Vision 推理 ──
  let rawText = '';
  try {
    const r = await env.AI.run('@cf/meta/llama-3.2-11b-vision-instruct', {
      image: imageBytes,
      prompt: VISION_PROMPT,
      max_tokens: 512,
    });
    rawText = extractTextFromAiResponse(r);
  } catch (e) {
    await failQueue(`vision: ${e.message}`);
    throw new Error(`vision inference: ${e.message}`);
  }

  // ── ③ 鲁棒解析 ──
  const parsed = robustParseAiOutput(rawText);
  if (!parsed.description) {
    await failQueue(`parse: no description | raw: ${rawText.slice(0, 200)}`);
    throw new Error('no description extracted');
  }

  // ── ④ 写 D1 ──
  await env.DB.prepare(`
    INSERT OR REPLACE INTO photo_ai_meta
      (photo_id, description, scene_type, has_people, has_text, model_version, generated_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
  `).bind(
    photo_id,
    parsed.description,
    parsed.scene_type,
    parsed.has_people ? 1 : 0,
    parsed.has_text ? 1 : 0,
    'llama-3.2-11b-vision-v1'
  ).run();

  await env.DB.prepare('DELETE FROM photo_tags WHERE photo_id = ?').bind(photo_id).run();
  if (parsed.tags.length > 0) {
    const tagStmts = parsed.tags.map(t =>
      env.DB.prepare('INSERT OR IGNORE INTO photo_tags (photo_id, tag) VALUES (?, ?)').bind(photo_id, t)
    );
    await env.DB.batch(tagStmts);
  }

  // ── ⑤ embedding ──
  let embedding;
  try {
    const r = await env.AI.run('@cf/baai/bge-m3', { text: [parsed.description] });
    embedding = r.data?.[0];
    if (!Array.isArray(embedding) || embedding.length !== 1024) {
      throw new Error(`unexpected embedding shape: ${JSON.stringify(r.shape)}`);
    }
  } catch (e) {
    await failQueue(`embedding: ${e.message}`);
    throw new Error(`embedding: ${e.message}`);
  }

  // ── ⑥ Vectorize ──
  try {
    await env.VECTORIZE.upsert([{
      id: photo_id,
      values: embedding,
      metadata: {
        scene_type: parsed.scene_type || '',
        has_people: parsed.has_people ? 1 : 0,
        location_id: location_id || '',
      },
    }]);
  } catch (e) {
    await failQueue(`vectorize: ${e.message}`);
    throw new Error(`vectorize: ${e.message}`);
  }

  // ── ⑦ 标记 done ──
  await env.DB.prepare(`
    INSERT INTO ai_index_queue (photo_id, location_id, status, error, updated_at)
    VALUES (?, ?, 'done', NULL, datetime('now'))
    ON CONFLICT(photo_id) DO UPDATE SET
      status='done',
      error=NULL,
      updated_at=datetime('now')
  `).bind(photo_id, location_id || null).run();

  return {
    photo_id,
    description: parsed.description,
    tags: parsed.tags,
    scene_type: parsed.scene_type,
    has_people: parsed.has_people,
    has_text: parsed.has_text,
    embedding_dim: embedding.length,
    embedding_preview: embedding.slice(0, 5),
  };
}
