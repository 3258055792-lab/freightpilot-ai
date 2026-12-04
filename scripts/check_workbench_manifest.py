"""Check the byte hashes of the tracked workbench handoff files."""
import hashlib
import json
import os
from pathlib import Path
import subprocess

root = Path(__file__).resolve().parents[1]
workbench = root / "frontend/workbench"
manifest = workbench / "SHA256SUMS.json"
expected = json.loads(manifest.read_text(encoding="utf-8"))
if (root / ".git").exists():
    tracked = subprocess.check_output(["git", "ls-files", "-z", "--", "."], cwd=workbench)
    names = {name for name in tracked.decode().split("\0") if name}
else:
    # Source archives have no Git index. Inventory the extracted files so an
    # omitted entry or an unexpected asset is still reported.
    names = set()
    for folder, dirs, filenames in os.walk(workbench):
        dirs[:] = [name for name in dirs if name not in {"node_modules", "__pycache__", ".git"}]
        for filename in filenames:
            if filename not in {".DS_Store", "Thumbs.db"}:
                names.add((Path(folder) / filename).relative_to(workbench).as_posix())
names.discard(manifest.name)
errors = []
for name in sorted(names | expected.keys()):
    if name not in names:
        errors.append(f"{name}: stale manifest entry")
    elif name not in expected:
        errors.append(f"{name}: missing manifest entry")
    elif not (workbench / name).is_file():
        errors.append(f"{name}: missing file")
    elif hashlib.sha256((workbench / name).read_bytes()).hexdigest() != expected[name]:
        errors.append(f"{name}: SHA-256 mismatch")
if errors:
    raise SystemExit("\n".join(errors))
print(f"Workbench manifest: {len(names)} files verified")
