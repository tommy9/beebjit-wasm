#ifndef BEEBJIT_WASM_JIT_H
#define BEEBJIT_WASM_JIT_H

#include <stdint.h>

/* Directly indexed hotness table keeps cold/rejected paths cheap. Internal
 * entries are allocated separately; the generated function table is bounded. */
struct wasm_jit_entry;
struct wasm_region_profile;
struct wasm_chain_profile;
struct wasm_cycle_profile;
struct wasm_prefix_entry;
struct wasm_validation_entry;
#ifdef WASM_DISPATCH_PROFILE
struct wasm_dispatch_profile {
  uint64_t batches, successful_batches;
  uint64_t baseline_calls, baseline_success, baseline_zero, zero_budget, zero_guard;
  uint64_t bridge_calls, bridge_cycles, end_rejected;
  uint64_t entry_candidates, entry_next_hot;
  uint64_t prefix_calls, prefix_success, prefix_cycles, prefix_loads, prefix_stores, prefix_direct, prefix_invalidated;
  uint64_t bridge_opcodes[256];
  uint64_t region_calls, region_success, region_zero, region_stale, region_skipped;
  uint64_t pair_calls, pair_success, pair_double, pair_zero, pair_stale;
  uint64_t pair_loads, pair_stores;
  uint64_t cycle_calls, cycle_success, cycle_blocks, cycle_zero, cycle_stale;
  uint64_t cycle_loads, cycle_stores;
  uint64_t cpu_loads, cpu_stores, map_loads;
  uint64_t baseline_loads, baseline_stores, region_loads, region_stores;
  uint64_t snapshots, snapshot_words, snapshot_mismatches;
  uint64_t epoch_base_hits, epoch_region_hits, epoch_region_checks;
  uint64_t uncached, invalidations, compile_success, compile_failed;
  uint64_t chained, rom_chained, repeated_edges, compared_edges;
  uint64_t end_budget, end_cold, end_no_code, end_zero;
  uint64_t batch_sizes[4], max_batch;
  uint64_t loop_entries, loop_special, loop_irq, loop_timer, loop_map;
  uint64_t loop_outside, loop_rejected, loop_cold, loop_eligible;
  uint64_t interp_opcodes[256];
  uint64_t rejected_pc[65536];
  uint8_t rejected_bytes[65536][3];
};
#endif
struct wasm_jit {
  struct wasm_jit_entry* entries;
  struct wasm_region_profile* profiles;
  struct wasm_chain_profile* chains;
  struct wasm_cycle_profile* cyclic;
  uint8_t* cycle_active;
  struct wasm_prefix_entry* prefixes;
  struct wasm_validation_entry* validation;
  const uint32_t* rom_epoch;
  unsigned prefix_attempts;
  uint8_t hot[65536];
  uint64_t compiled;
  uint64_t cycles;
  uint64_t regions;
  uint64_t region_cycles;
  unsigned active;
  unsigned region_hot, region_gain;
  int liveness, bridge, is_65c12;
  unsigned chain_hot, chain_probe, chain_seed, cycle_hot, cycle_probe, cycle_seed;
  uint64_t cycle_compiled, cycle_attempts, cycle_calls, cycle_success;
  uint64_t cycle_blocks, cycle_laps, cycle_multi, cycle_guest_cycles;
  uint64_t cycle_stale, cycle_retired, cycle_max_blocks, cycle_regions;
  uint64_t cycle_sizes[3];
  double cycle_compile_ms;
  uint64_t pairs, pair_attempts, pair_calls, pair_double, pair_cycles, pair_stale, pair_retired;
  uint64_t region_pairs, pair_region_calls, pair_region_cycles;
  double pair_compile_ms;
  uint64_t eliminated_effects, eliminated_bytes;
  uint64_t region_attempts;
  uint64_t region_stale;
  uint64_t region_accepted, region_retired, region_retried, region_unstable;
  uint64_t region_budget_skips;
  double baseline_compile_ms;
  double region_compile_ms;
#ifdef WASM_DISPATCH_PROFILE
  struct wasm_dispatch_profile dispatch;
#endif
};
enum { k_wasm_jit_hot = 8, k_wasm_jit_rom_hot = 48, k_wasm_jit_rejected = 255 };
struct wasm_jit* wasm_jit_create(unsigned region_hot, int adaptive, unsigned gain, int liveness, unsigned chain_hot, unsigned cycle_hot, int bridge, int is_65c12, int prefix, const uint32_t* rom_epoch);
#ifdef WASM_DISPATCH_PROFILE
void wasm_jit_dump_dispatch_profile(struct wasm_jit* p_jit);
#endif
void wasm_jit_destroy(struct wasm_jit* p_jit);
void wasm_jit_get_region_counters(struct wasm_jit* p_jit, uint64_t* regions,
                                  uint64_t* region_cycles);
void wasm_jit_get_counters(struct wasm_jit* p_jit,
                          uint64_t* compiled, uint64_t* cycles);

/* No guest instruction fetch via callbacks in the reference interpreter.
 * Nonetheless keep the JIT out of the I/O and vector pages. */
static inline int
wasm_jit_is_hot(struct wasm_jit* jit, uint16_t pc) {
  if (pc < 0x200 || pc >= 0xFC00) return 0;
  unsigned n = jit->hot[pc];
  if (n == k_wasm_jit_rejected) return 0;
  if (n < (pc >= 0x8000 ? k_wasm_jit_rom_hot : k_wasm_jit_hot)) {
    jit->hot[pc] = n+1;
    return 0;
  }
  return 1;
}

/* Execute a guarded block, if supported and entirely before a timer deadline.
 * Return the guest cycles completed (possibly a prefix), or zero to interpret. */
int wasm_jit_try(struct wasm_jit* p_jit, const uint8_t* mem,
                 uint8_t* mem_write, uint16_t read_limit, uint16_t write_limit,
                 int64_t countdown, uint16_t* pc,
                 uint8_t* a, uint8_t* x, uint8_t* y, uint8_t* sp, uint8_t* flags);

#endif
