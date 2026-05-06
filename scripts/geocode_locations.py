#!/usr/bin/env python3
"""
geocode_locations.py · 给 locations.json 里所有地点补充中文城市名
一次性运行，把城市名永久写进 JSON，前端直接读取不需要调 API。

用法：
  python3 geocode_locations.py
  python3 geocode_locations.py --input locations_old.json  # 指定输入文件
"""

import argparse
import json
import time
import urllib.request
from pathlib import Path

PROJECT_DIR = Path(__file__).parent

COUNTRY_SHORT = {
    "中华人民共和国": "中国",
    "中国香港特别行政区": "香港",
    "中国澳门特别行政区": "澳门",
    "United States of America": "USA",
    "United Kingdom of Great Britain and Northern Ireland": "UK",
}

def reverse_geocode(lat: float, lng: float) -> tuple[str, str]:
    url = (
        f"https://api.bigdatacloud.net/data/reverse-geocode-client"
        f"?latitude={lat:.4f}&longitude={lng:.4f}&localityLanguage=zh"
    )
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "EarthAlbum/1.0"})
        with urllib.request.urlopen(req, timeout=8) as r:
            data = json.loads(r.read().decode())
        name = (
            data.get("city") or data.get("locality")
            or data.get("principalSubdivision") or data.get("countryName") or ""
        )
        country_raw = data.get("countryName") or ""
        country = COUNTRY_SHORT.get(country_raw, country_raw)
        return name, country
    except Exception as e:
        print(f"    ⚠️ 失败: {e}")
        return "", ""

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input",  default="locations.json")
    parser.add_argument("--output", default=None, help="默认覆盖输入文件")
    args = parser.parse_args()

    input_path  = PROJECT_DIR / args.input
    output_path = PROJECT_DIR / (args.output or args.input)

    locations = json.loads(input_path.read_text(encoding="utf-8"))

    # 只处理还没有城市名的地点（支持断点续跑）
    need_geocode = [l for l in locations if not l.get("cityName")]
    already_done = len(locations) - len(need_geocode)

    print(f"📍 共 {len(locations)} 个地点，{already_done} 个已有城市名，{len(need_geocode)} 个需要处理")

    if not need_geocode:
        print("✅ 全部已有城市名，无需处理")
        return

    for i, loc in enumerate(need_geocode, 1):
        city, country = reverse_geocode(loc["lat"], loc["lng"])
        loc["cityName"] = city
        loc["country"]  = country
        print(f"  [{i:3d}/{len(need_geocode)}] ({loc['lat']:.3f}, {loc['lng']:.3f}) → {city or '?'}, {country or '?'}")
        time.sleep(0.3)  # 限速

    output_path.write_text(
        json.dumps(locations, ensure_ascii=False, indent=2),
        encoding="utf-8"
    )
    print(f"\n✅ 城市名已写入 {output_path}")
    print(f"   共 {len(locations)} 个地点全部有中文名")

if __name__ == "__main__":
    main()
