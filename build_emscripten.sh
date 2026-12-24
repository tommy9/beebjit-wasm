#!/bin/sh
set -eu

# Resolve paths independently of the caller's working directory.
cd "$(dirname "$0")"
source_dir=$(pwd -P)
requested_cache="${EM_CACHE:-}"
if ! command -v emcc >/dev/null 2>&1; then
    EMSDK_DIR="${EMSDK_DIR:-$HOME/Downloads/emsdk}"
    if [ ! -r "$EMSDK_DIR/emsdk_env.sh" ]; then
        echo "Set EMSDK_DIR or activate Emscripten before building." >&2
        exit 1
    fi
    # emsdk_env.sh locates itself using Bash/Zsh-specific facilities; Dash
    # (Ubuntu /bin/sh) can only locate it when sourced in the SDK directory.
    # Source in that directory, then return to the source tree. Do not hide
    # an activation failure behind a later "emcc: not found" error.
    cd "$EMSDK_DIR"
    set +u
    . ./emsdk_env.sh
    set -u
    cd "$source_dir"
fi
if ! command -v emcc >/dev/null 2>&1; then
    echo "Emscripten activation failed: emcc is not on PATH." >&2
    exit 1
fi

if [ -n "$requested_cache" ]; then
    export EM_CACHE="$requested_cache"
fi

# Keep compiler cache writes in this checkout (useful in restricted workspaces).
# Seed it with already-installed SDL/system libraries when available.
if [ -z "${EM_CACHE:-}" ]; then
    version=$(emcc -dumpversion)
    EM_CACHE="$PWD/.cache/emscripten-$version"
    export EM_CACHE
    if [ ! -d "$EM_CACHE" ]; then
        mkdir -p "$(dirname "$EM_CACHE")"
        sdk_cache="$(dirname "$(command -v emcc)")/cache"
        if [ -d "$sdk_cache" ]; then
            cp -R "$sdk_cache" "$EM_CACHE"
        else
            mkdir -p "$EM_CACHE"
        fi
    fi
fi

# An optional separate build contains the upstream-generated regression ROMs.
# Keep it separate from the normal browser distribution.
output=dist
# The SDL and profiling builds are local diagnostics. The API release
# is stripped by default; opt into symbols only for local debugging.
debug_flag=-g
set --
if [ "${WASM_TEST_ROMS:-0}" = 1 ]; then
    output=dist-test
    test_dir="$PWD/.cache/test-roms"
    mkdir -p "$test_dir"
    # Import-free test module running exactly the shared C value analysis.
    emcc -O2 -DNDEBUG --no-entry -s STANDALONE_WASM=1 \
        -s 'EXPORTED_FUNCTIONS=["_defs_6502_init","_wasm_jit_analyze","_wasm_jit_analyze_region","_malloc"]' \
        defs_6502.c wasm_jit_values.c -o "$test_dir/wasm_jit_values.wasm"
    for name in test timing master; do
        "${CC:-cc}" -O2 -o "$test_dir/make_${name}_rom" \
            "make_${name}_rom.c" util.c os_thread_posix.c defs_6502.c emit_6502.c test_helper.c
        (cd "$test_dir" && rm -f "$name.rom" && "./make_${name}_rom")
        set -- "$@" --preload-file "$test_dir/$name.rom@/$name.rom"
    done
    python3 make_wasm_jit_test_rom.py "$test_dir/wasmjit.rom"
    for name in wasmjit wasmjit_bank_os wasmjit_bank_c wasmjit_bank_d wasmjit_loops wasmjit_region_os wasmjit_adaptive_os wasmjit_cyclic_os wasmjit_cyclic_c wasmjit_cyclic_d wasmjit_bridge_nmos wasmjit_bridge_cmos wasmjit_prefix_os wasmjit_prefix_c wasmjit_prefix_d wasmjit_swram_os; do
        set -- "$@" --preload-file "$test_dir/$name.rom@/$name.rom"
    done
    python3 make_wasm_jit_benchmark_replay.py "$test_dir/clocksp.cap"
    set -- "$@" --preload-file "$test_dir/clocksp.cap@/clocksp.cap"
    # CLOCKSP completes after roughly 100M cycles, then waits at the
    # prompt. Re-run it periodically for a warmed-up computation profile.
    WASM_REPLAY_REPEAT=16 WASM_REPLAY_GAP=103000000 \
        python3 make_wasm_jit_benchmark_replay.py "$test_dir/clocksp_repeat.cap"
    set -- "$@" --preload-file "$test_dir/clocksp_repeat.cap@/clocksp_repeat.cap"
    python3 make_wasm_jit_benchmark_replay.py "$test_dir/mandle.cap" 'CH."MANDLE"'
    set -- "$@" --preload-file "$test_dir/mandle.cap@/mandle.cap"
    python3 make_wasm_jit_benchmark_replay.py "$test_dir/pi.cap" 'CH."PI2100"' '@7' '1000'
    set -- "$@" --preload-file "$test_dir/pi.cap@/pi.cap"
    # A fixed CPU-only benchmark: 2^24 iterations, 16 NOPs per iteration.
    "${CC:-cc}" -O2 -o "$test_dir/make_perf_rom" \
        make_perf_rom.c util.c os_thread_posix.c defs_6502.c emit_6502.c test_helper.c
    (cd "$test_dir" && rm -f perf.rom && ./make_perf_rom -f \
        ea ea ea ea ea ea ea ea ea ea ea ea ea ea ea ea)
    set -- "$@" --preload-file "$test_dir/perf.rom@/perf.rom"
