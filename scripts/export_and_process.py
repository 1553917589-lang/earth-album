#!/usr/bin/env python3
"""
export_and_process.py · 阶段 4 全量导出 + 预处理
从 macOS 照片 App 导出所有带 GPS 的照片，生成缩略图和 locations.json。

用法：
  # 先测试 50 张：
  python3.11 export_and_process.py --limit 50

  # 确认正常后全量跑：
  python3.11 export_and_process.py

  # 生产模式，缩略图 URL 用 R2 地址：
  python3.11 export_and_process.py --r2-base-url https://pub-xxxx.r2.dev

依赖：
  pip3.11 install osxphotos Pillow
"""

import argparse
import json
import math
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Optional

# 国家名缩写映射（避免显示过长的正式名称）
COUNTRY_SHORT: dict[str, str] = {
    "中华人民共和国": "中国",
    "中国香港特别行政区": "香港",
    "中国澳门特别行政区": "澳门",
    "United States of America": "USA",
    "United Kingdom of Great Britain and Northern Ireland": "UK",
}


def reverse_geocode(lat: float, lng: float) -> tuple[str, str]:
    """
    调 BigDataCloud 免费 API 做反向地理编码（中文）。
    返回 (城市名, 国家名)，失败返回 ('', '')。
    不需要 API key，每月免费额度远超我们的使用量。
    """
    url = (
        f"https://api.bigdatacloud.net/data/reverse-geocode-client"
        f"?latitude={lat:.4f}&longitude={lng:.4f}&localityLanguage=zh"
    )
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "EarthAlbum/1.0"})
        with urllib.request.urlopen(req, timeout=8) as r:
            data = json.loads(r.read().decode())
        # 优先取城市级别，依次回退到区县、省、国家
        name = (
            data.get("city")
            or data.get("locality")
            or data.get("principalSubdivision")
            or data.get("countryName")
            or ""
        )
        country_raw = data.get("countryName") or ""
        country = COUNTRY_SHORT.get(country_raw, country_raw)
        return name, country
    except Exception as e:
        print(f"    ⚠️ 地理编码失败 ({lat:.3f},{lng:.3f}): {e}")
        return "", ""

try:
    import osxphotos
except ImportError:
    print("❌ osxphotos 未安装，请运行：pip3.11 install osxphotos")
    sys.exit(1)

try:
    from PIL import Image, ExifTags
except ImportError:
    print("❌ Pillow 未安装，请运行：pip3.11 install Pillow")
    sys.exit(1)

# ===== 路径配置 =====
PROJECT_DIR = Path(__file__).parent
THUMBS_DIR = PROJECT_DIR / "thumbs"
OUTPUT_JSON = PROJECT_DIR / "locations.json"
TMP_DIR = Path(tempfile.gettempdir()) / "earth_album_export"

THUMB_SIZES = [256, 2048]
CLUSTER_DISTANCE_KM = 5.0

# 这些格式不是照片，跳过
SKIP_EXTENSIONS = {".mov", ".mp4", ".m4v", ".aae", ".moc"}


# ─────────────────────────────────────────
# HEIC 转换（macOS 内置 sips，不需要额外安装）
# ─────────────────────────────────────────

def heic_to_jpeg(src: Path, dst: Path) -> bool:
    """
    用 macOS 自带的 sips 把 HEIC/HEIF 转成 JPEG。
    Pillow 本身不支持 HEIC，sips 是最简单无依赖的解法。
    返回 True 表示转换成功。
    """
    dst.parent.mkdir(parents=True, exist_ok=True)
    result = subprocess.run(
        ["sips", "-s", "format", "jpeg", "-s", "formatOptions", "85",
         str(src), "--out", str(dst)],
        capture_output=True,
    )
    return result.returncode == 0 and dst.exists()


# ─────────────────────────────────────────
# 缩略图
# ─────────────────────────────────────────

def _apply_exif_orientation(img: "Image.Image") -> "Image.Image":
    """按 EXIF Orientation 旋转到正向，iPhone 照片必须做这步否则会横着。"""
    try:
        orientation = img.getexif().get(ExifTags.Base.Orientation, 1)
        rotations = {3: 180, 6: 270, 8: 90}
        if orientation in rotations:
            img = img.rotate(rotations[orientation], expand=True)
    except Exception:
        pass
    return img


def generate_thumbnail(src: Path, dst: Path, max_size: int) -> None:
    """生成最长边为 max_size 的 JPG 缩略图，保持宽高比。"""
    dst.parent.mkdir(parents=True, exist_ok=True)
    img = Image.open(src)
    img = _apply_exif_orientation(img)
    img.thumbnail((max_size, max_size), Image.Resampling.LANCZOS)
    if img.mode != "RGB":
        img = img.convert("RGB")
    img.save(dst, "JPEG", quality=95)


# ─────────────────────────────────────────
# 地点聚合
# ─────────────────────────────────────────

def haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    """两点间球面距离（公里）。Haversine 公式。"""
    R = 6371.0
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    d_phi = math.radians(lat2 - lat1)
    d_lam = math.radians(lng2 - lng1)
    a = math.sin(d_phi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(d_lam / 2) ** 2
    return 2 * R * math.asin(math.sqrt(a))


def cluster_photos(photos: list[dict]) -> list[dict]:
    """贪心聚合：距离 < 阈值的照片合并为同一地点，否则新建地点。"""
    locations: list[dict] = []
    for photo in photos:
        best = None
        best_dist = float("inf")
        for loc in locations:
            d = haversine_km(photo["lat"], photo["lng"], loc["lat"], loc["lng"])
            if d < best_dist:
                best_dist = d
                best = loc

        if best and best_dist < CLUSTER_DISTANCE_KM:
            best["photos"].append(photo)
            n = len(best["photos"])
            best["lat"] = sum(p["lat"] for p in best["photos"]) / n
            best["lng"] = sum(p["lng"] for p in best["photos"]) / n
        else:
            locations.append({
                "id": f"loc-{len(locations) + 1:04d}",
                "lat": photo["lat"],
                "lng": photo["lng"],
                "photos": [photo],
            })
    return locations


# ─────────────────────────────────────────
# 单张照片处理
# ─────────────────────────────────────────

def thumb_url(stem: str, size: int, r2_base: Optional[str]) -> str:
    key = f"thumbs/{size}/{stem}.jpg"
    if r2_base:
        return f"{r2_base.rstrip('/')}/{key}"
    return key


def pick_source(photo: "osxphotos.PhotoInfo") -> Optional[Path]:
    """
    按优先级找一个可以直接用 Pillow 打开的源文件：
      1. 原图在本地磁盘（最高质量，但 HEIC 需要 sips 转换）
      2. Photos.app 缓存的预览 JPEG（derivatives），几乎 100% 在本地，
         分辨率足够生成我们需要的 256 / 1024px 缩略图，且是 JPEG 免转换。
    不触发 iCloud 下载，速度快。
    """
    # 优先原图（如果已在本地）
    if photo.path:
        p = Path(photo.path)
        if p.exists():
            return p

    # 退而求其次：本地预览图（derivatives），取文件最大的那张（分辨率最高）
    derivs = getattr(photo, "path_derivatives", None) or []
    existing = [Path(d) for d in derivs if Path(d).exists()]
    if existing:
        # 文件越大说明分辨率越高
        return max(existing, key=lambda p: p.stat().st_size)

    return None


def process_photo(
    photo: "osxphotos.PhotoInfo",
    r2_base: Optional[str],
    skip_existing: bool,
) -> Optional[dict]:
    """
    处理一张照片：找源文件 → HEIC 转换（如需）→ 生成缩略图 → 返回元数据。
    返回 None 表示跳过。
    """
    if photo.location is None:
        return None
    lat, lng = photo.location
    if lat is None or lng is None or (lat == 0.0 and lng == 0.0):
        return None

    suffix = Path(photo.original_filename).suffix.lower()
    if suffix in SKIP_EXTENSIONS:
        return None

    stem = photo.uuid
    taken_at = photo.date.isoformat() if photo.date else None

    # ── 断点续传 ────────────────────────────────────────────────
    if skip_existing:
        t256 = THUMBS_DIR / "256" / f"{stem}.jpg"
        t1024 = THUMBS_DIR / "1024" / f"{stem}.jpg"
        if t256.exists() and t1024.exists():
            return {
                "id": stem, "filename": photo.original_filename,
                "takenAt": taken_at, "lat": lat, "lng": lng,
                "thumb256": thumb_url(stem, 256, r2_base),
                "thumb2048": thumb_url(stem, 2048, r2_base),
            }

    # ── 找源文件（本地原图 or 本地预览图）──────────────────────
    src = pick_source(photo)
    if src is None:
        return None  # 既无本地原图，也无本地预览，跳过

    # ── 原图是 HEIC → 用 sips 转成临时 JPEG ────────────────────
    # derivatives 已经是 JPEG，不需要转换
    tmp_jpeg: Optional[Path] = None
    readable = src

    if src.suffix.lower() in (".heic", ".heif"):
        tmp_jpeg = TMP_DIR / f"{stem}_conv.jpg"
        TMP_DIR.mkdir(parents=True, exist_ok=True)
        if not heic_to_jpeg(src, tmp_jpeg):
            print(f"  ⚠️ HEIC 转换失败 {photo.original_filename}")
            return None
        readable = tmp_jpeg

    # ── 生成两档缩略图 ──────────────────────────────────────────
    try:
        for size in THUMB_SIZES:
            dst = THUMBS_DIR / str(size) / f"{stem}.jpg"
            generate_thumbnail(readable, dst, size)
    except Exception as e:
        print(f"  ⚠️ 缩略图失败 {photo.original_filename}: {e}")
        return None
    finally:
        if tmp_jpeg and tmp_jpeg.exists():
            tmp_jpeg.unlink(missing_ok=True)

    return {
        "id": stem,
        "filename": photo.original_filename,
        "takenAt": taken_at,
        "lat": lat,
        "lng": lng,
        "thumb256": thumb_url(stem, 256, r2_base),
        "thumb2048": thumb_url(stem, 2048, r2_base),
    }


# ─────────────────────────────────────────
# 主流程
# ─────────────────────────────────────────

def main() -> None:
    parser = argparse.ArgumentParser(description="地球相册 · 全量导出脚本")
    parser.add_argument(
        "--r2-base-url",
        default=None,
        help="R2 公开域名，如 https://pub-abc123.r2.dev。"
             "不填则生成本地相对路径（本地测试用）。",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="只处理前 N 张（调试用）。",
    )
    parser.add_argument(
        "--no-skip-existing",
        action="store_true",
        help="强制重新生成已有缩略图（默认跳过）。",
    )
    args = parser.parse_args()
    skip_existing = not args.no_skip_existing

    # ── 连接照片库 ──────────────────────────────────────────────
    print("📚 连接 macOS 照片库（可能需要几秒）…")
    try:
        photosdb = osxphotos.PhotosDB()
    except Exception as e:
        print(f"❌ 无法打开照片库：{e}")
        sys.exit(1)

    all_photos = photosdb.photos()

    # ── 照片来源 ────────────────────────────────────────────────
    # 新照片：从「网站可见相册」取
    # 旧照片：缩略图已存在的全部保留（不需要重新处理）
    VISIBLE_ALBUM = "网站可见相册"

    in_visible_album = {
        p.uuid for p in all_photos
        if any(a.title == VISIBLE_ALBUM for a in (p.album_info or []))
    }
    print(f"📂 「{VISIBLE_ALBUM}」中有 {len(in_visible_album)} 张照片")

    candidates = [
        p for p in all_photos
        if p.location is not None
        and Path(p.original_filename).suffix.lower() not in SKIP_EXTENSIONS
        and (
            p.uuid in in_visible_album                              # 新来源：网站可见相册
            or (THUMBS_DIR / "256" / f"{p.uuid}.jpg").exists()     # 旧照片：缩略图已存在就保留
        )
    ]
    print(f"📷 照片库共 {len(all_photos)} 张，纳入处理 {len(candidates)} 张"
          f"（新增 {len(in_visible_album)} 张 + 已有缩略图的旧照片）")

    if args.limit:
        candidates = candidates[:args.limit]
        print(f"   （限制处理前 {args.limit} 张）")

    if not candidates:
        print("⚠️  没有找到带 GPS 的照片，退出。")
        sys.exit(0)

    if not skip_existing and THUMBS_DIR.exists():
        print("🗑️  清空旧缩略图…")
        shutil.rmtree(THUMBS_DIR)

    # ── 逐张处理 ────────────────────────────────────────────────
    photos_data: list[dict] = []
    skipped = 0
    total = len(candidates)

    for i, photo in enumerate(candidates, 1):
        if i == 1 or i % 100 == 0 or i == total:
            print(f"[{i:5d}/{total}] {photo.original_filename}")

        result = process_photo(photo, args.r2_base_url, skip_existing)
        if result:
            photos_data.append(result)
        else:
            skipped += 1

    print(f"\n✅ 成功 {len(photos_data)} 张，跳过 {skipped} 张")

    # ── 聚合 + 写 JSON ──────────────────────────────────────────
    photos_data.sort(key=lambda p: p["takenAt"] or "")
    locations = cluster_photos(photos_data)
    print(f"📍 聚合成 {len(locations)} 个地点")

    # ── 反向地理编码（写入 cityName / country，前端直接用，无需运行时 API）──
    print(f"\n🌍 反向地理编码（{len(locations)} 个地点，约 {len(locations)//3} 秒）…")
    for i, loc in enumerate(locations, 1):
        city, country = reverse_geocode(loc["lat"], loc["lng"])
        loc["cityName"] = city
        loc["country"]  = country
        print(f"  [{i:3d}/{len(locations)}] {city or '?'}, {country or '?'}")
        time.sleep(0.3)  # 限速，避免触发 API 频率限制

    top = sorted(locations, key=lambda l: len(l["photos"]), reverse=True)[:10]
    for loc in top:
        name = loc.get("cityName") or f"({loc['lat']:.3f}, {loc['lng']:.3f})"
        print(f"   {loc['id']}: {name} — {len(loc['photos'])} 张")
    if len(locations) > 10:
        print(f"   … 还有 {len(locations) - 10} 个地点")

    OUTPUT_JSON.write_text(
        json.dumps(locations, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    size_kb = OUTPUT_JSON.stat().st_size // 1024
    print(f"\n💾 已写出 {OUTPUT_JSON}  ({size_kb} KB)")

    if args.r2_base_url:
        print(f"\n📦 下一步：python3.11 upload_to_r2.py")
    else:
        print(f"\n🌍 本地测试：python3 -m http.server 8000  → http://localhost:8000")


if __name__ == "__main__":
    main()
