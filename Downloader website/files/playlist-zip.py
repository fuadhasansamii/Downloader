import json
import sys
from pathlib import Path
from zipfile import ZIP_STORED, ZipFile


class ArchiveOutput:
    # Some Windows pipes report a position. ZIP must use data descriptors on stdout.
    def write(self, data):
        return sys.stdout.buffer.write(data)

    def flush(self):
        sys.stdout.buffer.flush()


names = json.load(sys.stdin.buffer)
with ZipFile(ArchiveOutput(), "w", compression=ZIP_STORED, allowZip64=True) as archive:
    for name in names:
        archive.write(Path(name), arcname=name)