fi
# Counters are compiled away entirely in ordinary builds. Keep the
# instrumented emulator separate, with optional test ROMs/replays.
if [ "${WASM_DISPATCH_PROFILE:-0}" = 1 ]; then
    output=dist-profile
    set -- "$@" -DWASM_DISPATCH_PROFILE
fi
if [ "${WASM_API:-0}" = 1 ]; then
    if [ "$output" != dist ]; then
        echo "WASM_API requires a normal (non-profile, non-test-ROM) build" >&2
        exit 1
    fi
    output=dist-api
    debug_flag=-g0
    if [ "${WASM_DEBUG:-0}" = 1 ]; then debug_flag=-g; fi
    entry=web_emulator.c
    set -- "$@" -DBEEBJIT_WEB_API --no-entry -s MODULARIZE=1 \
        -s EXPORT_ES6=1 -s ENVIRONMENT=web,node -s WASM_BIGINT=1 \
        -s 'EXPORTED_FUNCTIONS=["_malloc","_free","_web_abi_version","_web_set_fast_clock","_web_advance_wall_clock","_web_display","_web_audio_capture","_web_audio_read","_web_frame_sequence","_web_frame_cycles","_web_frame_width","_web_frame_height","_web_frame_data","_web_key","_web_release_keys","_web_drive_spinning","_web_mount_ssd","_web_eject_ssd","_web_disc_size","_web_export_ssd","_web_reset_autoboot","_web_rom_name","_web_create","_web_destroy","_web_reset","_web_run","_web_cycles","_web_read","_web_read_view","_web_video_state","_web_screen_read","_web_write","_web_registers","_web_restore_legacy","_web_basic_supported","_web_basic_ready","_web_basic_install","_web_jit_cycles","_web_allocated_bytes","_wasm_jit_analyze","_wasm_jit_analyze_region"]' \
        -s 'EXPORTED_RUNTIME_METHODS=["UTF8ToString","HEAPU8"]' \
        -o "$output/beebjit.mjs"
    if [ "${WASM_API_ASSERTIONS:-0}" = 1 ]; then
        set -- "$@" -UNDEBUG -s ASSERTIONS=1
    fi
else
    entry=main.c
    set -- "$@" -o "$output/beebjit.html" --shell-file shell.html -s USE_SDL=2 \
        -s 'EXPORTED_FUNCTIONS=["_main","_wasm_jit_analyze","_wasm_jit_analyze_region"]' \
        -s "EXPORTED_RUNTIME_METHODS=['ccall','cwrap']" \
        --preload-file roms --preload-file test
fi
mkdir -p "$output"

emcc -Wall -Wextra \
    -Wno-unknown-warning-option -Wno-address-of-packed-member -Wno-unused-parameter \
    -O2 -DNDEBUG \
    --js-library wasm_jit.js wasm_jit.c wasm_jit_values.c \
    -s ALLOW_MEMORY_GROWTH=1 \
    -s ALLOW_TABLE_GROWTH=1 \
    -s FORCE_FILESYSTEM=1 \
    -s ASSERTIONS=0 \
    "$debug_flag" \
    "$@" \
    asm/asm_abi.c asm/asm_tables.c asm/asm_util.c \
    asm/asm_common.c asm/asm_common.S \
    asm/asm_inturbo.c asm/asm_inturbo.S \
    asm/asm_jit.c asm/asm_jit.S \
    os.c \
    "$entry" config.c bbc.c defs_6502.c state.c video.c via.c \
    emit_6502.c interp.c inturbo.c state_6502.c sound.c timing.c \
    jit_compiler.c jit_metadata.c cpu_driver.c \
    jit_optimizer.c jit_opcode.c keyboard.c \
    teletext.c render.c mc6850.c serial_ula.c \
    log.c test.c adc.c cmos.c joystick.c \
    tape.c tape_csw.c tape_uef.c \
    intel_fdc.c wd_fdc.c \
    disc_drive.c disc.c ibm_disc_format.c disc_tool.c \
    disc_fsd.c disc_hfe.c disc_ssd.c disc_adl.c \
    disc_rfi.c disc_kryo.c disc_scp.c disc_dfi.c \
    debug.c expression.c jit.c \
    util.c util_string.c util_container.c util_compress.c

