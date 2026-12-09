"""Generates the Rotor Browser icon set (PNG, ICO, Android mipmaps) with Pillow.
Run: python scripts/make-icons.py
"""
import math
import os
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
S = 1024
SS = 4  # supersampling


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def draw_icon(size=S, background=True):
    n = size * SS
    img = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if background:
        r = int(n * 0.22)
        d.rounded_rectangle([0, 0, n - 1, n - 1], radius=r, fill=(15, 17, 21, 255))
    c = n / 2
    purple, green = (124, 92, 255), (54, 211, 153)
    # Rotating ring made of arc segments with a gradient (the "rotor").
    ring_r, width = n * 0.34, int(n * 0.075)
    steps = 220
    for i in range(steps):
        a0 = -90 + i * (300 / steps)
        col = lerp(purple, green, i / steps)
        d.arc([c - ring_r, c - ring_r, c + ring_r, c + ring_r], a0, a0 + 300 / steps + 0.6, fill=col + (255,), width=width)
    # Arrow head at the end of the ring.
    end = math.radians(-90 + 300)
    ex, ey = c + ring_r * math.cos(end), c + ring_r * math.sin(end)
    tang = end + math.pi / 2
    h = n * 0.11
    p1 = (ex + h * math.cos(tang), ey + h * math.sin(tang))
    p2 = (ex + h * 0.75 * math.cos(end), ey + h * 0.75 * math.sin(end))
    p3 = (ex - h * 0.75 * math.cos(end), ey - h * 0.75 * math.sin(end))
    d.polygon([p1, p2, p3], fill=green + (255,))
    # Onion-like layered core.
    for k, (rad, col) in enumerate([(0.2, (124, 92, 255)), (0.145, (93, 70, 210)), (0.09, (230, 233, 239))]):
        rr = n * rad
        d.ellipse([c - rr, c - rr * 1.08, c + rr, c + rr * 0.95], fill=col + (255,))
    return img.resize((size, size), Image.LANCZOS)


def main():
    build = os.path.join(ROOT, "build")
    os.makedirs(build, exist_ok=True)
    icon = draw_icon()
    icon.save(os.path.join(build, "icon.png"))
    icon.resize((256, 256), Image.LANCZOS).save(os.path.join(ROOT, "src", "renderer", "icon.png"))
    icon.save(os.path.join(build, "icon.ico"), sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    docs = os.path.join(ROOT, "docs")
    os.makedirs(docs, exist_ok=True)
    icon.resize((256, 256), Image.LANCZOS).save(os.path.join(docs, "icon.png"))

    # Android launcher icons (legacy square + round) and adaptive foreground.
    res = os.path.join(ROOT, "android", "app", "src", "main", "res")
    dens = {"mdpi": 1, "hdpi": 1.5, "xhdpi": 2, "xxhdpi": 3, "xxxhdpi": 4}
    fg = draw_icon(S, background=False)
    for name, f in dens.items():
        d = os.path.join(res, f"mipmap-{name}")
        os.makedirs(d, exist_ok=True)
        px = int(48 * f)
        icon.resize((px, px), Image.LANCZOS).save(os.path.join(d, "ic_launcher.png"))
        icon.resize((px, px), Image.LANCZOS).save(os.path.join(d, "ic_launcher_round.png"))
        fpx = int(108 * f)
        canvas = Image.new("RGBA", (fpx, fpx), (0, 0, 0, 0))
        inner = int(fpx * 0.62)
        canvas.paste(fg.resize((inner, inner), Image.LANCZOS), ((fpx - inner) // 2, (fpx - inner) // 2))
        canvas.save(os.path.join(d, "ic_launcher_foreground.png"))
    print("icons written")


if __name__ == "__main__":
    main()
