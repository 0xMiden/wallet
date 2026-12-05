"""Read the single designated JSON member in memory. Never extract files to the runner."""

import io
import json
import stat
import sys
import zipfile


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("Duplicate report field")
    return fields


maximum = 512 * 1024
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read(maximum + 65537))) as archive:
    (entry,) = archive.infolist()
    if (
        entry.orig_filename != "wallet-e2e-report-v1.json"
        or entry.is_dir()
        or stat.S_IFMT(entry.external_attr >> 16) not in (0, stat.S_IFREG)
        or entry.flag_bits & 1
        or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
        or not 0 < entry.file_size <= maximum
    ):
        raise ValueError("Invalid report entry")
    with archive.open(entry) as stream:
        content = stream.read(maximum + 1)
    if len(content) != entry.file_size:
        raise ValueError("Invalid report size")
    json.loads(content.decode("utf-8"), object_pairs_hook=unique_fields)
    sys.stdout.buffer.write(content)
