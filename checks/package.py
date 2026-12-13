#!/usr/bin/env python3
"""Run from the unpacked kit. No dependencies beyond Python 3. Not required to run OCR."""
import sys
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

base = Path(__file__).resolve().parent.parent
name = 'Intranet-OCR-1.2.0'
mode = sys.argv[1] if len(sys.argv) > 1 else 'full'
out = Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else base.parent
if mode not in {'full', 'app', 'models', 'server'} or out == base or base in out.parents:
    raise SystemExit('Usage: python checks/package.py [full|app|models|server] [output-dir-outside-kit]')
out.mkdir(parents=True, exist_ok=True)
suffix = {'full': '', 'app': '-01-App', 'models': '-02-Models', 'server': '-03-Server'}[mode]
models = {'app/vendor/model/det.onnx', 'app/vendor/model/rec.onnx'}
manifest = base / 'SHA256SUMS.txt'
files = {line.split('  ', 1)[1] for line in manifest.read_text(encoding='utf-8').splitlines()}
files.add('SHA256SUMS.txt')
if mode == 'full':
    pick = files
elif mode == 'app':
    pick = files - models - {f for f in files if f.startswith('server/')}
elif mode == 'models':
    pick = models & files
else:
    pick = {f for f in files if f.startswith('server/')}
with ZipFile(out / f'{name}{suffix}.zip', 'w') as z:
    for path in sorted(pick):
        entry = ZipInfo(f'{name}/{path}', (2026, 12, 12, 0, 0, 0))
        entry.create_system = 3
        entry.external_attr = 0o100644 << 16
        z.writestr(entry, (base / path).read_bytes(), compress_type=ZIP_DEFLATED, compresslevel=6)
