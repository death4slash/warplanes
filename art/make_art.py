# Original low-poly art for the Warplanes Discord app: icon, cover art, background.
import math, random
from PIL import Image, ImageDraw, ImageFont, ImageFilter

S = 2  # supersample
FONT = "/usr/share/fonts/opentype/inter/InterDisplay-Bold.otf"

def lerp(a, b, t): return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))

def sky(w, h, top=(64, 120, 196), mid=(140, 190, 235), low=(255, 196, 140)):
    im = Image.new("RGB", (w, h))
    d = ImageDraw.Draw(im)
    for y in range(h):
        t = y / h
        c = lerp(top, mid, t / 0.6) if t < 0.6 else lerp(mid, low, (t - 0.6) / 0.4)
        d.line([(0, y), (w, y)], fill=c)
    return im

def sea_and_island(d, w, h, horizon, rnd, island=True, cx=None):
    d.rectangle([0, horizon, w, h], fill=(38, 96, 150))
    # low-poly sea facets
    for i in range(70):
        x = rnd.uniform(0, w); y = rnd.uniform(horizon + 4 * S, h)
        s = rnd.uniform(20, 70) * S * (0.4 + (y - horizon) / (h - horizon))
        c = rnd.choice([(44, 108, 162), (34, 88, 140), (52, 118, 172)])
        d.polygon([(x, y), (x + s, y + s * 0.18), (x + s * 0.4, y + s * 0.35)], fill=c)
    if island:
        cx = cx if cx is not None else w * 0.5
        base = horizon + 6 * S
        pts = [(cx - w * 0.30, base), (cx - w * 0.18, horizon - h * 0.05), (cx - w * 0.07, horizon - h * 0.13),
               (cx + 0.02 * w, horizon - h * 0.08), (cx + w * 0.11, horizon - h * 0.16), (cx + w * 0.22, horizon - h * 0.04),
               (cx + w * 0.32, base)]
        d.polygon(pts, fill=(74, 120, 70))
        # facet shading
        for a, b, c in [(0, 1, 2), (2, 3, 4), (4, 5, 6)]:
            m = ((pts[a][0] + pts[c][0]) / 2, base)
            d.polygon([pts[a], pts[b], m], fill=(92, 140, 80))
            d.polygon([pts[b], pts[c], m], fill=(60, 102, 60))
        d.polygon([(cx - w * 0.31, base), (cx + w * 0.33, base), (cx + w * 0.28, base + 5 * S), (cx - w * 0.26, base + 5 * S)], fill=(226, 206, 150))

def cloud(d, x, y, s, c=(250, 250, 255)):
    for dx, dy, r in [(0, 0, 1.0), (0.9, 0.15, 0.75), (-0.85, 0.2, 0.7), (0.4, -0.35, 0.7)]:
        rr = r * s
        cx, cy = x + dx * s, y + dy * s
        # hexagon puff for a low-poly look
        d.polygon([(cx + rr * math.cos(a), cy + rr * 0.75 * math.sin(a)) for a in [k * math.pi / 3 + 0.3 for k in range(6)]], fill=c)

def rot(pts, ang, ox, oy, sc):
    ca, sa = math.cos(ang), math.sin(ang)
    return [(ox + (x * ca - y * sa) * sc, oy + (x * sa + y * ca) * sc) for x, y in pts]

def plane(d, ox, oy, sc, ang=0.0, body=(232, 120, 52), wing=(184, 86, 38), stripe=(250, 236, 214), canopy=(40, 54, 74)):
    """A chunky low-poly prop fighter seen from above-front, nose pointing up (-y) before rotation."""
    P = lambda pts, c: d.polygon(rot(pts, ang, ox, oy, sc), fill=c)
    # wings
    P([(-1.0, 0.05), (-0.12, -0.12), (-0.12, 0.18), (-0.95, 0.24)], wing)
    P([(1.0, 0.05), (0.12, -0.12), (0.12, 0.18), (0.95, 0.24)], wing)
    P([(-1.0, 0.05), (-0.88, 0.04), (-0.84, 0.235), (-0.95, 0.24)], stripe)
    P([(1.0, 0.05), (0.88, 0.04), (0.84, 0.235), (0.95, 0.24)], stripe)
    # tailplane
    P([(-0.38, 0.78), (-0.06, 0.68), (-0.06, 0.82), (-0.34, 0.88)], wing)
    P([(0.38, 0.78), (0.06, 0.68), (0.06, 0.82), (0.34, 0.88)], wing)
    # fuselage
    P([(0, -0.62), (0.15, -0.45), (0.15, 0.2), (0.07, 0.9), (-0.07, 0.9), (-0.15, 0.2), (-0.15, -0.45)], body)
    P([(0, -0.62), (0.15, -0.45), (0.0, -0.4)], lerp(body, (255, 255, 255), 0.25))
    P([(-0.15, -0.45), (0, -0.62), (0.0, -0.4)], lerp(body, (0, 0, 0), 0.15))
    # canopy
    P([(0, -0.22), (0.08, -0.14), (0.07, 0.06), (-0.07, 0.06), (-0.08, -0.14)], canopy)
    P([(0, -0.22), (0.08, -0.14), (0.0, -0.12)], (120, 160, 200))
    # spinner + prop blur
    P([(-0.06, -0.62), (0.06, -0.62), (0.0, -0.72)], (60, 60, 64))
    bl = rot([(-0.42, -0.66), (0.42, -0.66), (0.42, -0.62), (-0.42, -0.62)], ang, ox, oy, sc)
    d.polygon(bl, fill=(220, 225, 232))

