#!/usr/bin/env python3
"""
upload_to_r2.py · 把缩略图 + locations.json 上传到 Cloudflare R2

R2 兼容 S3 协议，用 boto3 库上传（比 wrangler CLI 快得多，支持并发）。

配置（在终端 export 或写进 .env 文件）：
  export R2_ACCOUNT_ID=你的CF账号ID（不是邮箱，是 32 位 hex）
  export R2_ACCESS_KEY_ID=R2 API Token 的 Access Key ID
  export R2_SECRET_ACCESS_KEY=R2 API Token 的 Secret Access Key
  export R2_BUCKET=earth-album（你创建的 bucket 名字）

用法：
  pip3.11 install boto3
  python3.11 upload_to_r2.py

  # 只上传 locations.json（更新数据不重传图片）：
  python3.11 upload_to_r2.py --json-only

  # 强制重传所有文件（默认跳过已存在的）：
  python3.11 upload_to_r2.py --overwrite

如何拿到 R2 凭证（操作步骤）：
  1. 登录 Cloudflare Dashboard → R2 → 右上角"Manage R2 API Tokens"
  2. 点"Create API Token"，权限选"Object Read & Write"，范围选你的 bucket
  3. 复制 Access Key ID 和 Secret Access Key（只显示一次！）
  4. Account ID 在 Cloudflare 首页右下角"账户 ID"
"""

import argparse
import mimetypes
import os
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

try:
    import boto3
    from botocore.exceptions import ClientError
except ImportError:
    print("❌ boto3 未安装，请运行：pip3.11 install boto3")
    sys.exit(1)

# ===== 路径配置 =====
PROJECT_DIR = Path(__file__).parent
THUMBS_DIR = PROJECT_DIR / "thumbs"
LOCATIONS_JSON = PROJECT_DIR / "locations.json"

# 并发上传线程数（R2 限制并发，8 线程是个稳定值）
UPLOAD_WORKERS = 8


def get_env(name: str) -> str:
    """读取必填环境变量，缺失则报错退出。"""
    val = os.environ.get(name)
    if not val:
        print(f"❌ 环境变量 {name} 未设置。")
        print("   请参考脚本顶部注释配置 R2 凭证。")
        sys.exit(1)
    return val


def make_s3_client(account_id: str, access_key: str, secret_key: str):
    """创建指向 R2 的 S3 客户端。"""
    return boto3.client(
        "s3",
        endpoint_url=f"https://{account_id}.r2.cloudflarestorage.com",
        aws_access_key_id=access_key,
        aws_secret_access_key=secret_key,
        # R2 不使用 AWS 区域，填 auto 即可
        region_name="auto",
    )


def object_exists(s3, bucket: str, key: str) -> bool:
    """检查 R2 上是否已存在该 key（用于跳过已上传的文件）。"""
    try:
        s3.head_object(Bucket=bucket, Key=key)
        return True
    except ClientError as e:
        code = e.response["Error"]["Code"]
        # 404 = 不存在；400 = R2 某些情况下也代表不存在，直接当不存在处理
        if code in ("404", "400", "NoSuchKey"):
            return False
        raise


def upload_file(s3, bucket: str, local_path: Path, key: str, overwrite: bool) -> tuple[str, bool]:
    """
    上传单个文件到 R2。
    返回 (key, skipped)：skipped=True 表示已存在跳过。
    """
    if not overwrite and object_exists(s3, bucket, key):
        return key, True  # 跳过

    content_type, _ = mimetypes.guess_type(local_path.name)
    content_type = content_type or "application/octet-stream"

    s3.upload_file(
        str(local_path),
        bucket,
        key,
        ExtraArgs={
            "ContentType": content_type,
            # 图片静态资源可以长期缓存（1 年）
            "CacheControl": "public, max-age=31536000, immutable",
        },
    )
    return key, False


def collect_thumbs() -> list[Path]:
    """收集 thumbs/ 下所有 .jpg 文件。"""
    if not THUMBS_DIR.exists():
        print(f"❌ 找不到 {THUMBS_DIR}，请先运行 export_and_process.py 生成缩略图。")
        sys.exit(1)
    return sorted(THUMBS_DIR.rglob("*.jpg"))


def main() -> None:
    parser = argparse.ArgumentParser(description="地球相册 · R2 上传脚本")
    parser.add_argument(
        "--json-only",
        action="store_true",
        help="只上传 locations.json，跳过缩略图（数据有更新时用）",
    )
    parser.add_argument(
        "--overwrite",
        action="store_true",
        help="强制重传所有文件（默认跳过已存在的）",
    )
    args = parser.parse_args()

    # ── 读取环境变量 ────────────────────────────────────────────
    account_id = get_env("R2_ACCOUNT_ID")
    access_key = get_env("R2_ACCESS_KEY_ID")
    secret_key = get_env("R2_SECRET_ACCESS_KEY")
    bucket = get_env("R2_BUCKET")

    s3 = make_s3_client(account_id, access_key, secret_key)

    # ── 收集要上传的文件 ────────────────────────────────────────
    files_to_upload: list[tuple[Path, str]] = []  # (本地路径, R2 key)

    if not args.json_only:
        thumbs = collect_thumbs()
        print(f"📦 找到 {len(thumbs)} 个缩略图")
        for thumb in thumbs:
            # thumbs/256/uuid.jpg → R2 key: thumbs/256/uuid.jpg
            key = thumb.relative_to(PROJECT_DIR).as_posix()
            files_to_upload.append((thumb, key))

    if LOCATIONS_JSON.exists():
        files_to_upload.append((LOCATIONS_JSON, "locations.json"))
        print(f"📋 加入 locations.json")
    else:
        print("⚠️  locations.json 不存在，跳过（先运行 export_and_process.py）")

    if not files_to_upload:
        print("没有文件需要上传，退出。")
        return

    # ── 并发上传 ────────────────────────────────────────────────
    print(f"\n🚀 开始上传到 R2 bucket [{bucket}]（{UPLOAD_WORKERS} 线程并发）…")
    uploaded = 0
    skipped = 0
    failed = 0
    total = len(files_to_upload)

    with ThreadPoolExecutor(max_workers=UPLOAD_WORKERS) as executor:
        future_to_key = {
            executor.submit(upload_file, s3, bucket, local, key, args.overwrite): key
            for local, key in files_to_upload
        }
        for i, future in enumerate(as_completed(future_to_key), 1):
            key = future_to_key[future]
            try:
                _, was_skipped = future.result()
                if was_skipped:
                    skipped += 1
                else:
                    uploaded += 1
            except Exception as e:
                failed += 1
                print(f"  ❌ 失败 [{key}]: {e}")

            # 每 200 个文件打印一次进度
            if i % 200 == 0 or i == total:
                print(f"  [{i:6d}/{total}]  上传 {uploaded}  跳过 {skipped}  失败 {failed}")

    print(f"\n✅ 完成  上传 {uploaded}  跳过 {skipped}  失败 {failed}")

    if failed == 0:
        print("\n🎉 所有文件已上传到 R2！")
        print(f"   确认 R2 bucket 已开启公开访问，然后在 Cloudflare Dashboard 拿公开 URL。")
        print(f"   URL 格式：https://pub-<hash>.r2.dev/thumbs/256/<uuid>.jpg")


if __name__ == "__main__":
    main()
