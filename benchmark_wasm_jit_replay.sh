#!/bin/sh
# Deterministic fixed-cycle replay benchmarks. Alternate process launches
# to make transient host load affect both builds. The elapsed time includes
# JIT compilation, emulation, and (where applicable) keyboard replay.
set -eu
cd "$(dirname "$0")"
if [ "$#" -gt 2 ]; then
    echo "Usage: $0 [baseline-test-dir [candidate-test-dir]]" >&2
    exit 2
fi
a="${1:-dist-test}"
b="${2:-}"
runs="${WASM_BENCH_RUNS:-5}"
cycles="${WASM_BENCH_CYCLES:-100000000}"
workload="${WASM_BENCH_WORKLOAD:-clocksp}"
case "$workload" in
    clocksp) set -- -0 test/perf/clocksp.ssd -autoboot -replay clocksp.cap ;;
    clocksp-repeat) set -- -0 test/perf/clocksp.ssd -autoboot -replay clocksp_repeat.cap ;;
    mandle) set -- -0 test/perf/Mandlebrot_Tricon_BurningShip.ssd -autoboot -replay mandle.cap ;;
    pi) set -- -0 test/perf/pi.ssd -replay pi.cap ;;
    *) echo "Unknown workload: $workload" >&2; exit 2 ;;
esac
run() {
    path="$1"
    shift
    (cd "$path" && node beebjit.js -headless -mode wasmjit -fast -accurate \
      -cycles "$cycles" -expect fffffffe "$@")
}
n=1
while [ "$n" -le "$runs" ]; do
    echo "=== Run $n: $a ($workload, $cycles cycles) ==="
    base_liveness=""
    if [ "${WASM_BENCH_BASE_BRIDGE:-0}" = 1 ]; then base_liveness="-opt wasm:bridge"; fi
    if [ "${WASM_BENCH_BASE_PREFIX:-0}" = 1 ]; then base_liveness="$base_liveness -opt wasm:prefix"; fi
    if [ "${WASM_BENCH_BASE_LIVENESS:-0}" = 1 ]; then
        base_liveness="$base_liveness -opt wasm:liveness"
    fi
    base_chain=""
    if [ "${WASM_BENCH_BASE_CHAIN:-0}" = 1 ]; then
        base_chain="-opt wasm:chain"
    fi
    candidate_chain=""
    if [ "${WASM_BENCH_CHAIN:-0}" = 1 ]; then
        candidate_chain="-opt wasm:chain -opt wasm:chain-hot=${WASM_BENCH_CHAIN_HOT:-64}"
    fi
    if [ "${WASM_BENCH_CYCLE:-0}" = 1 ]; then
        candidate_chain="$candidate_chain -opt wasm:chain-loop -opt wasm:cycle-hot=${WASM_BENCH_CYCLE_HOT:-6}"
    fi
    if [ "${WASM_BENCH_BASE_CYCLE:-0}" = 1 ]; then
        base_chain="$base_chain -opt wasm:chain-loop"
    fi
    candidate_liveness=""
    if [ "${WASM_BENCH_BRIDGE:-0}" = 1 ]; then candidate_liveness="-opt wasm:bridge"; fi
    if [ "${WASM_BENCH_PREFIX:-0}" = 1 ]; then candidate_liveness="$candidate_liveness -opt wasm:prefix"; fi
    if [ "${WASM_BENCH_EPOCH:-0}" = 1 ]; then candidate_liveness="$candidate_liveness -opt wasm:rom-epoch"; fi
    if [ "${WASM_BENCH_LIVENESS:-0}" = 1 ]; then
        candidate_liveness="$candidate_liveness -opt wasm:liveness"
    fi
    if [ "${WASM_BENCH_BASE_STATIC:-0}" = 1 ]; then
        run "$a" $base_liveness $base_chain -opt wasm:regions -opt wasm:region-static "$@"
    elif [ "${WASM_BENCH_BASE_REGIONS:-0}" = 1 ]; then
        run "$a" $base_liveness $base_chain -opt wasm:regions "$@"
    else
        run "$a" $base_liveness $base_chain "$@"
    fi
    if [ -n "$b" ]; then
        echo "=== Run $n: $b ($workload, $cycles cycles) ==="
        if [ "${WASM_BENCH_STATIC:-0}" = 1 ]; then
            run "$b" $candidate_liveness $candidate_chain -opt wasm:regions -opt wasm:region-static "$@"
        elif [ "${WASM_BENCH_REGIONS:-0}" = 1 ]; then
            run "$b" $candidate_liveness $candidate_chain -opt wasm:regions -opt "wasm:region-hot=${WASM_BENCH_REGION_HOT:-8192}" -opt "wasm:region-gain=${WASM_BENCH_REGION_GAIN:-125}" "$@"
        else
            run "$b" $candidate_liveness $candidate_chain "$@"
        fi
    fi
    n=$((n+1))
done