if [ "${WASM_API:-0}" = 1 ]; then
    cp LICENSE LICENSE.GPL-3.0 COPYING CREDITS LICENSE.miniz "$output/"
    mkdir -p "$output/licenses"
    sdk_dir=$(dirname "$(command -v emcc)")
    cp "$sdk_dir/LICENSE" "$output/licenses/Emscripten.txt"
    # Runtime libraries linked by Emscripten may contain separately licensed code.
    cp "$sdk_dir/system/lib/libc/musl/COPYRIGHT" "$output/licenses/musl.txt"
    cp "$sdk_dir/system/lib/compiler-rt/LICENSE.TXT" "$output/licenses/compiler-rt.txt"
    for lib in libcxx libcxxabi libunwind llvm-libc; do
        if [ -f "$sdk_dir/system/lib/$lib/LICENSE.TXT" ]; then
            cp "$sdk_dir/system/lib/$lib/LICENSE.TXT" "$output/licenses/$lib.txt"
        fi
    done
    if [ -f "$sdk_dir/system/lib/mimalloc/LICENSE" ]; then
        cp "$sdk_dir/system/lib/mimalloc/LICENSE" "$output/licenses/mimalloc.txt"
    fi
    cp web-emulator.mjs "$output/emulator.mjs"
    cp web-emulator.d.ts "$output/emulator.d.ts"
    cp web-emulator.d.ts "$output/emulator.d.mts"
    mkdir -p "$output/roms/mos3.20"
    for name in os12.rom basic.rom DFS-0.9.rom gxr.rom; do
        cp "roms/$name" "$output/roms/$name"
    done
    cp roms/mos3.20/*.rom "$output/roms/mos3.20/"
    cp roms/README "$output/roms/README"
    cp roms/mos3.20/README "$output/roms/mos3.20/README"
    cp web-api-smoke.html "$output/smoke.html"
    cp web-standalone.html "$output/index.html"
    cp web-browser.mjs "$output/browser.mjs"
    cp web-browser.d.ts "$output/browser.d.ts"
    cp web-browser.d.ts "$output/browser.d.mts"
    cp web-standalone.mjs "$output/standalone.mjs"
    cp web-standalone.css "$output/standalone.css"
    touch "$output/.nojekyll"
    printf '{"emscripten":"%s"}\n' "$(emcc -dumpversion)" > "$output/BUILD-INFO.json"
    python3 - "$output" <<'PY_API_ID'
import hashlib
import sys
from pathlib import Path
output = Path(sys.argv[1])
digest = hashlib.sha256()
for path in sorted([output / name for name in ("beebjit.mjs", "beebjit.wasm",
                    "emulator.mjs", "index.html", "smoke.html", "browser.mjs",
                    "standalone.mjs", "standalone.css")] + list((output / "roms").rglob("*.rom"))):
    digest.update(path.read_bytes())
build_id = digest.hexdigest()[:16]
for name in ("emulator.mjs", "index.html", "smoke.html", "standalone.mjs"):
    path = output / name
    path.write_text(path.read_text().replace("__BEEBJIT_API_BUILD__", build_id))
print(f"Embedding build: {output} ({build_id}, static files)")
PY_API_ID
    exit 0
fi

# Cache-bust assets as a unit, so the browser cannot mix a new shell and
# old JavaScript/WASM after a rebuild. Node still uses the plain filenames.
python3 - "$output" <<'PY_BUILD_ID'
import hashlib
import sys
from pathlib import Path

output = Path(sys.argv[1])
hash_ = hashlib.sha256()
for name in ('beebjit.js', 'beebjit.wasm', 'beebjit.data'):
    hash_.update((output / name).read_bytes())
build_id = hash_.hexdigest()[:16]
html = output / 'beebjit.html'
source = html.read_text()
assert '__BEEBJIT_BUILD_ID__' in source and 'src="beebjit.js"' in source
html.write_text(source.replace('__BEEBJIT_BUILD_ID__', build_id)
                      .replace('src="beebjit.js"',
                               f'src="beebjit.js?build={build_id}"'))
print(f'Browser build: {build_id}')
PY_BUILD_ID