def tracer(d, x0, y0, ang, length, sc):
    for i in range(4):
        a = -length * 0.25 * i - 0.9
        p = rot([(-0.012, a), (0.012, a), (0.012, a - 0.18), (-0.012, a - 0.18)], ang, x0, y0, sc)
        d.polygon(p, fill=(255, 226, 120))

def text(d, xy, s, size, fill=(255, 255, 255), anchor="mm", shadow=True):
    f = ImageFont.truetype(FONT, size)
    if shadow:
        d.text((xy[0] + size * 0.05, xy[1] + size * 0.06), s, font=f, fill=(20, 30, 50), anchor=anchor)
    d.text(xy, s, font=f, fill=fill, anchor=anchor)

def finish(im, w, h, path):
    im.resize((w, h), Image.LANCZOS).save(path)

# ---------- icon 1024 ----------
W = H = 1024 * S
rnd = random.Random(3)
im = sky(W, H, top=(52, 104, 184), mid=(118, 176, 232), low=(255, 186, 120))
d = ImageDraw.Draw(im)
sea_and_island(d, W, H, int(H * 0.74), rnd, cx=W * 0.5)
cloud(d, W * 0.18, H * 0.24, 70 * S)
cloud(d, W * 0.84, H * 0.40, 55 * S, (240, 244, 252))
plane(d, W * 0.5, H * 0.5, 350 * S, ang=0.55)
plane(d, W * 0.78, H * 0.2, 85 * S, ang=0.9, body=(90, 111, 140), wing=(66, 84, 110), stripe=(220, 80, 76))
finish(im, 1024, 1024, "icon.png")

# ---------- cover art 1024x576 with title ----------
W, H = 1024 * S, 576 * S
rnd = random.Random(7)
im = sky(W, H)
d = ImageDraw.Draw(im)
sea_and_island(d, W, H, int(H * 0.80), rnd, cx=W * 0.62)
for x, y, s in [(0.08, 0.2, 48), (0.36, 0.12, 36), (0.92, 0.28, 52), (0.7, 0.56, 40)]:
    cloud(d, W * x, H * y, s * S)
plane(d, W * 0.78, H * 0.42, 260 * S, ang=-0.9)
tracer(d, W * 0.78, H * 0.42, -0.9, 1.0, 260 * S)
plane(d, W * 0.48, H * 0.22, 80 * S, ang=-1.2, body=(90, 111, 140), wing=(66, 84, 110), stripe=(220, 80, 76))
plane(d, W * 0.56, H * 0.86, 62 * S, ang=-0.5, body=(70, 150, 110), wing=(52, 116, 84))
text(d, (W * 0.06, H * 0.52), "WARPLANES", 118 * S, anchor="lm")
text(d, (W * 0.065, H * 0.66), "Quick dogfights while you wait in queue", 30 * S, fill=(255, 244, 228), anchor="lm")
finish(im, 1024, 576, "cover.png")

# ---------- background 1024x576, art at the edges, calm centre ----------
W, H = 1024 * S, 576 * S
rnd = random.Random(11)
im = sky(W, H)
d = ImageDraw.Draw(im)
sea_and_island(d, W, H, int(H * 0.86), rnd, island=False)
for x, y, s in [(0.06, 0.16, 60), (0.95, 0.12, 54), (0.04, 0.78, 46), (0.97, 0.74, 50), (0.5, 0.04, 30)]:
    cloud(d, W * x, H * y, s * S)
plane(d, W * 0.10, H * 0.42, 150 * S, ang=0.7)
plane(d, W * 0.91, H * 0.46, 130 * S, ang=-0.75, body=(90, 111, 140), wing=(66, 84, 110), stripe=(220, 80, 76))
plane(d, W * 0.80, H * 0.10, 60 * S, ang=-1.1, body=(70, 150, 110), wing=(52, 116, 84))
im = im.filter(ImageFilter.GaussianBlur(0.6 * S))
# soften the centre so Discord's grid UI reads clearly
ov = Image.new("L", (W, H), 0)
od = ImageDraw.Draw(ov)
od.ellipse([W * 0.22, H * 0.12, W * 0.78, H * 0.88], fill=110)
ov = ov.filter(ImageFilter.GaussianBlur(80 * S))
im = Image.composite(Image.new("RGB", (W, H), (150, 192, 232)), im, ov)
finish(im, 1024, 576, "background.png")
print("ok")
