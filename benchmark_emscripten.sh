#!/bin/sh
set -eu
cd "$(dirname "$0")"
# Build the same test-package used by test_emscripten.sh. The timed region in
# main.c excludes Emscripten startup, downloading ROMs and emulator setup.
WASM_TEST_ROMS=1 ./build_emscripten.sh
cd dist-test
for run in 1 2 3; do
    echo "WASM CPU benchmark $run/3"
    node beebjit.js -headless -mode interp -fast -accurate \
        -os perf.rom -test-map -cycles 1000000000 -expect 434241
done
