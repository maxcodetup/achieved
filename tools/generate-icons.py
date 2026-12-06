#!/usr/bin/env python3
"""Generate Achieved's placeholder app icons (no third-party libraries).

Design: soft off-white square, a green circle, a white check mark —
the same mark the app uses for a completed day.

Run from the project root:   python3 tools/generate-icons.py
Replace the PNGs in icons/ with your own artwork at any time (keep the names).
"""
import math
import os
import struct
import zlib

BG = (250, 250, 252)
GREEN = (48, 179, 80)
WHITE = (255, 255, 255)

CIRCLE_R = 0.31            # fraction of icon size (fits inside maskable safe zone)
STROKE = 0.062             # check stroke width
CHECK = [(0.375, 0.515), (0.465, 0.605), (0.640, 0.420)]

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'icons')


def seg_dist(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def color_at(x, y):
    """x, y in unit coordinates."""
    if math.hypot(x - 0.5, y - 0.5) > CIRCLE_R:
        return BG
    d = min(seg_dist(x, y, *CHECK[i], *CHECK[i + 1]) for i in range(len(CHECK) - 1))
    return WHITE if d <= STROKE / 2 else GREEN


def render(size, ss=4):
    rows = []
    edge = 1.5 / size
    for py in range(size):
        row = bytearray([0])  # filter type 0
        for px in range(size):
            cx, cy = (px + 0.5) / size, (py + 0.5) / size
            near_circle = abs(math.hypot(cx - 0.5, cy - 0.5) - CIRCLE_R) < edge
            d = min(seg_dist(cx, cy, *CHECK[i], *CHECK[i + 1]) for i in range(len(CHECK) - 1))
            near_check = abs(d - STROKE / 2) < edge
            if not (near_circle or near_check):
                row += bytes(color_at(cx, cy))
                continue
            acc = [0, 0, 0]
            for sy in range(ss):
                for sx in range(ss):
                    c = color_at((px + (sx + 0.5) / ss) / size, (py + (sy + 0.5) / ss) / size)
                    acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2]
            n = ss * ss
            row += bytes(round(v / n) for v in acc)
        rows.append(bytes(row))
    return b''.join(rows)


def write_png(path, size):
    raw = render(size)

    def chunk(tag, data):
        c = struct.pack('>I', len(data)) + tag + data
        return c + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF)

    png = b'\x89PNG\r\n\x1a\n'
    png += chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 2, 0, 0, 0))
    png += chunk(b'IDAT', zlib.compress(raw, 9))
    png += chunk(b'IEND', b'')
    with open(path, 'wb') as f:
        f.write(png)
    print('wrote', os.path.relpath(path))


if __name__ == '__main__':
    os.makedirs(OUT, exist_ok=True)
    for name, size in [
        ('apple-touch-icon.png', 180),
        ('favicon-32.png', 32),
        ('icon-192.png', 192),
        ('icon-512.png', 512),
        ('icon-maskable-512.png', 512),
    ]:
        write_png(os.path.join(OUT, name), size)
