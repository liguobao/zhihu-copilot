#!/usr/bin/env python3
"""Merge Zhihu Copilot export zip files into one folder.

Each extension export zip contains markdown files plus an optional images/
folder. This script extracts all markdown files into one output directory,
puts every image under output/images/, and rewrites local markdown image links
when image names have to be deduplicated.
"""

from __future__ import annotations

import argparse
import glob
import posixpath
import re
import shutil
import sys
import zipfile
from pathlib import Path
from typing import Iterable


LOCAL_IMAGE_LINK_RE = re.compile(r"(!\[[^\]]*\]\()([^)]+)(\))")
HTML_IMAGE_SRC_RE = re.compile(r'(<img\b[^>]*?\bsrc=["\'])([^"\']+)(["\'])', re.IGNORECASE)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Merge Zhihu Copilot export zips into a single folder."
    )
    parser.add_argument(
        "inputs",
        nargs="+",
        help="Zip files or directories containing zip files.",
    )
    parser.add_argument(
        "-o",
        "--output",
        default="zhihu-export-merged",
        help="Output folder. Defaults to ./zhihu-export-merged.",
    )
    parser.add_argument(
        "--pattern",
        default="*.zip",
        help="Glob pattern used when an input is a directory. Defaults to *.zip.",
    )
    parser.add_argument(
        "--clean",
        action="store_true",
        help="Remove the output folder before extracting.",
    )
    return parser.parse_args()


def collect_zip_paths(inputs: Iterable[str], pattern: str) -> list[Path]:
    zip_paths: list[Path] = []

    for raw_input in inputs:
        path = Path(raw_input).expanduser()
        if path.is_dir():
            zip_paths.extend(sorted(path.glob(pattern)))
        elif path.is_file():
            zip_paths.append(path)
        else:
            matches = sorted(glob.glob(str(path)))
            zip_paths.extend(Path(match) for match in matches if Path(match).is_file())

    seen: set[Path] = set()
    unique_paths: list[Path] = []
    for path in zip_paths:
        resolved = path.resolve()
        if resolved in seen or path.suffix.lower() != ".zip":
            continue
        seen.add(resolved)
        unique_paths.append(path)

    return unique_paths


def safe_zip_name(name: str) -> str | None:
    normalized = posixpath.normpath(name.replace("\\", "/"))
    if normalized in {"", "."}:
        return None
    if normalized.startswith("../") or normalized == ".." or normalized.startswith("/"):
        return None
    if normalized.startswith("__MACOSX/") or normalized.endswith("/.DS_Store"):
        return None
    return normalized


def make_unique_path(directory: Path, filename: str, reserved: set[Path]) -> Path:
    target = directory / filename
    stem = target.stem
    suffix = target.suffix
    counter = 2

    while target in reserved or target.exists():
        target = directory / f"{stem}_{counter}{suffix}"
        counter += 1

    reserved.add(target)
    return target


def decode_text(data: bytes) -> str:
    for encoding in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            pass
    return data.decode("utf-8", errors="replace")


def normalize_link_target(target: str) -> str | None:
    stripped = target.strip()
    if not stripped or re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", stripped):
        return None
    if stripped.startswith("#"):
        return None

    path = stripped.split("#", 1)[0].split("?", 1)[0]
    normalized = safe_zip_name(path)
    return normalized


def rewrite_markdown_links(content: str, image_map: dict[str, str]) -> str:
    def replace_markdown(match: re.Match[str]) -> str:
        normalized = normalize_link_target(match.group(2))
        if normalized and normalized in image_map:
            return f"{match.group(1)}{image_map[normalized]}{match.group(3)}"
        return match.group(0)

    def replace_html(match: re.Match[str]) -> str:
        normalized = normalize_link_target(match.group(2))
        if normalized and normalized in image_map:
            return f"{match.group(1)}{image_map[normalized]}{match.group(3)}"
        return match.group(0)

    content = LOCAL_IMAGE_LINK_RE.sub(replace_markdown, content)
    return HTML_IMAGE_SRC_RE.sub(replace_html, content)


def is_image_path(path: str) -> bool:
    return path.startswith("images/") and len(path.split("/")) > 1


def merge_zip(
    zip_path: Path,
    output_dir: Path,
    images_dir: Path,
    used_markdown_paths: set[Path],
    used_image_paths: set[Path],
) -> tuple[int, int]:
    markdown_entries: list[tuple[str, str]] = []
    image_map: dict[str, str] = {}
    image_count = 0

    with zipfile.ZipFile(zip_path) as archive:
        for info in archive.infolist():
            if info.is_dir():
                continue

            name = safe_zip_name(info.filename)
            if not name:
                continue

            if is_image_path(name):
                image_name = Path(name).name
                image_target = make_unique_path(images_dir, image_name, used_image_paths)
                image_target.write_bytes(archive.read(info))
                image_map[name] = image_target.relative_to(output_dir).as_posix()
                image_count += 1
                continue

            if name.lower().endswith(".md"):
                markdown_entries.append((name, decode_text(archive.read(info))))

    markdown_count = 0
    for name, content in markdown_entries:
        markdown_name = Path(name).name
        markdown_target = make_unique_path(output_dir, markdown_name, used_markdown_paths)
        markdown_target.write_text(rewrite_markdown_links(content, image_map), encoding="utf-8")
        markdown_count += 1

    return markdown_count, image_count


def main() -> int:
    args = parse_args()
    output_dir = Path(args.output).expanduser()
    zip_paths = collect_zip_paths(args.inputs, args.pattern)

    if not zip_paths:
        print("没有找到 zip 文件。", file=sys.stderr)
        return 1

    if args.clean and output_dir.exists():
        shutil.rmtree(output_dir)

    images_dir = output_dir / "images"
    images_dir.mkdir(parents=True, exist_ok=True)

    used_markdown_paths: set[Path] = set()
    used_image_paths: set[Path] = set()
    total_markdown = 0
    total_images = 0

    for zip_path in zip_paths:
        markdown_count, image_count = merge_zip(
            zip_path,
            output_dir,
            images_dir,
            used_markdown_paths,
            used_image_paths,
        )
        total_markdown += markdown_count
        total_images += image_count
        print(f"{zip_path}: {markdown_count} 个 Markdown, {image_count} 张图片")

    print(f"完成：{len(zip_paths)} 个 zip -> {output_dir}")
    print(f"共导出 {total_markdown} 个 Markdown，{total_images} 张图片")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
