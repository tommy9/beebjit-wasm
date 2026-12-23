#!/usr/bin/env python3
"""Summarize V8 CPU samples and verify exact counter invariants/state digests."""
import collections
import json
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else ".cache/dispatch-profile")


def fields(log, prefix):
    line = next((s for s in log.splitlines() if s.startswith(prefix)), None)
    assert line is not None, prefix
    return {k: int(v) for k, v in re.findall(r"(\w+)=(\d+)\b", line)}


def workload_name(stem):
    for suffix in ("-regions-chain", "-regions-cycle", "-regions-bridge", "-regions-prefix", "-regions-epoch"):
        if stem.endswith(suffix):
            return stem.removesuffix(suffix)
    return stem.rsplit("-", 1)[0]


def terminal(log):
    line = next(s for s in log.splitlines() if s.startswith("WASM headless:"))
    return line.split(" elapsed_ms=")[0], next(s for s in log.splitlines() if s.startswith("WASM state:")), next(s for s in log.splitlines() if s.startswith("WASM JIT:")), next(s for s in log.splitlines() if s.startswith("WASM regions:"))


def samples(path):
    d = json.loads(path.read_text())
    nodes = {n["id"]: n for n in d["nodes"]}
    parents = {child: n["id"] for n in d["nodes"] for child in n.get("children", [])}
    main_wasm = next(n["callFrame"]["url"] for n in d["nodes"] if n["callFrame"]["functionName"] in ("wasm_jit_try", "wasm_jit_try_cyclic", "wasm_jit_try_bridge", "wasm_jit_try_budget", "wasm_jit_try_epoch"))

    def category(i):
        f = nodes[i]["callFrame"]
        name, url = f["functionName"], f["url"]
        ancestors = set()
        while i in nodes:
            ancestors.add(nodes[i]["callFrame"]["functionName"])
            if i not in parents:
                break
            i = parents[i]
        if ancestors & {"wasm_jit_get_uncached", "wasm_jit_upgrade", "_wasmjit_compile", "wasm_jit_make_pair", "_wasmjit_compile_pair", "_wasmjit_compile_cycle", "_wasmjit_compile_prefix"}:
            return "compile"
        if url.startswith("wasm://wasm/") and url != main_wasm:
            return "generated"
        if ancestors & {"wasm_jit_try", "wasm_jit_try_cyclic", "wasm_jit_try_bridge", "wasm_jit_try_budget", "wasm_jit_try_epoch"}:
            return "dispatch"
        if name == "interp_enter_wasmjit":
            return "interpreter"
        return "other"

    c = collections.Counter()
    for i, t in zip(d["samples"], d["timeDeltas"]):
        c[category(i)] += t
    return {k: v / sum(c.values()) * 100 for k, v in c.items()}, len(d["samples"])


print("\nCPU sample shares (percent of sampled wall time; NOT instrumented timings)")
print("workload-mode       dispatch generated interpreter compile other samples")
states = {}
workload_states = {}
for path in sorted(root.glob("*.cpuprofile")):
    c, n = samples(path)
    print(f"{path.stem:20}", " ".join(f"{c.get(k, 0):7.1f}" for k in ("dispatch", "generated", "interpreter", "compile", "other")), n)
    log = (root / (path.stem + ".sample.log")).read_text()
    states[path.stem] = terminal(log)
    workload = workload_name(path.stem)
    current = states[path.stem][:2]
    assert workload_states.setdefault(workload, current) == current, f"single/region mismatch: {workload}"
