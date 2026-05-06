#!/usr/bin/env python3
"""
cleanup_r2.py · 把不再需要的照片从 R2 删除

使用场景：
  把照片放进「earth-exclude」相册后，重新运行 export_and_process.py 生成新的
  locations.json，再运行本脚本，它会对比新旧数据，把多余的缩略图从 R2 删掉。

用法：
  python3.11 cleanup_r2.py --old old_locations.json --new locations.json --dry-run
  python3.11 cleanup_r2.py --old old_locations.json --new locations.json

  --dry-run  只打印要删除的文件，不真正删除（建议先跑一次确认）
"""

import argparse
import json
import os
import sys
from pathlib import Path

try:
    import boto3
    from botocore.exceptions import ClientError
except ImportError:
    print("❌ boto3 未安装：pip3.11 install boto3")
    sys.exit(1)

PROJECT_DIR = Path(__file__).parent


def get_env(name: str) -> str:
    val = os.environ.get(name)
    if not val:
        print(f"❌ 环境变量 {name} 未设置")
        sys.exit(1)
    return val


def all_uuids(locations: list) -> set[str]:
    """从 locations 列表里提取所有照片 UUID"""
    uuids = set()
    for loc in locations:
        for p in loc.get("photos", []):
            uuids.add(p["id"])
    return uuids


def main() -> None:
    parser = argparse.ArgumentParser(description="清理 R2 中已排除的照片缩略图")
    parser.add_argument("--old", required=True, help="旧的 locations.json 路径")
    parser.add_argument("--new", default="locations.json", help="新的 locations.json 路径（默认当前目录）")
    parser.add_argument("--dry-run", action="store_true", help="只打印，不真正删除")
    args = parser.parse_args()

    old_path = Path(args.old)
    new_path = PROJECT_DIR / args.new

    if not old_path.exists():
        print(f"❌ 找不到旧文件：{old_path}")
        sys.exit(1)
    if not new_path.exists():
        print(f"❌ 找不到新文件：{new_path}")
        sys.exit(1)

    old_locs = json.loads(old_path.read_text(encoding="utf-8"))
    new_locs = json.loads(new_path.read_text(encoding="utf-8"))

    old_uuids = all_uuids(old_locs)
    new_uuids = all_uuids(new_locs)
    removed = old_uuids - new_uuids

    if not removed:
        print("✅ 没有需要删除的照片")
        return

    print(f"🗑️  发现 {len(removed)} 张照片需要从 R2 删除")

    # 每张照片有两个缩略图
    keys_to_delete = []
    for uuid in removed:
        keys_to_delete.append(f"thumbs/256/{uuid}.jpg")
        keys_to_delete.append(f"thumbs/1024/{uuid}.jpg")

    if args.dry_run:
        print(f"\n[预览模式] 将要删除 {len(keys_to_delete)} 个文件：")
        for k in keys_to_delete[:20]:
            print(f"  {k}")
        if len(keys_to_delete) > 20:
            print(f"  ... 还有 {len(keys_to_delete) - 20} 个")
        print("\n确认后去掉 --dry-run 参数正式删除。")
        return

    # 正式删除
    account_id = get_env("R2_ACCOUNT_ID")
    access_key = get_env("R2_ACCESS_KEY_ID")
    secret_key = get_env("R2_SECRET_ACCESS_KEY")
    bucket     = get_env("R2_BUCKET")

    s3 = boto3.client(
        "s3",
        endpoint_url=f"https://{account_id}.r2.cloudflarestorage.com",
        aws_access_key_id=access_key,
        aws_secret_access_key=secret_key,
        region_name="auto",
    )

    deleted = 0
    for key in keys_to_delete:
        try:
            s3.delete_object(Bucket=bucket, Key=key)
            deleted += 1
        except ClientError as e:
            print(f"  ⚠️ 删除失败 {key}: {e}")

    print(f"✅ 已从 R2 删除 {deleted} 个文件")
    print("下一步：重新部署 locations.json 到 Pages")
    print("  cp locations.json /tmp/earth-deploy/")
    print("  wrangler pages deploy /tmp/earth-deploy --project-name earth-album --branch production")


if __name__ == "__main__":
    main()
