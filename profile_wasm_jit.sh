#!/bin/sh
set -eu
cd "$(dirname "$0")"
root=$(pwd)
out="${WASM_PROFILE_OUT:-$root/.cache/dispatch-profile}"
mkdir -p "$out"
out=$(cd "$out" && pwd)
cycles="${WASM_PROFILE_CYCLES:-2000000000}"
modes="${WASM_PROFILE_MODES:-single regions}"
workloads="${WASM_PROFILE_WORKLOADS:-clocksp mandle pi}"
kinds="${WASM_PROFILE_KINDS:-sample counts}"
for work in $workloads; do
  case "$work" in
    clocksp) set -- -0 test/perf/clocksp.ssd -autoboot -replay clocksp.cap ;;
    clocksp-repeat) set -- -0 test/perf/clocksp.ssd -autoboot -replay clocksp_repeat.cap ;;
    mandle) set -- -0 test/perf/Mandlebrot_Tricon_BurningShip.ssd -autoboot -replay mandle.cap ;;
    pi) set -- -0 test/perf/pi.ssd -replay pi.cap ;;
    *) echo "Unknown workload: $work" >&2; exit 2 ;;
  esac
  for mode in $modes; do
    case "$mode" in
      single) opt='' ;;
      regions) opt='-opt wasm:regions' ;;
      chain) opt='-opt wasm:chain' ;;
      regions-chain) opt='-opt wasm:regions -opt wasm:chain' ;;
      cycle) opt='-opt wasm:chain-loop' ;;
      regions-cycle) opt='-opt wasm:regions -opt wasm:chain-loop' ;;
      bridge) opt='-opt wasm:bridge' ;;
      regions-bridge) opt='-opt wasm:regions -opt wasm:bridge' ;;
      regions-epoch) opt='-opt wasm:regions -opt wasm:bridge -opt wasm:prefix -opt wasm:rom-epoch' ;;
      regions-prefix) opt='-opt wasm:regions -opt wasm:bridge -opt wasm:prefix' ;;
      *) exit 2 ;;
    esac
    for kind in $kinds; do
      echo "=== $work / $mode / $kind ==="
      case "$kind" in
        sample)
          (cd dist-test && node --cpu-prof --cpu-prof-interval=100 --cpu-prof-dir="$out" \
            --cpu-prof-name="$work-$mode.cpuprofile" beebjit.js -headless -mode wasmjit \
            $opt -fast -accurate -cycles "$cycles" -expect fffffffe "$@") > "$out/$work-$mode.sample.log"
          ;;
        counts)
          (cd dist-profile && node beebjit.js -headless -mode wasmjit $opt -opt wasm:profile-screen \
            -fast -accurate -cycles "$cycles" -expect fffffffe "$@") > "$out/$work-$mode.counts.log"
          ;;
        *) echo "Unknown kind: $kind" >&2; exit 2 ;;
      esac
      grep -E '^WASM (headless|state|JIT:|regions:|dispatch:|transfers:|chaining:|cycles:|cycle profile:|connector profile:|prefix profile:|ROM validation:|entry bridge opportunity:|cache:|stops:)' "$out/$work-$mode.$kind.log"
    done
  done
done
python3 profile_wasm_jit_report.py "$out"
