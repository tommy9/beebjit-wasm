#!/bin/sh
# Run the same accurate workloads in both CPU modes. Compare exact terminal
# cycle count, PC, exit result, regs and visible 64 KiB memory digest.
set -eu
cd "$(dirname "$0")"
if [ "${WASM_SKIP_BUILD:-0}" != 1 ]; then
    WASM_TEST_ROMS=1 ./build_emscripten.sh
fi
node test_wasm_jit_codegen.js
WASM_CHAIN_FLAGS=1 node test_wasm_jit_codegen.js
WASM_CHAIN_FLAGS=1 WASM_NATIVE_FACTS=1 node test_wasm_jit_codegen.js
cd "${WASM_TEST_DIR:-dist-test}"
chain=""
epoch=""
if [ "${WASM_TEST_EPOCH:-0}" = 1 ]; then epoch="-opt wasm:rom-epoch"; fi
if [ "${WASM_TEST_CYCLE:-0}" = 1 ]; then
    chain="-opt wasm:chain-loop -opt wasm:cycle-hot=2 -opt wasm:chain-hot=16"
fi
if [ "${WASM_TEST_CHAIN:-0}" = 1 ]; then
    if [ -z "$chain" ]; then chain="-opt wasm:chain -opt wasm:chain-hot=16"; fi
fi

if [ "${WASM_TEST_BRIDGE:-0}" = 1 ]; then chain="$chain -opt wasm:bridge"; fi
if [ "${WASM_TEST_PREFIX:-0}" = 1 ]; then chain="$chain -opt wasm:prefix"; fi

chain="$chain $epoch"

compare() {
    label=$1
    expected=$2
    shift 2
    echo "=== $label ==="
    ref=$(node beebjit.js -headless -mode interp -fast -accurate -expect "$expected" "$@")
    jit=$(node beebjit.js -headless -mode wasmjit $chain -opt wasm:regions -opt wasm:liveness -fast -accurate -expect "$expected" "$@")
    echo "$ref" | grep '^WASM'
    echo "$jit" | grep '^WASM'
    a=$(echo "$ref" | sed -n -e 's/ elapsed_ms=.*//p' -e '/^WASM state:/p')
    b=$(echo "$jit" | sed -n -e 's/ elapsed_ms=.*//p' -e '/^WASM state:/p')
    if [ "$a" != "$b" ]; then
        echo "State mismatch: $label" >&2
        exit 1
    fi
    if [ "$label" = "Self-modifying RAM block" ] || [ "$label" = "Switched ROM banks" ]; then
        echo "$jit" | grep -Eq 'compiled=([2-9]|[1-9][0-9]+) guest_cycles=[1-9][0-9]*'
    fi
    if [ "$label" = "Cross-ROM hot region and bank switches" ]; then
        echo "$jit" | grep -Eq '^WASM regions: compiled=[1-9][0-9]* guest_cycles=[1-9][0-9]*'
        echo "$jit" | grep -Eq '^WASM region profile: attempts=[1-9][0-9]* stale=[1-9][0-9]*'
    fi
    if [ -n "$epoch" ] && echo "$jit" | grep -q '^WASM ROM validation:'; then
        case "$label" in
            "Cross-ROM hot region and bank switches")
                echo "$jit" | grep -Eq '^WASM ROM validation: epoch_base_hits=[1-9][0-9]* epoch_region_hits=[1-9][0-9]* epoch_region_checks=[1-9][0-9]*'
                ;;
            "Self-modifying sideways RAM"|"Master normal ROM")
                echo "$jit" | grep -q '^WASM ROM validation: epoch_base_hits=0 epoch_region_hits=0 epoch_region_checks=0'
                ;;
        esac
    fi
    if [ "$label" = "Adaptive branch phase changes" ]; then
        echo "$jit" | grep -Eq '^WASM adaptive: accepted=[1-9][0-9]* retired=[1-9][0-9]* retried=[1-9][0-9]*'
    fi
    if [ "$label" = "Hot NOP loop" ]; then
        echo "$jit" | grep -Eq 'guest_cycles=[1-9][0-9]{7,}'
    fi
}
compare "Model B normal ROM" fffffffe -cycles 2000000
compare "Master normal ROM" fffffffe -master -cycles 2000000
compare "Model B longer boot" fffffffe -cycles 20000000
compare "Master longer boot" fffffffe -master -cycles 20000000
compare "CPU / memory ROM" 434241 -os test.rom -swram f -test-map -cycles 100000000
compare "Timing ROM" 434241 -os timing.rom -test-map -cycles 100000000
compare "Master regression ROM" 434241 -master -os master.rom -test-map -cycles 100000000
compare "Self-modifying sideways RAM" 434241 -os wasmjit_swram_os.rom -swram f -test-map -cycles 1000000
compare "Self-modifying RAM block" 434241 -os wasmjit.rom -test-map -cycles 1000000
compare "Switched ROM banks" 434241 -os wasmjit_bank_os.rom -rom c wasmjit_bank_c.rom -rom d wasmjit_bank_d.rom -test-map -cycles 1000000
compare "Cross-ROM hot region and bank switches" 434241 -opt wasm:region-hot=256 -os wasmjit_region_os.rom -rom c wasmjit_bank_c.rom -rom d wasmjit_bank_d.rom -test-map -cycles 1000000
compare "Adaptive branch phase changes" 434241 -opt wasm:region-hot=256 -os wasmjit_adaptive_os.rom -test-map -cycles 4000000
compare "Collapsed loops, IRQ and code patch" 434241 -os wasmjit_loops.rom -test-map -cycles 1000000
# Deliberately stop during warm delay calls, the patched delay, and IRQ poll.
for n in 5000 52000 55000 56500; do
    compare "Collapsed loop deadline $n" fffffffe -os wasmjit_loops.rom -test-map -cycles "$n"
