# 生成 Pod 应用图标（Android / Windows 托盘 / 网页 favicon）。
#
# 设计来源：icon-source.jpg（鲸鱼娘趴在 "pod" 字母上，浅蓝背景）。
# 自适应图标把整幅图缩到 108dp 画布的中央（约 70%），左右留出浅蓝底色，
# 保证启动器裁圆/裁方后 "pod" 三个字母仍然完整可见。
#
# 依赖：Pillow (pip install pillow)
# 用法：在仓库根目录执行 python make-icons.py

from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent
SOURCE = ROOT / "icon-source.jpg"
ANDROID_RES = ROOT / "shell-android" / "app" / "src" / "main" / "res"
WEB = ROOT / "web"
WIN = ROOT / "shell-windows"

# Android 传统图标（API 26 以下回退；本项目 minSdk 26，仅作兼容）
LEGACY = [
    ("mipmap-mdpi", 48),
    ("mipmap-hdpi", 72),
    ("mipmap-xhdpi", 96),
    ("mipmap-xxhdpi", 144),
    ("mipmap-xxxhdpi", 192),
]
# 自适应图标前景：108dp 画布，按密度出图
FOREGROUND = [
    ("mipmap-mdpi", 108),
    ("mipmap-hdpi", 162),
    ("mipmap-xhdpi", 216),
    ("mipmap-xxhdpi", 324),
    ("mipmap-xxxhdpi", 432),
]

CANVAS = 864          # 108dp 的高分辨率母版
ART_SCALE = 0.68      # 插画缩小居中，保证启动器裁圆后 "pod" 三个字母都在可见区


def load_art():
    if not SOURCE.exists():
        raise SystemExit(f"找不到图源：{SOURCE}")
    return Image.open(SOURCE).convert("RGB")


def sample_bg(art):
    """取图源底边中位数，作为自适应图标底色。"""
    w, h = art.size
    points = []
    for x in range(0, w, 8):
        points.append(art.getpixel((x, h - 3)))
    channels = list(zip(*points))
    return tuple(sorted(c)[len(c) // 2] for c in channels)


def compose_adaptive(art, bg):
    """108dp 母版：插画居中缩小，四周用边缘像素延伸，避免色差接缝。"""
    canvas = Image.new("RGB", (CANVAS, CANVAS), bg)
    tw = int(CANVAS * ART_SCALE)
    scaled = art.resize((tw, tw), Image.LANCZOS)
    o = (CANVAS - tw) // 2

    left = scaled.crop((0, 0, 1, tw)).resize((o, tw), Image.NEAREST)
    right = scaled.crop((tw - 1, 0, tw, tw)).resize((o, tw), Image.NEAREST)
    canvas.paste(left, (0, o))
    canvas.paste(right, (o + tw, o))

    top = scaled.crop((0, 0, tw, 1)).resize((CANVAS, o), Image.NEAREST)
    bottom = scaled.crop((0, tw - 1, tw, tw)).resize((CANVAS, o), Image.NEAREST)
    canvas.paste(top, (0, 0))
    canvas.paste(bottom, (0, o + tw))

    canvas.paste(scaled, (o, o))
    return canvas


def write_android(art):
    bg = sample_bg(art)
    adaptive_master = compose_adaptive(art, bg)

    for folder, size in LEGACY:
        target = ANDROID_RES / folder
        target.mkdir(parents=True, exist_ok=True)
        art.resize((size, size), Image.LANCZOS).save(target / "ic_launcher.png")
        print(f"[ok] {folder}/ic_launcher.png ({size}px)")

    for folder, size in FOREGROUND:
        target = ANDROID_RES / folder
        target.mkdir(parents=True, exist_ok=True)
        adaptive_master.resize((size, size), Image.LANCZOS).save(
            target / "ic_launcher_foreground.png"
        )
        print(f"[ok] {folder}/ic_launcher_foreground.png ({size}px)")

    adaptive = ANDROID_RES / "mipmap-anydpi-v26"
    adaptive.mkdir(parents=True, exist_ok=True)
    (adaptive / "ic_launcher.xml").write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n'
        '    <background android:drawable="@drawable/ic_launcher_background" />\n'
        '    <foreground android:drawable="@mipmap/ic_launcher_foreground" />\n'
        '</adaptive-icon>\n',
        encoding="utf-8",
    )
    print("[ok] mipmap-anydpi-v26/ic_launcher.xml")

    r, g, b = bg
    drawable = ANDROID_RES / "drawable"
    drawable.mkdir(parents=True, exist_ok=True)
    (drawable / "ic_launcher_background.xml").write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<shape xmlns:android="http://schemas.android.com/apk/res/android"\n'
        '    android:shape="rectangle">\n'
        f'    <solid android:color="#{r:02X}{g:02X}{b:02X}" />\n'
        '</shape>\n',
        encoding="utf-8",
    )
    print(f"[ok] drawable/ic_launcher_background.xml (#{r:02X}{g:02X}{b:02X})")


def write_web(art):
    WEB.mkdir(parents=True, exist_ok=True)
    art.resize((180, 180), Image.LANCZOS).save(WEB / "icon.png")
    print("[ok] web/icon.png (180px)")


def write_windows(art):
    """托盘只有 32px：裁鲸鱼娘头部，避免整幅图缩成蓝团。"""
    w, h = art.size
    head = art.crop((int(w * 0.12), int(h * 0.14), int(w * 0.61), int(h * 0.65)))
    WIN.mkdir(parents=True, exist_ok=True)
    head.resize((32, 32), Image.LANCZOS).save(WIN / "icon.png")
    print("[ok] shell-windows/icon.png (32px, head crop)")


def main():
    art = load_art()
    write_android(art)
    write_web(art)
    write_windows(art)
    print("完成")


if __name__ == "__main__":
    main()
