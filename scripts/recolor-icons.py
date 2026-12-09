"""Build opaque green TwoTab icons using Python's standard library and macOS sips."""
from pathlib import Path
import struct
import subprocess
import zlib

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "assets/branding/t-squared-boho-source.png"
MASTER = ROOT / "assets/branding/t-squared-bright-green-source.png"
GREEN = (0, 166, 62)  # #00A63E
SIZES = (16, 24, 32, 48, 128)


def read_rgba(path):
    data = path.read_bytes()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "Expected a PNG source"
    position, compressed = 8, bytearray()
    while position < len(data):
        length = struct.unpack_from(">I", data, position)[0]
        kind = data[position + 4:position + 8]
        payload = data[position + 8:position + 8 + length]
        if kind == b"IHDR":
            width, height, depth, color, compression, filtering, interlace = struct.unpack(">IIBBBBB", payload)
            assert (depth, color, compression, filtering, interlace) == (8, 6, 0, 0, 0), "Expected noninterlaced 8-bit RGBA"
        elif kind == b"IDAT":
            compressed.extend(payload)
        position += length + 12
    raw = zlib.decompress(compressed)
    stride = width * 4
    assert len(raw) == height * (stride + 1)
    previous = bytearray(stride)
    rows = []
    for y in range(height):
        start = y * (stride + 1)
        method = raw[start]
        row = bytearray(raw[start + 1:start + 1 + stride])
        assert 0 <= method <= 4, "Unknown PNG filter"
        for x in range(stride):
            left = row[x - 4] if x >= 4 else 0
            above = previous[x]
            upper_left = previous[x - 4] if x >= 4 else 0
            if method == 1:
                row[x] = (row[x] + left) & 255
            elif method == 2:
                row[x] = (row[x] + above) & 255
            elif method == 3:
                row[x] = (row[x] + (left + above) // 2) & 255
            elif method == 4:
                estimate = left + above - upper_left
                predictor = min((left, above, upper_left), key=lambda value: abs(estimate - value))
                row[x] = (row[x] + predictor) & 255
        rows.append(row)
        previous = row
    return width, height, rows


def chunk(kind, payload):
    return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", zlib.crc32(kind + payload))


def main():
    width, height, rows = read_rgba(SOURCE)
    rgb = bytearray()
    for y, row in enumerate(rows):
        rgb.append(0)  # Unfiltered scanline.
        for x in range(width):
            r, g, b, alpha = row[x * 4:x * 4 + 4]
            # Keep the existing white glyphs; discard the textured tile and stray edge pixels.
            coverage = min(1, max(0, (min(r, g, b) - 190) / 60)) * alpha / 255
            if not (width * .1 < x < width * .9 and height * .1 < y < height * .9):
                coverage = 0
            rgb.extend(round(channel + (255 - channel) * coverage) for channel in GREEN)
    # RGB (color type 2), with neither an alpha channel nor a transparency chunk.
    output = b"\x89PNG\r\n\x1a\n"
    output += chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
    output += chunk(b"sRGB", b"\x00")
    output += chunk(b"IDAT", zlib.compress(rgb, 9)) + chunk(b"IEND", b"")
    MASTER.write_bytes(output)
    for size in SIZES:
        destination = ROOT / f"extension/icons/icon-{size}.png"
        subprocess.run(["sips", "--resampleHeightWidth", str(size), str(size), str(MASTER), "--out", str(destination)], check=True, stdout=subprocess.DEVNULL)
    print(f"Built {len(SIZES)} opaque icons and {MASTER.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
