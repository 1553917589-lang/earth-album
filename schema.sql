-- 心得表
CREATE TABLE IF NOT EXISTS notes (
  location_id TEXT PRIMARY KEY,
  content     TEXT NOT NULL DEFAULT '',
  updated_at  DATETIME DEFAULT (datetime('now'))
);

-- 隐藏照片表
CREATE TABLE IF NOT EXISTS hidden_photos (
  photo_id  TEXT PRIMARY KEY,
  hidden_at DATETIME DEFAULT (datetime('now'))
);

-- 访客留言表
CREATE TABLE IF NOT EXISTS messages (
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

-- 博主说表
CREATE TABLE IF NOT EXISTS owner_posts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  content      TEXT NOT NULL,
  is_published INTEGER DEFAULT 1,
  created_at   DATETIME DEFAULT (datetime('now'))
);

-- 弹幕表
CREATE TABLE IF NOT EXISTS danmaku (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  content    TEXT NOT NULL,
  alias      TEXT,
  created_at DATETIME DEFAULT (datetime('now'))
);

-- ============================================================
-- AI 搜索功能（Layer 1: 标签库 / Layer 2: 向量搜索）
-- ============================================================

-- AI 主表：每张照片一行（1:1）
-- description 是视觉模型生成的中文描述，也是 embedding 的源文本
CREATE TABLE IF NOT EXISTS photo_ai_meta (
  photo_id      TEXT PRIMARY KEY,            -- 对应 locations.json 里 photo.id
  description   TEXT NOT NULL,               -- AI 生成的中文描述
  scene_type    TEXT,                        -- 风景/人像/美食/建筑/夜景/动物/室内/交通/其他
  has_people    INTEGER DEFAULT 0,           -- SQLite 用 0/1 表示布尔
  has_text      INTEGER DEFAULT 0,
  model_version TEXT,                        -- 记录用哪个模型生成，方便回溯
  generated_at  DATETIME DEFAULT (datetime('now'))
);

-- 标签关联表：每张照片可能有多个 tag（1:N）
-- 拆开存方便以后做「点击 #夕阳 看全部夕阳照」之类的反查
CREATE TABLE IF NOT EXISTS photo_tags (
  photo_id  TEXT NOT NULL,
  tag       TEXT NOT NULL,
  PRIMARY KEY (photo_id, tag)
);
CREATE INDEX IF NOT EXISTS idx_photo_tags_tag ON photo_tags(tag);

-- 索引任务队列：哪些照片还没建索引
-- 600 张大概率一天 Neurons 不够，用队列才能断点续跑
CREATE TABLE IF NOT EXISTS ai_index_queue (
  photo_id    TEXT PRIMARY KEY,
  location_id TEXT,                           -- 入队时记录所属地点，索引时回写到 Vectorize metadata
  status      TEXT DEFAULT 'pending',         -- pending / done / failed
  error       TEXT,                           -- 失败原因
  attempts    INTEGER DEFAULT 0,
  updated_at  DATETIME DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ai_index_queue_status ON ai_index_queue(status);
