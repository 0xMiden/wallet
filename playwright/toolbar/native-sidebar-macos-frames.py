"""Measure an unscaled hosted-macOS recording using its actual presentation timestamps."""

import json
import subprocess
import sys
from collections import Counter

WIDTH, HEIGHT = 444, 570
ORIGIN_X, ORIGIN_Y = 580, 116
RIGHT_START, RIGHT_END = 416, 440


def pixel(image, x, y):
    i = (y * WIDTH + x) * 3
    return image[i:i + 3]


def contrast(a, b):
    return max(abs(x - y) for x, y in zip(a, b))


def badge(image):
    for x in range(WIDTH):
        for y in range(12, 30):
            r, g, b = pixel(image, x, y)
            if r > 160 and r - g > 32 and g - b > 22:
                return x
    return None


def right_edge(image):
    return tuple(tuple(pixel(image, x, y) for y in range(50, 530, 12)) for x in range(RIGHT_START, RIGHT_END))


def changed_columns(base, edge):
    return [new for old, new in zip(base, edge) if sum(contrast(a, b) > 25 for a, b in zip(old, new)) >= 10]


def edge_content(columns):
    return any(sum(contrast(a, b) > 20 for a, b in zip(col, col[1:])) >= 3 for col in columns)


def body_content(image, start):
    edges = 0
    for y in range(43, 540, 3):
        for x in range(start + 2, RIGHT_START):
            if contrast(pixel(image, x, y), pixel(image, x + 2, y)) > 25:
                edges += 1
                if edges == 32:
                    return True
    return False


def document_background(image):
    samples = [(y, tuple(pixel(image, RIGHT_START, y))) for y in range(50, 530, 12)]
    buckets = [tuple(channel // 8 for channel in rgb) for _, rgb in samples]
    dominant = Counter(buckets).most_common(1)[0][0]
    y, rgb = samples[buckets.index(dominant)]
    return {'x': RIGHT_START, 'y': y, 'rgb': rgb}


def analyze(video):
    metadata = json.loads(subprocess.check_output([
        'ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_streams', '-show_frames',
        '-show_entries', 'stream=width,height:frame=best_effort_timestamp_time', '-of', 'json', video
    ]))
    assert (metadata['streams'][0]['width'], metadata['streams'][0]['height']) == (1024, 768)
    time = [float(frame['best_effort_timestamp_time']) for frame in metadata['frames']]
    with subprocess.Popen([
        'ffmpeg', '-v', 'error', '-threads', '1', '-filter_threads', '1', '-i', video,
        '-vf', f'crop={WIDTH}:{HEIGHT}:{ORIGIN_X}:{ORIGIN_Y}', '-fps_mode', 'passthrough',
        '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'
    ], stdout=subprocess.PIPE) as pipe:
        frames = []
        while image := pipe.stdout.read(WIDTH * HEIGHT * 3):
            assert len(image) == WIDTH * HEIGHT * 3
            x = badge(image)
            body = x is not None and body_content(image, x)
            frames.append((x, right_edge(image), body, document_background(image) if body else None))
        assert pipe.wait() == 0
    assert len(frames) == len(time)
    if not frames[0][2] or not frames[-1][2]:
        raise ValueError('Need real visible panel content at both ends of the recording')
    closed = next(i for i, (x, _, _, _) in enumerate(frames) if x is None)
    first_badge = next(i for i in range(closed, len(frames)) if frames[i][0] is not None)
    if time[first_badge] - time[closed] < .2:
        raise ValueError('Need a stable closed pane before reopening')
    baseline = frames[(closed + first_badge) // 2][1]
    present = [frame[2] for frame in frames]
    opening = first_badge
    for i in range(first_badge - 1, closed - 1, -1):
        columns = changed_columns(baseline, frames[i][1])
        if not columns:
            break
        opening = i
        present[i] = edge_content(columns)
    for i in range(first_badge, len(frames)):
        x, edge, has_body, _ = frames[i]
        if x is None or x < RIGHT_START:
            break
        present[i] = has_body or edge_content(changed_columns(baseline, edge))
    content = present.index(True, opening)
    document = next(i for i in range(first_badge, len(frames)) if frames[i][3] is not None)
    return {
        'firstDocumentBackground': {'frame': document, **frames[document][3]},
        'firstClosedFrame': closed,
        'firstOpenFrame': opening,
        'firstBadgeFrame': first_badge,
        'firstContentFrame': content,
        'blankFrames': [i for i in range(opening, len(frames)) if not present[i]],
        'estimatedBlankMs': round((time[content] - time[opening]) * 1000, 2),
        'upperBlankMs': round((time[content] - time[opening - 1]) * 1000, 2)
    }


if __name__ == '__main__':
    print(json.dumps(analyze(sys.argv[1])))
