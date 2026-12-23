#!/bin/sh
set -eu
cd "$(dirname "$0")"
WASM_TEST_ROMS=1 ./build_emscripten.sh
# Emscripten's preloaded filesystem uses a sibling .data file. Run from
# dist-test, not from the source root with its historical generated files.
cd dist-test

echo 'Model B: two million cycles with normal ROMs'
node beebjit.js -headless -mode interp -fast -accurate \
    -cycles 2000000 -expect fffffffe

echo 'Master: two million cycles with normal ROMs'
node beebjit.js -headless -mode interp -fast -accurate -master \
    -cycles 2000000 -expect fffffffe

echo 'Upstream CPU / memory test ROM'
node beebjit.js -headless -mode interp -fast -accurate \
    -os test.rom -swram f -test-map -cycles 100000000 -expect 434241

echo 'Upstream timing test ROM'
node beebjit.js -headless -mode interp -fast -accurate \
    -os timing.rom -test-map -cycles 100000000 -expect 434241

echo 'Upstream Master test ROM'
node beebjit.js -headless -mode interp -fast -accurate \
    -master -os master.rom -test-map -cycles 100000000 -expect 434241

echo 'All WASM headless tests passed.'