done
compare "Hot NOP loop" 434241 -os perf.rom -test-map -cycles 1000000000
compare "CLOCKSP keyboard replay" fffffffe -0 test/perf/clocksp.ssd -autoboot -replay clocksp.cap -cycles 100000000
compare "Pi calculation" fffffffe -0 test/perf/pi.ssd -replay pi.cap -cycles 100000000
compare "Mandlebrot keyboard replay" fffffffe -0 test/perf/Mandlebrot_Tricon_BurningShip.ssd -autoboot -replay mandle.cap -cycles 100000000
# Mid-loop exits deliberately hit different timer/branch boundaries.
for n in 3001 10001 10003 123456 1999999; do
    compare "Hot loop budget $n" fffffffe -os perf.rom -test-map -cycles "$n"
done
# Confirm the ordinary opt-in JIT retains its established single-block policy.
baseline=$(node beebjit.js -headless -mode wasmjit -fast -accurate -0 test/perf/clocksp.ssd -autoboot -replay clocksp.cap -cycles 100000000 -expect fffffffe)
echo "$baseline" | grep -q 'mem=C361290F'
echo "$baseline" | grep -q '^WASM regions: compiled=0 guest_cycles=0'
echo "$baseline" | grep -q '^WASM liveness: eliminated_effects=0 eliminated_bytes=0'
live=$(node beebjit.js -headless -mode wasmjit -opt wasm:liveness -fast -accurate -0 test/perf/clocksp.ssd -autoboot -replay clocksp.cap -cycles 100000000 -expect fffffffe)
echo "$live" | grep -q 'mem=C361290F'
echo "$live" | grep -Eq '^WASM liveness: eliminated_effects=[1-9][0-9]* eliminated_bytes=[1-9][0-9]*'
if [ "${WASM_TEST_CHAIN:-0}" = 1 ]; then
    paired=$(node beebjit.js -headless -mode wasmjit -opt wasm:chain -opt wasm:chain-hot=16 -fast -accurate -0 test/perf/clocksp.ssd -autoboot -replay clocksp.cap -cycles 100000000 -expect fffffffe)
    echo "$paired" | grep -q 'mem=C361290F'
    echo "$paired" | grep -Eq '^WASM pairs: compiled=[1-9][0-9]* attempts=[1-9][0-9]* calls=[1-9][0-9]* double=[1-9][0-9]*'
    compare_pair() {
        label=$1
        shift
        echo "=== $label ==="
        ref=$(node beebjit.js -headless -mode interp -fast -accurate -expect 434241 "$@")
        jit=$(node beebjit.js -headless -mode wasmjit -opt wasm:chain -opt wasm:chain-hot=16 -opt wasm:liveness -fast -accurate -expect 434241 "$@")
        echo "$jit" | grep '^WASM'
        a=$(echo "$ref" | sed -n -e 's/ elapsed_ms=.*//p' -e '/^WASM state:/p')
        b=$(echo "$jit" | sed -n -e 's/ elapsed_ms=.*//p' -e '/^WASM state:/p')
        [ "$a" = "$b" ]
        echo "$jit" | grep -Eq '^WASM pairs: .*double=[1-9][0-9]*'
        case "$label" in
            "Pair target bank switches") echo "$jit" | grep -Eq '^WASM pairs: .*stale=[1-9][0-9]*' ;;
            "Pair path phase changes") echo "$jit" | grep -Eq '^WASM pairs: .*retired=[1-9][0-9]*' ;;
        esac
    }
    compare_pair "Pair target bank switches" -os wasmjit_region_os.rom -rom c wasmjit_bank_c.rom -rom d wasmjit_bank_d.rom -test-map -cycles 1000000
    compare_pair "Pair path phase changes" -os wasmjit_adaptive_os.rom -test-map -cycles 4000000
