"""Analyze the X11 compositor recording made by the native toolbar test."""

import json
import subprocess
import sys

# The test uses a 1400x1000 Chromium window on a 1600x1100 Xvfb display.
# Preserve the right edge and the Chrome-owned Bread badge above the document.
WIDTH = 332
HEIGHT = 300
FRAME_BYTES = WIDTH * HEIGHT * 3
EDGE_START = 316


def pixel(frame, x, y):
    offset = (y * WIDTH + x) * 3
    return frame[offset:offset + 3]


def contrast(left, right):
    return max(abs(a - b) for a, b in zip(left, right))


def panel_badge(frame):
    for x in range(90, WIDTH):
        for y in range(1, 12):
            red, green, blue = pixel(frame, x, y)
            if red > 160 and red - green > 32 and green - blue > 22:
                return x
    return None


def right_edge(frame):
    return tuple(
        tuple(pixel(frame, x, y) for y in range(25, 275, 10))
        for x in range(EDGE_START, 326)
    )


def changed_columns(baseline, current):
    return [
        new for old, new in zip(baseline, current)
        if sum(contrast(a, b) > 25 for a, b in zip(old, new)) >= 8
    ]


def has_edge_content(columns):
    # The document can already be visible in a narrow strip before the badge appears.
    return any(sum(contrast(a, b) > 20 for a, b in zip(column, column[1:])) >= 3 for column in columns)


def has_body_content(frame, badge):
    # Exclude browser chrome, the right border and low-contrast encoding noise.
    edges = 0
    for y in range(15, 285, 2):
        for x in range(badge + 1, 318):
            if contrast(pixel(frame, x, y), pixel(frame, x + 2, y)) > 20:
                edges += 1
                if edges == 24:
                    return True
    return False


def analyze(video, capture_left=0):
    with subprocess.Popen(
        [
            'ffmpeg', '-nostdin', '-v', 'error', '-threads', '1',
            '-filter_threads', '1', '-i', video, '-vf',
            f'crop=664:900:{760 - capture_left}:96,scale=332:300',
            '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
        ],
        stdout=subprocess.PIPE,
    ) as decoder:
        frames = []
        while frame := decoder.stdout.read(FRAME_BYTES):
            if len(frame) != FRAME_BYTES:
                raise ValueError('Incomplete compositor frame')
            badge = panel_badge(frame)
            frames.append((badge, right_edge(frame), badge is not None and has_body_content(frame, badge)))
        if decoder.wait() != 0:
            raise ValueError('Could not decode native recording')

    if not frames or not frames[0][2] or not frames[-1][2]:
        raise ValueError('Need visible sidebar content before close and after reopen')
    first_closed = next((i for i, (badge, _, _) in enumerate(frames) if badge is None), None)
    if first_closed is None:
        raise ValueError('Native sidebar never closed')
    first_badge = next(i for i in range(first_closed, len(frames)) if frames[i][0] is not None)
    if first_badge - first_closed < 12:
        raise ValueError('Need a stable closed frame before native reopen')
    baseline = frames[(first_closed + first_badge) // 2][1]
    # The pane begins entering at the right edge before its badge becomes visible.
    first_open = first_badge
    content_by_frame = [frame[2] for frame in frames]
    while first_open > first_closed:
        columns = changed_columns(baseline, frames[first_open - 1][1])
        if not columns:
            break
        first_open -= 1
        content_by_frame[first_open] = has_edge_content(columns)
    # The badge can enter while the body is still narrower than the sampling area.
    for index in range(first_badge, len(frames)):
        badge, edge, has_body = frames[index]
        if badge is None or badge < EDGE_START:
            break
        content_by_frame[index] = has_body or has_edge_content(changed_columns(baseline, edge))
    return {
        'firstOpenFrame': first_open,
        'firstBadgeFrame': first_badge,
        'firstContentFrame': content_by_frame.index(True, first_open),
        'blankFrames': [i for i in range(first_open, len(frames)) if not content_by_frame[i]],
    }


if __name__ == '__main__':
    print(json.dumps(analyze(sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 0)))
