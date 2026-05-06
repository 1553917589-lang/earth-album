#!/usr/bin/env python3
"""
scan_sensitive.py · 用 Claude AI 扫描缩略图，找出敏感照片（身份证、银行卡等）

原理：把本地 thumbs/256/ 里的缩略图发给 Claude，让它判断是否含敏感内容。
     确认后从 R2 删除文件，并从 locations.json 移除对应照片记录。

用法：
  pip3.11 install anthropic boto3
  export ANTHROPIC_API_KEY=你的ClaudeAPIKey
  export R2_ACCOUNT_ID=...
  export R2_ACCESS_KEY_ID=...
  export R2_SECRET_ACCESS_KEY=...
  export R2_BUCKET=earth-album

  # 先只扫描，不删除（看看会找到哪些）
  python3.11 scan_sensitive.py --dry-run

  # 确认无误后真正删除
  python3.11 scan_sensitive.py
"""

import argparse
import base64
import json
import os
import sys
from pathlib import Path

try:
    import anthropic
except ImportError:
    print("❌ 请先安装：pip3.11 install anthropic")
    sys.exit(1)

try:
    import boto3
except ImportError:
    print("❌ 请先安装：pip3.11 install boto3")
    sys.exit(1)

PROJECT_DIR = Path(__file__).parent
THUMBS_256  = PROJECT_DIR / "thumbs" / "256"
LOCATIONS   = PROJECT_DIR / "locations.json"

# 每批处理多少张（避免 API 超时）
BATCH_SIZE = 1


def is_sensitive(client: anthropic.Anthropic, thumb_path: Path) -> tuple[bool, str]:
    """
    让 Claude 判断这张图是否含敏感证件/卡片。
    返回 (是否敏感, 原因描述)。
    """
    with open(thumb_path, "rb") as f:
        img_b64 = base64.standard_b64encode(f.read()).decode()

    msg = client.messages.create(
        model="claude-haiku-4-5-20251001",   # 用最便宜的 Haiku，够用
        max_tokens=80,
        messages=[{
            "role": "user",
            "content": [
                {
                    "type": "image",
                    "source": {"type": "base64", "media_type": "image/jpeg", "data": img_b64},
                },
                {
                    "type": "text",
                    "text": (
                        "Does this image contain any sensitive personal documents or financial items, "
                        "such as: ID cards, passports, driver's licenses, credit/debit cards, "
                        "bank cards, social security cards, or similar sensitive documents?\n"
                        "Reply with exactly: YES: <brief reason>  or  NO"
                    ),
                },
            ],
        }],
    )

    reply = msg.content[0].text.strip()
    if reply.upper().startswith("YES"):
        reason = reply[4:].strip() if len(reply) > 3 else "sensitive document detected"
        return True, reason
    return False, ""


def delete_from_r2(s3, bucket: str, uuid: str) -> None:
    """删除 R2 上这张照片的两档缩略图。"""
    for size in [256, 1024]:
        key = f"thumbs/{size}/{uuid}.jpg"
        try:
            s3.delete_object(Bucket=bucket, Key=key)
        except Exception as e:
            print(f"  ⚠️ R2 删除失败 {key}: {e}")


def remove_from_locations(uuid: str) -> int:
    """从 locations.json 移除含该 uuid 的照片，返回被移除的数量。"""
    data = json.loads(LOCATIONS.read_text(encoding="utf-8"))
    removed = 0
    new_data = []
    for loc in data:
        orig_count = len(loc["photos"])
        loc["photos"] = [p for p in loc["photos"] if p["id"] != uuid]
        removed += orig_count - len(loc["photos"])
        if loc["photos"]:          # 地点还有照片就保留
            new_data.append(loc)
    LOCATIONS.write_text(json.dumps(new_data, ensure_ascii=False, indent=2), encoding="utf-8")
    return removed


