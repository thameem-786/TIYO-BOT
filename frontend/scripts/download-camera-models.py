#!/usr/bin/env python3
"""Copy or download the local face-detection and facial-expression weights.

Run after npm install. Model files are kept in frontend/public/models and are
served by Vite locally; the browser does not call a remote inference API.
"""
from pathlib import Path
import json
import shutil
import sys
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
DEST = ROOT / 'public' / 'models'
PKG_MODELS = ROOT / 'node_modules' / '@vladmandic' / 'face-api' / 'model'
BASE = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api/model/'
MANIFESTS = (
    'tiny_face_detector_model-weights_manifest.json',
    'face_expression_model-weights_manifest.json',
)


def fetch(url: str, target: Path) -> None:
    request = urllib.request.Request(url, headers={'User-Agent': 'TIYO-Bot-setup/1.0'})
    with urllib.request.urlopen(request, timeout=60) as response, target.open('wb') as output:
        shutil.copyfileobj(response, output)


def main() -> int:
    DEST.mkdir(parents=True, exist_ok=True)
    for filename in MANIFESTS:
        target_manifest = DEST / filename
        bundled_manifest = PKG_MODELS / filename
        if bundled_manifest.exists():
            shutil.copy2(bundled_manifest, target_manifest)
        elif not target_manifest.exists():
            print(f'Downloading {filename}…')
            fetch(BASE + filename, target_manifest)
        manifest = json.loads(target_manifest.read_text(encoding='utf-8'))
        shard_names = [shard for group in manifest for shard in group.get('paths', [])]
        for shard in shard_names:
            target = DEST / shard
            target.parent.mkdir(parents=True, exist_ok=True)
            bundled = PKG_MODELS / shard
            if bundled.exists():
                shutil.copy2(bundled, target)
            elif not target.exists():
                print(f'Downloading {shard}…')
                fetch(BASE + shard, target)
    print(f'Camera models installed in: {DEST}')
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception as error:
        print(f'Camera model setup failed: {error}', file=sys.stderr)
        print('Check internet access, then run this script again.', file=sys.stderr)
        raise SystemExit(1)
