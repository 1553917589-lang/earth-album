#!/usr/bin/env python3
"""
clear_r2.py · 清空 R2 bucket 里所有文件

用法：
  python3.11 clear_r2.py --dry-run   # 先预览，不真正删除
  python3.11 clear_r2.py             # 正式清空
"""

import argparse
import os
import sys

try:
    import boto3
except ImportError:
    print("❌ boto3 未安装：pip3.11 install boto3")
    sys.exit(1)


def get_env(name: str) -> str:
    val = os.environ.get(name)
    if not val:
        print(f"❌ 环境变量 {name} 未设置")
        sys.exit(1)
    return val


def main() -> None:
    parser = argparse.ArgumentParser(description="清空 R2 bucket")
    parser.add_argument("--dry-run", action="store_true", help="只统计，不真正删除")
    args = parser.parse_args()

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

    # 列出所有文件
    paginator = s3.get_paginator("list_objects_v2")
    all_keys = []
    for page in paginator.paginate(Bucket=bucket):
        for obj in page.get("Contents", []):
            all_keys.append(obj["Key"])

    if not all_keys:
        print("✅ bucket 已经是空的")
        return

    print(f"🗑️  找到 {len(all_keys)} 个文件")

    if args.dry_run:
        print("[预览模式] 前 10 个文件：")
        for k in all_keys[:10]:
            print(f"  {k}")
        if len(all_keys) > 10:
            print(f"  ... 还有 {len(all_keys) - 10} 个")
        print("\n确认后去掉 --dry-run 正式清空。")
        return

    # 批量删除（每次最多 1000 个）
    deleted = 0
    for i in range(0, len(all_keys), 1000):
        batch = [{"Key": k} for k in all_keys[i:i+1000]]
        s3.delete_objects(Bucket=bucket, Delete={"Objects": batch})
        deleted += len(batch)
        print(f"  已删除 {deleted}/{len(all_keys)}")

    print(f"✅ 已清空 R2，共删除 {deleted} 个文件")


if __name__ == "__main__":
    main()