print("\nDynamic counts (millions unless noted)")
print("workload-mode       calls   success batches  chained ROMlinks  loads stores  map  guest/call")
for path in sorted(root.glob("*.counts.log")):
    log = path.read_text()
    stem = path.name.removesuffix(".counts.log")
    if stem in states:
        assert terminal(log) == states[stem], f"sample/count state or dispatch mismatch: {stem}"
    workload = workload_name(stem)
    current = terminal(log)[:2]
    assert workload_states.setdefault(workload, current) == current, f"single/region mismatch: {workload}"
    d = fields(log, "WASM dispatch:")
    pair = fields(log, "WASM pair profile:") if "WASM pair profile:" in log else dict.fromkeys(("pair_calls","pair_success","pair_double","pair_zero","pair_stale","pair_loads","pair_stores"),0)
    cycle = fields(log, "WASM cycle profile:") if "WASM cycle profile:" in log else dict.fromkeys(("cycle_calls","cycle_success","cycle_blocks","cycle_zero","cycle_stale","cycle_loads","cycle_stores"),0)
    connector = fields(log, "WASM connector profile:") if "WASM connector profile:" in log else dict.fromkeys(("bridge_calls","bridge_cycles"),0)
    connectors = connector["bridge_calls"]
    prefix = fields(log, "WASM prefix profile:") if "WASM prefix profile:" in log else dict.fromkeys(("prefix_calls","prefix_success","prefix_cycles","prefix_loads","prefix_stores"),0)
    assert 0 <= prefix["prefix_success"] <= prefix["prefix_calls"]
    assert prefix.get("prefix_direct",0) <= prefix["prefix_calls"]
    t = fields(log, "WASM transfers:")
    c = fields(log, "WASM chaining:")
    s = fields(log, "WASM stops:")
    i = fields(log, "WASM interpreter entries:")
    j = fields(log, "WASM JIT:")
    assert d["baseline_calls"] == d["baseline_success"] + d["baseline_zero"]
    assert d["baseline_zero"] == d["zero_budget"] + d["zero_guard"]
    assert d["region_calls"] == d["region_success"] + d["region_zero"] + d["region_stale"]
    assert pair["pair_calls"] == pair["pair_success"] + pair["pair_zero"] + pair["pair_stale"]
    assert pair["pair_double"] <= pair["pair_success"]
    assert cycle["cycle_calls"] == cycle["cycle_success"] + cycle["cycle_zero"] + cycle["cycle_stale"]
    assert cycle["cycle_blocks"] >= cycle["cycle_success"]
    success = d["baseline_success"] + d["region_success"] + pair["pair_success"] + cycle["cycle_success"] + prefix["prefix_success"]
    calls = d["baseline_calls"] + d["region_calls"] + pair["pair_calls"] + cycle["cycle_calls"] + prefix["prefix_calls"]
    assert c["chained"] == success + pair["pair_double"] + cycle["cycle_blocks"] - cycle["cycle_success"] + connectors - d["successful_batches"]
    assert c["rom_chained"] <= c["chained"]
    assert sum(c[k] for k in ("one", "two_to_four", "five_to_sixteen", "over_sixteen")) == d["successful_batches"]
    assert sum(s.values()) == d["batches"]
    assert i["loop_eligible"] == d["batches"]
    assert sum(v for k, v in i.items() if k != "loop_entries") == i["loop_entries"]
    assert t["cpu_loads"] == t["baseline_loads"] + t["region_loads"] + pair["pair_loads"] + cycle["cycle_loads"] + prefix["prefix_loads"]
    assert t["cpu_stores"] == t["baseline_stores"] + t["region_stores"] + pair["pair_stores"] + cycle["cycle_stores"] + prefix["prefix_stores"]
    print(f"{stem:20}", " ".join(f"{x / 1e6:7.1f}" for x in (calls, success, d["batches"], c["chained"], c["rom_chained"], t["cpu_loads"], t["cpu_stores"], t["map_loads"])), f"{j['guest_cycles']/success:9.2f}")
    if pair["pair_calls"]:
        print(f"  direct pair transitions {pair['pair_double']/1e6:.2f}M; pair success {pair['pair_success']/1e6:.2f}M")
    if prefix["prefix_calls"]:
        print(f"  budget prefixes {prefix['prefix_success']/1e6:.2f}M successful / {prefix['prefix_calls']/1e6:.2f}M calls; guest cycles {prefix['prefix_cycles']/1e6:.2f}M; direct {prefix.get('prefix_direct',0)/1e6:.2f}M")
    if "WASM ROM validation:" in log:
        epoch = fields(log, "WASM ROM validation:")
        if epoch["epoch_region_hits"] + epoch["epoch_region_checks"]:
            assert epoch["epoch_region_hits"] + epoch["epoch_region_checks"] == d["region_calls"]
        print("  ROM validation:", epoch, "snapshot words:", fields(log, "WASM cache:")["snapshot_words"])
    if "WASM entry bridge opportunity:" in log:
        entry = fields(log, "WASM entry bridge opportunity:")
        assert entry["entry_next_hot"] <= entry["entry_candidates"]
        print("  entry bridge opportunity:", entry)
    if connectors:
        print(f"  bridge transitions {connectors/1e6:.2f}M; bridge guest cycles {connector['bridge_cycles']/1e6:.2f}M")
    if cycle["cycle_calls"]:
        print(f"  cyclic path transitions { (cycle['cycle_blocks']-cycle['cycle_success'])/1e6:.2f}M; cycle success {cycle['cycle_success']/1e6:.2f}M; logical blocks {cycle['cycle_blocks']/1e6:.2f}M")
    print(f"  observed repeated exits {c['repeated_edges']/max(c['compared_edges'],1):.1%}; zero (budget/guard) {d['zero_budget']/1e6:.2f}M/{d['zero_guard']/1e6:.2f}M; successful calls/batch {success/max(d['successful_batches'],1):.2f}")
    print("  entry gates (%):", " ".join(f"{k.removeprefix('loop_')}={v/i['loop_entries']:.1%}" for k,v in i.items() if k != "loop_entries"))
    print("  end reasons (%):", " ".join(f"{k.removeprefix('end_')}={v/d['batches']:.1%}" for k,v in s.items()))
    print("  state:", terminal(log)[1])
print("\nAll available matching sample/count states and counter invariants passed.")
