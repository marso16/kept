#!/usr/bin/env python3
# Usage, from frontend/: python3 scripts/make-icons.py public
"""Draws the Kept logo as PNGs (no image libraries needed).

Same geometry as public/favicon.svg, on a 32-unit grid, anti-aliased by
sampling 4x4 points per pixel.
"""
import struct, sys, zlib

INK = (0x1B, 0x1A, 0x17)
PAPER = (0xF2, 0xEE, 0xE3)
SIGNAL = (0xD9, 0x48, 0x0F)
BOOKMARK = [(9, 6), (23, 6), (23, 26), (16, 20.5), (9, 26)]
SQUARE = (19.5, 3, 26.5, 10)


def inside(poly, x, y):
    hit = False
    j = len(poly) - 1
    for i in range(len(poly)):
        (xi, yi), (xj, yj) = poly[i], poly[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            hit = not hit
        j = i
    return hit


def colour_at(x, y):
    if SQUARE[0] <= x < SQUARE[2] and SQUARE[1] <= y < SQUARE[3]:
        return SIGNAL
    if inside(BOOKMARK, x, y):
        return PAPER
    return INK


def render(size, pad=0.0):
    """`pad` shrinks the art toward the centre (for maskable icons)."""
    n = 4
    rows = []
    scale = 32 / (size * (1 - 2 * pad))
    offset = size * pad
    for py in range(size):
        row = bytearray([0])  # PNG filter: none
        for px in range(size):
            r = g = b = 0
            for sy in range(n):
                for sx in range(n):
                    x = (px + (sx + 0.5) / n - offset) * scale
                    y = (py + (sy + 0.5) / n - offset) * scale
                    c = colour_at(x, y) if 0 <= x < 32 and 0 <= y < 32 else INK
                    r += c[0]; g += c[1]; b += c[2]
            k = n * n
            row += bytes((r // k, g // k, b // k, 255))
        rows.append(bytes(row))
    return b"".join(rows)


def png(size, pixels):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    header = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(pixels, 9)) + chunk(b"IEND", b"")


out = sys.argv[1]
for name, size, pad in [
    ("icon-192.png", 192, 0.0),
    ("icon-512.png", 512, 0.0),
    ("icon-maskable-512.png", 512, 0.12),
    ("apple-touch-icon.png", 180, 0.0),
]:
    with open(f"{out}/{name}", "wb") as f:
        f.write(png(size, render(size, pad)))
    print("wrote", name)
