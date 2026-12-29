# -*- coding: utf-8 -*-
"""手写体子集化工具：重新生成 fonts/851LakeusNightWriting-subset.woff2

背景
----
页面用 851手写体（851LakeusNightWriting）做标题/棋子/按钮的手写观感，但原字体
27.5MB、35699 个字形，直接上网太大。子集只保留页面**实际渲染到的字符**
（当前约 216 字），压缩后约 46KB。

字体子集 woff2（约 46KB）**已随仓库入库**——GitHub Pages 这类纯仓库部署只发布
仓库内容，字体不入库页面就会缺字回落楷体。原始 27.5MB 字体不入库（.gitignore 拦截）。

因此每次改动页面文案后都要重新跑一次本脚本，否则新加的汉字在页面上会缺字
（渲染为空白）。

用法
----
    pip install fonttools brotli        # 仅首次需要
    python tools/subset-font.py
    python tools/subset-font.py --src "D:\\Fonts\\其他手写体.ttf"   # 换字体源

字符集提取口径（与之前手工验证的一致）：
  * index.html  —— 去掉 HTML 注释与 script/style 块后的全部文本 + 可见属性值
  * style.css   —— content 属性值
  * script.js   —— **字符串字面量**中的中文（跳过注释，避免把注释用词塞进子集）
  * 外加 ASCII 可打印字符（按钮/标题里的拉丁字母与数字）
"""

import argparse
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FONT_DIR = os.path.join(ROOT, "fonts")
OUT_NAME = "851LakeusNightWriting-subset.woff2"

DEFAULT_SRC = os.path.join(
    os.environ.get("WINDIR", r"C:\Windows"), "Fonts", "851LakeusNightWriting-Full.ttf"
)

# 页面里可能出现的全角标点（正文抽取未必覆盖到，手动补齐）
EXTRA_CJK = "，。、；：？！“”‘’（）《》—…·　"


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def strip_js_comments(src):
    """去掉 JS 的 // 行注释与 /* */ 块注释，保留字符串字面量内部原样。"""
    out, i, n = [], 0, len(src)
    while i < n:
        c = src[i]
        if c in "'\"`":
            quote = c
            out.append(c)
            i += 1
            while i < n:
                if src[i] == "\\":
                    out.append(src[i:i + 2])
                    i += 2
                    continue
                out.append(src[i])
                if src[i] == quote:
                    i += 1
                    break
                i += 1
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "/":
            while i < n and src[i] != "\n":
                i += 1
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "*":
            i += 2
            while i + 1 < n and not (src[i] == "*" and src[i + 1] == "/"):
                i += 1
            i += 2
            continue
        out.append(c)
        i += 1
    return "".join(out)


def collect_chars():
    chars = set()

    # index.html：正文文本 + title/placeholder/alt/aria-label/value 等可见属性
    html = re.sub(r"<!--.*?-->", " ", read(os.path.join(ROOT, "index.html")), flags=re.S)
    html = re.sub(r"<(script|style)\b.*?</\1>", " ", html, flags=re.S | re.I)
    text = re.sub(r"<[^>]+>", " ", html)
    for attr in re.findall(
        r"(?:title|placeholder|alt|aria-label|value)\s*=\s*[\"']([^\"']*)[\"']", html
    ):
        text += " " + attr
    chars.update(text)

    # style.css：content 属性值
    css = re.sub(r"/\*.*?\*/", " ", read(os.path.join(ROOT, "style.css")), flags=re.S)
    for value in re.findall(r"content\s*:\s*[\"']([^\"']*)[\"']", css):
        chars.update(value)

    # script.js：仅字符串字面量（注释里的中文不进子集）
    js = strip_js_comments(read(os.path.join(ROOT, "script.js")))
    for group in re.findall(r"'([^'\\\n]*)'|\"([^\"\\\n]*)\"|`([^`\\]*)`", js):
        literal = "".join(group)
        if re.search(r"[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]", literal):
            chars.update(literal)

    # ASCII 可打印字符（标题里的 "Bishop Xiangqi"、按钮里的 AI/数字）
    chars.update(chr(i) for i in range(0x20, 0x7F))
    chars.update(EXTRA_CJK)
    return chars


def main():
    parser = argparse.ArgumentParser(description="重新生成手写体 woff2 子集")
    parser.add_argument("--src", default=DEFAULT_SRC, help="源字体路径（.ttf/.otf）")
    args = parser.parse_args()

    if not os.path.isfile(args.src):
        print("找不到源字体：%s" % args.src)
        print("请用 --src 指定，或把字体装到系统字体目录。")
        return 1

    chars = collect_chars()
    # 去掉纯空白，但保留 ASCII 空格与全角空格 U+3000
    # （空格必须有字形：否则标题里的 "Bishop Xiangqi" 会粘连，空格由回退字体的宽度补上，字距不一致）
    keep = " 　"
    text = "".join(sorted(c for c in chars if not c.isspace() or c in keep))
    print("页面渲染字符集：%d 个字符" % len(chars))

    os.makedirs(FONT_DIR, exist_ok=True)
    out = os.path.join(FONT_DIR, OUT_NAME)

    # 字符集走临时文件传入：避免命令行编码问题
    text_file = os.path.join(FONT_DIR, ".subset-chars.txt")
    with open(text_file, "w", encoding="utf-8") as f:
        f.write(text)

    cmd = [
        sys.executable, "-m", "fontTools.subset", args.src,
        "--text-file=" + text_file,
        "--output-file=" + out,
        "--flavor=woff2",
        # 字体只有 locl/vert 两个特性（vert 是竖排），横排网页用不上，丢掉省体积
        "--layout-features=",
        # 不加 --ignore-missing-glyphs：源字体缺某个字时直接报错，避免生成缺字的子集
    ]
    result = subprocess.run(cmd, capture_output=True, text=True)
    os.remove(text_file)
    if result.returncode != 0:
        print("子集化失败：\n%s" % result.stderr[-800:])
        print("（若报 'missing from font'，说明源字体没有页面用到的某个字）")
        return 1

    size = os.path.getsize(out)
    print("已生成：%s" % os.path.relpath(out, ROOT))
    print("体积：%.1f KB（源字体 %.2f MB）" % (size / 1024.0, os.path.getsize(args.src) / 1048576.0))
    print("记得确认页面里新加的汉字都已包含（缺字会渲染成空白）。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