fi
if [ "${WASM_TEST_CYCLE:-0}" = 1 ]; then
    compare_cycle() {
        label=$1
        expected=$2
        shift 2
        echo "=== $label ==="
        ref=$(node beebjit.js -headless -mode interp -fast -accurate -expect "$expected" "$@")
        jit=$(node beebjit.js -headless -mode wasmjit $chain -opt wasm:liveness -fast -accurate -expect "$expected" "$@")
        echo "$jit" | grep '^WASM'
        a=$(echo "$ref" | sed -n -e 's/ elapsed_ms=.*//p' -e '/^WASM state:/p')
        b=$(echo "$jit" | sed -n -e 's/ elapsed_ms=.*//p' -e '/^WASM state:/p')
        [ "$a" = "$b" ]
        if [ "$label" = "Cyclic ROM bank switches and IRQ" ]; then
            echo "$jit" | grep -Eq '^WASM cycles: compiled=[1-9][0-9]* .*multi=[1-9][0-9]*'
            echo "$jit" | grep -Eq '^WASM cycles: .*stale=[1-9][0-9]*'
            echo "$jit" | grep -Eq '^WASM cycles: .*three=[1-9][0-9]*'
        fi
    }
    compare_cycle "Cyclic ROM bank switches and IRQ" 434241 -os wasmjit_cyclic_os.rom -rom c wasmjit_cyclic_c.rom -rom d wasmjit_cyclic_d.rom -test-map -cycles 2000000
    for n in 20001 65003 120005 220007; do
        compare_cycle "Cyclic path deadline $n" fffffffe -os wasmjit_cyclic_os.rom -rom c wasmjit_cyclic_c.rom -rom d wasmjit_cyclic_d.rom -test-map -cycles "$n"
    done
fi
if [ "${WASM_TEST_BRIDGE:-0}" = 1 ]; then
    compare_bridge() {
        label=$1
        expected=$2
        shift 2
        echo "=== $label ==="
        ref=$(node beebjit.js -headless -mode interp -fast -accurate -expect "$expected" "$@")
        jit=$(node beebjit.js -headless -mode wasmjit $epoch -opt wasm:bridge -fast -accurate -expect "$expected" "$@")
        echo "$jit" | grep '^WASM'
        a=$(echo "$ref" | sed -n -e 's/ elapsed_ms=.*//p' -e '/^WASM state:/p')
        b=$(echo "$jit" | sed -n -e 's/ elapsed_ms=.*//p' -e '/^WASM state:/p')
        [ "$a" = "$b" ]
        if echo "$jit" | grep -q '^WASM connector profile:' && [ "$expected" = 434241 ]; then
            for op in 20 60 6C 38 B0; do
                echo "$jit" | grep -Eq "^WASM bridge opcode: op=$op count=[1-9][0-9]*"
            done
        fi
    }
    compare_bridge "NMOS ROM bridges and IRQ" 434241 -os wasmjit_bridge_nmos.rom -test-map -cycles 1000000
    compare_bridge "CMOS ROM bridges and IRQ" 434241 -master -os wasmjit_bridge_cmos.rom -test-map -cycles 1000000
    for n in 2001 13003 35001 52007; do
        compare_bridge "ROM bridge deadline $n" fffffffe -os wasmjit_bridge_nmos.rom -test-map -cycles "$n"
    done
fi
if [ "${WASM_TEST_PREFIX:-0}" = 1 ]; then
    compare_prefix() {
        label=$1
        expected=$2
        shift 2
        echo "=== $label ==="
        ref=$(node beebjit.js -headless -mode interp -fast -accurate -expect "$expected" "$@")
        jit=$(node beebjit.js -headless -mode wasmjit $epoch -opt wasm:prefix -fast -accurate -expect "$expected" "$@")
        echo "$jit" | grep '^WASM'
        a=$(echo "$ref" | sed -n -e 's/ elapsed_ms=.*//p' -e '/^WASM state:/p')
        b=$(echo "$jit" | sed -n -e 's/ elapsed_ms=.*//p' -e '/^WASM state:/p')
        [ "$a" = "$b" ]
        if echo "$jit" | grep -q '^WASM prefix profile:' && [ "$expected" = 434241 ]; then
            echo "$jit" | grep -Eq '^WASM prefix profile: .*prefix_success=[1-9][0-9]*'
            echo "$jit" | grep -Eq '^WASM prefix profile: .*prefix_invalidated=[1-9][0-9]*'
        fi
    }
    compare_prefix "Budget prefix ROM bank switches" 434241 -os wasmjit_prefix_os.rom -rom c wasmjit_prefix_c.rom -rom d wasmjit_prefix_d.rom -test-map -cycles 2000000
    for n in 25001 60003 125007 250009; do
        compare_prefix "Budget prefix deadline $n" fffffffe -os wasmjit_prefix_os.rom -rom c wasmjit_prefix_c.rom -rom d wasmjit_prefix_d.rom -test-map -cycles "$n"
    done
fi
echo 'All interpreter / WASM JIT differential checks passed.'  