def main() -> None:
    parser = argparse.ArgumentParser(description="敏感照片扫描 + 删除")
    parser.add_argument("--dry-run", action="store_true",
                        help="只扫描报告，不实际删除")
    args = parser.parse_args()

    # ── 读取凭证 ──────────────────────────────────────────────
    api_key    = os.environ.get("ANTHROPIC_API_KEY")
    account_id = os.environ.get("R2_ACCOUNT_ID")
    access_key = os.environ.get("R2_ACCESS_KEY_ID")
    secret_key = os.environ.get("R2_SECRET_ACCESS_KEY")
    bucket     = os.environ.get("R2_BUCKET")

    if not api_key:
        print("❌ 未设置 ANTHROPIC_API_KEY")
        sys.exit(1)
    if not args.dry_run and not all([account_id, access_key, secret_key, bucket]):
        print("❌ 非 dry-run 模式需要设置 R2_* 环境变量")
        sys.exit(1)

    client = anthropic.Anthropic(api_key=api_key)

    s3 = None
    if not args.dry_run:
        s3 = boto3.client(
            "s3",
            endpoint_url=f"https://{account_id}.r2.cloudflarestorage.com",
            aws_access_key_id=access_key,
            aws_secret_access_key=secret_key,
            region_name="auto",
        )

    # ── 扫描缩略图 ────────────────────────────────────────────
    if not THUMBS_256.exists():
        print("❌ 找不到 thumbs/256/，请先跑 export_and_process.py")
        sys.exit(1)

    thumbs = sorted(THUMBS_256.glob("*.jpg"))
    total  = len(thumbs)
    print(f"🔍 开始扫描 {total} 张缩略图（{'预览模式，不删除' if args.dry_run else '发现即删除'}）\n")

    flagged: list[tuple[Path, str]] = []   # (路径, 原因)

    for i, thumb in enumerate(thumbs, 1):
        if i % 100 == 0 or i == 1:
            print(f"[{i:5d}/{total}] 扫描中…")

        try:
            sensitive, reason = is_sensitive(client, thumb)
        except Exception as e:
            print(f"  ⚠️ API 错误 {thumb.name}: {e}")
            continue

        if sensitive:
            print(f"  🚨 发现敏感照片：{thumb.name}  ({reason})")
            flagged.append((thumb, reason))

    print(f"\n{'─'*50}")
    print(f"扫描完成：{total} 张中发现 {len(flagged)} 张敏感照片")

    if not flagged:
        print("✅ 没有发现敏感照片，放心！")
        return

    # ── 列出所有待删除的照片 ──────────────────────────────────
    print("\n以下照片将被删除：")
    for thumb, reason in flagged:
        print(f"  • {thumb.stem}  ← {reason}")

    if args.dry_run:
        print("\n（预览模式，未实际删除。确认无误后去掉 --dry-run 重新运行）")
        return

    # ── 确认后删除 ────────────────────────────────────────────
    confirm = input("\n确认删除以上照片？输入 YES 继续：").strip()
    if confirm != "YES":
        print("已取消。")
        return

    deleted = 0
    for thumb, _ in flagged:
        uuid = thumb.stem
        # 删 R2
        delete_from_r2(s3, bucket, uuid)
        # 删本地缩略图
        thumb.unlink(missing_ok=True)
        local_1024 = PROJECT_DIR / "thumbs" / "1024" / f"{uuid}.jpg"
        local_1024.unlink(missing_ok=True)
        # 从 locations.json 移除
        n = remove_from_locations(uuid)
        deleted += 1
        print(f"  ✓ 已删除 {uuid}（从 {n} 个地点移除）")

    print(f"\n✅ 共删除 {deleted} 张敏感照片")
    print("📋 locations.json 已更新，记得重新部署：")
    print("   cp locations.json /tmp/earth-deploy/")
    print("   wrangler pages deploy /tmp/earth-deploy --project-name earth-album --branch production")


if __name__ == "__main__":
    main()
