"""Locate the pinned Bread icon without enabling renderer accessibility."""

import io
import json
import subprocess

from PIL import Image


windows = subprocess.check_output(
    ['xdotool', 'search', '--onlyvisible', '--class', 'chromium'], timeout=5, text=True
).splitlines()
if not windows:
    raise RuntimeError('Native Chromium window unavailable')

geometry = subprocess.check_output(
    ['xdotool', 'getwindowgeometry', '--shell', windows[0]], timeout=5, text=True
)
box = {}
for line in geometry.splitlines():
    key, _, value = line.partition('=')
    if key in ('X', 'Y', 'WIDTH', 'HEIGHT'):
        box[key] = int(value)

screen = Image.open(io.BytesIO(subprocess.check_output(['import', '-window', 'root', 'png:-'], timeout=5)))
left = box['X'] + (box['WIDTH'] * 83 // 100)
right = min(screen.width, box['X'] + box['WIDTH'] - 30)
top = box['Y'] + 49
bottom = min(screen.height, box['Y'] + 78)
toolbar = screen.convert('RGB').crop((left, top, right, bottom))

points = []
for index, (red, green, blue) in enumerate(toolbar.getdata()):
    if red > 155 and red - green > 30 and green - blue > 20:
        points.append((index % toolbar.width, index // toolbar.width))

if len(points) < 45:
    raise RuntimeError('Pinned Bread icon unavailable')
x, y = zip(*points)
if not (10 <= max(x) - min(x) <= 22 and 10 <= max(y) - min(y) <= 22):
    raise RuntimeError('Pinned Bread icon is ambiguous')
print(json.dumps([left + (min(x) + max(x)) // 2, top + (min(y) + max(y)) // 2]))
