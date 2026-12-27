#!/usr/bin/env python3
"""Build one immutable, allowlisted static/npm release from a clean commit."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist-api"
OUT = ROOT / "release"
STAGE = OUT / "package"
VERSION = "0.1.1"
REPOSITORY = "https://github.com/tommy9/beebjit-wasm"
FILES = (
    "beebjit.mjs", "beebjit.wasm", "emulator.mjs", "emulator.d.mts",
    "emulator.d.ts", "browser.mjs", "browser.d.mts", "browser.d.ts",
    "index.html", "standalone.css", "standalone.mjs", "smoke.html",
    ".nojekyll", "BUILD-INFO.json", "LICENSE", "LICENSE.GPL-3.0", "COPYING", "CREDITS",
    "LICENSE.miniz",
)
ROM_FILES = (
    "os12.rom", "basic.rom", "DFS-0.9.rom", "gxr.rom",
    "mos3.20/adfs.rom", "mos3.20/basic4.rom", "mos3.20/dfs.rom",
    "mos3.20/edit.rom", "mos3.20/mos.rom", "mos3.20/terminal.rom",
    "mos3.20/view.rom", "mos3.20/viewsht.rom",
)
def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--include-roms", action="store_true",
                        help="Only use if those ROMs may be redistributed.")
    parser.add_argument("--version", default=VERSION, help="Release version (X.Y.Z)")
    args = parser.parse_args()
    version = args.version
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version):
        parser.error("Expected a numeric X.Y.Z version without a v prefix")
    if git("status", "--porcelain"):
        raise SystemExit("Commit source changes before building a release.")
    commit = git("rev-parse", "HEAD")
    env = dict(os.environ, WASM_API="1", WASM_DEBUG="0", WASM_API_ASSERTIONS="0",
               WASM_TEST_ROMS="0", WASM_DISPATCH_PROFILE="0")
    subprocess.run(["./build_emscripten.sh"], cwd=ROOT, env=env, check=True)
    if git("rev-parse", "HEAD") != commit or git("status", "--porcelain"):
        raise SystemExit("Source changed during build.")
    # Fail closed on known host path leaks. /home/web_user is the synthetic
    # Emscripten virtual filesystem default, not a compiler host path.
    for name in ("beebjit.wasm", "beebjit.mjs"):
        data = (DIST / name).read_bytes()
        if re.search(rb"/Users/[^/\s\x00]+/|/home/(?!web_user(?:/|[\x00\s\"']))[^/\s\x00]+/", data):
            raise SystemExit(f"Unexpected host path in {name}; refusing to package.")
    if STAGE.exists():
        shutil.rmtree(STAGE)
    STAGE.mkdir(parents=True)
    for name in FILES:
        shutil.copy2(DIST / name, STAGE / name)
    shutil.copytree(DIST / "licenses", STAGE / "licenses")
    for name in ("README.md", "RELEASING.md", "EMULATOR-API.md"):
        shutil.copy2(ROOT / name, STAGE / name)
    roms = STAGE / "roms"
    (roms / "mos3.20").mkdir(parents=True)
    for name in ("README", "mos3.20/README"):
        shutil.copy2(DIST / "roms" / name, roms / name)
    if args.include_roms:
        for name in ROM_FILES:
            shutil.copy2(DIST / "roms" / name, roms / name)
    (STAGE / "ROM-LAYOUT.txt").write_text(
        ("ROMs included by explicit packaging request. Verify redistribution rights.\n"
         if args.include_roms else
         "ROMs are not included. Supply your own authorized ROM images in these paths.\n")
        + "\n".join("roms/" + name for name in ROM_FILES) + "\n"
    )
    manifest = {
        "name": "beebjit-wasm", "version": version, "type": "module",
        "description": "BeebJIT WebAssembly emulator and reusable browser API",
        "license": "GPL-3.0-only", "repository": {"type": "git", "url": REPOSITORY + ".git"},
        "homepage": REPOSITORY, "main": "./emulator.mjs", "types": "./emulator.d.mts",
        "exports": {
            ".": {"types": "./emulator.d.mts", "import": "./emulator.mjs"},
            "./browser": {"types": "./browser.d.mts", "import": "./browser.mjs"},
            "./package.json": "./package.json",
        },
    }
    (STAGE / "package.json").write_text(json.dumps(manifest, indent=2) + "\n")
    source = {"version": version, "commit": commit, "source": f"{REPOSITORY}/tree/{commit}",
              "build": "WASM_API=1 WASM_DEBUG=0 ./build_emscripten.sh",
              "emscripten": json.loads((DIST / "BUILD-INFO.json").read_text())["emscripten"], "romsIncluded": args.include_roms}
    (STAGE / "SOURCE.json").write_text(json.dumps(source, indent=2) + "\n")
    # Exact source reference in the served page, not just a moving branch.
    index = STAGE / "index.html"
    index.write_text(index.read_text().replace(f'href="{REPOSITORY}"', f'href="{source["source"]}"'))
    files = sorted(p for p in STAGE.rglob("*") if p.is_file())
    (STAGE / "SHA256SUMS").write_text("".join(
        hashlib.sha256(p.read_bytes()).hexdigest() + "  " + p.relative_to(STAGE).as_posix() + "\n"
        for p in files))
    # Use distinct output filenames so a ROM-included pack can't be confused
    # with the default ROM-free release. npm retains the same package identity.
    suffix = "-with-roms" if args.include_roms else ""
    target = OUT / f"beebjit-wasm-{version}{suffix}.tgz"
    with tempfile.TemporaryDirectory(dir=OUT) as tmp:
        npm_env = dict(os.environ, npm_config_cache=str(OUT / ".npm-cache"))
        result = subprocess.check_output(
            ["npm", "pack", str(STAGE), "--ignore-scripts", "--offline",
             "--pack-destination", tmp, "--json"], cwd=ROOT, env=npm_env, text=True)
        filename = json.loads(result)[0]["filename"]
        (Path(tmp) / filename).replace(target)
    archive = OUT / f"beebjit-wasm-{version}{suffix}-static.zip"
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as z:
        for p in sorted(STAGE.rglob("*")):
            if p.is_file():
                z.write(p, p.relative_to(STAGE).as_posix())
    print(f"Built {target.name} and {archive.name} from {commit}.")
    print("ROMs included:", args.include_roms)

if __name__ == "__main__":
    main()
