#!/usr/bin/env python3
"""Rebuilds tiled-rotated.heic: a synthetic iPhone-shaped HEIC.

An 18-tile grid of 512x512 HEVC tiles (6x3), cropped to 3000x1500 and marked with
irot (270 degrees counter-clockwise), like an iPhone portrait photo. Requires magick and heif-enc.
Stored layout (before rotation): red top-left, green top-right, blue bottom-left, yellow
bottom-right on beige, so tests can check both completeness and orientation.
"""
import os, struct, subprocess, sys, tempfile

# Usage: make-tiled-heic.py [out [width height [angle]]]. With a size, the grid is as many 512 tiles as it takes (an iPhone's layout).
TILE, COLS, ROWS, WIDTH, HEIGHT, ANGLE = 512, 6, 3, 3000, 1500, 3
out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), 'tiled-rotated.heic')
if len(sys.argv) > 3:
    WIDTH, HEIGHT, ANGLE = int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]) if len(sys.argv) > 4 else 0
    COLS, ROWS = -(-WIDTH // TILE), -(-HEIGHT // TILE)

def box(kind, payload): return struct.pack('>I4s', 8 + len(payload), kind) + payload
def full(kind, payload, version=0, flags=0): return box(kind, struct.pack('>I', version << 24 | flags) + payload)

def find_box(data, kind):
    index = data.index(kind) - 4
    return data[index:index + struct.unpack('>I', data[index:index + 4])[0]]

def primary_item(data):
    iloc = find_box(data, b'iloc')
    version = iloc[8]
    offset_size, length_size = iloc[12] >> 4, iloc[12] & 15
    base_size = iloc[13] >> 4
    position = 14
    if version < 2: count = struct.unpack('>H', iloc[position:position + 2])[0]; position += 2
    else: count = struct.unpack('>I', iloc[position:position + 4])[0]; position += 4
    primary = struct.unpack('>H', find_box(data, b'pitm')[12:14])[0]
    for _ in range(count):
        item = struct.unpack('>H', iloc[position:position + 2])[0]; position += 2
        if version in (1, 2): position += 2
        position += 2
        base = int.from_bytes(iloc[position:position + base_size], 'big'); position += base_size
        extents = struct.unpack('>H', iloc[position:position + 2])[0]; position += 2
        extent = None
        for _ in range(extents):
            offset = int.from_bytes(iloc[position:position + offset_size], 'big'); position += offset_size
            length = int.from_bytes(iloc[position:position + length_size], 'big'); position += length_size
            extent = (base + offset, length)
        if item == primary: return data[extent[0]:extent[0] + extent[1]]
    raise SystemExit('no primary item')

workdir = tempfile.mkdtemp()
source = os.path.join(workdir, 'source.png')
subprocess.run(['magick', '-size', f'{COLS * TILE}x{ROWS * TILE}', 'xc:#e8dcc8',
                '-fill', 'red', '-draw', 'rectangle 0,0 1000,700',
                '-fill', '#00c000', '-draw', f'rectangle {WIDTH - 1000},0 {WIDTH},700',
                '-fill', 'blue', '-draw', f'rectangle 0,{HEIGHT - 700} 1000,{HEIGHT}',
                '-fill', 'yellow', '-draw', f'rectangle {WIDTH - 1000},{HEIGHT - 700} {WIDTH},{HEIGHT}',
                source], check=True)
tiles, hvcc = [], None
for row in range(ROWS):
    for col in range(COLS):
        tile_png = os.path.join(workdir, f'tile-{row}-{col}.png'); tile_heic = tile_png + '.heic'
        subprocess.run(['magick', source, '-crop', f'{TILE}x{TILE}+{col * TILE}+{row * TILE}', '+repage', tile_png], check=True)
        subprocess.run(['heif-enc', '-q', '40', tile_png, '-o', tile_heic], check=True, capture_output=True)
        data = open(tile_heic, 'rb').read()
        hvcc = hvcc or find_box(data, b'hvcC')
        assert find_box(data, b'hvcC') == hvcc, 'tiles must share parameter sets'
        tiles.append(primary_item(data))

count = len(tiles); grid_id = count + 1
payloads = tiles + [struct.pack('>BBBBHH', 0, 0, ROWS - 1, COLS - 1, WIDTH, HEIGHT)]
ispe = lambda w, h: full(b'ispe', struct.pack('>II', w, h))
infe = lambda item_id, kind, hidden: full(b'infe', struct.pack('>HH4sB', item_id, 0, kind, 0), 2, 1 if hidden else 0)

iinf = full(b'iinf', struct.pack('>H', count + 1) + b''.join(infe(i + 1, b'hvc1', True) for i in range(count)) + infe(grid_id, b'grid', False))
iref = full(b'iref', box(b'dimg', struct.pack('>HH', grid_id, count) + b''.join(struct.pack('>H', i + 1) for i in range(count))))
ipco = box(b'ipco', hvcc + ispe(TILE, TILE) + ispe(WIDTH, HEIGHT) + box(b'irot', bytes([ANGLE])))
ipma = full(b'ipma', struct.pack('>I', count + 1)
            + b''.join(struct.pack('>HBBB', i + 1, 2, 0x81, 2) for i in range(count))
            + struct.pack('>HBBB', grid_id, 2, 3, 0x84))
iprp = box(b'iprp', ipco + ipma)
hdlr = full(b'hdlr', struct.pack('>I4s12x', 0, b'pict') + b'\0')
pitm = full(b'pitm', struct.pack('>H', grid_id))

def iloc(mdat_start):
    entries, cursor = b'', mdat_start
    for index, payload in enumerate(payloads):
        entries += struct.pack('>HHHII', index + 1, 0, 1, cursor, len(payload)); cursor += len(payload)
    return full(b'iloc', struct.pack('>BBH', 0x44, 0, len(payloads)) + entries)

ftyp = box(b'ftyp', b'heic' + struct.pack('>I', 0) + b'mif1heic')
meta_size = 12 + len(hdlr + pitm + iloc(0) + iinf + iref + iprp)
meta = full(b'meta', hdlr + pitm + iloc(len(ftyp) + meta_size + 8) + iinf + iref + iprp)
assert len(meta) == meta_size
open(out, 'wb').write(ftyp + meta + box(b'mdat', b''.join(payloads)))
print(out, os.path.getsize(out))
