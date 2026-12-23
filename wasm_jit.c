#include "wasm_jit.h"
#include "wasm_jit_values.h"
#include "util.h"

#include <stdint.h>
#include <emscripten/emscripten.h>
#include <string.h>
#ifdef WASM_DISPATCH_PROFILE
#include <inttypes.h>
#include <stdio.h>
#endif

/* Emscripten installs generated Wasm functions into its own function table.
 * A cached execution is a Wasm call_indirect, not a round-trip through JS. */
typedef int (*wasm_block_func)(uint32_t* state, int budget);
extern unsigned wasmjit_compile(const uint8_t* bytes, unsigned pc,
                                unsigned available, unsigned* len,
                                const struct jit_known_values* facts,
                                const uint8_t* hot, int try_region, uint8_t* region_bytes, int preferred_exit, int liveness, unsigned* eliminated, unsigned* profile, int capture, int epoch_guard);
extern unsigned wasmjit_compile_pair(unsigned first_index, unsigned second_index,
                                    unsigned* meta);
extern unsigned wasmjit_compile_cycle(const unsigned* indices, unsigned count, unsigned* meta);
extern unsigned wasmjit_compile_prefix(const uint8_t* bytes, unsigned pc, unsigned len,
                                        const struct jit_known_values* facts, unsigned* meta);
extern void wasmjit_clear(unsigned index);

enum { k_max_bytes = k_wasm_jit_max_bytes, k_max_active = 4096, k_max_compilations = 8192 };
struct wasm_jit_entry {
  wasm_block_func func;
  uint8_t len;
  uint8_t region_budget;
  uint16_t until_upgrade;
  wasm_block_func region_func;
  uint32_t epoch;
  uint8_t bytes[k_max_bytes];
#ifdef WASM_DISPATCH_PROFILE
  uint8_t base_loads, base_stores, base_map, region_loads, region_stores, region_map;
  uint8_t seen_exit;
  uint16_t base_budget;
  uint16_t last_exit;
  uint64_t successful_calls;
#endif
};

/* Cold, budget-failure-only alternative to the normal baseline. */
struct wasm_validation_entry { uint32_t base, region; };

struct wasm_prefix_entry {
  wasm_block_func func;
  uint16_t budget;
  uint8_t misses;
#ifdef WASM_DISPATCH_PROFILE
  uint8_t loads, stores, map;
#endif
};

#ifdef WASM_DISPATCH_PROFILE
#define PROF(jit, field, amount) ((jit)->dispatch.field += (amount))
#define META_DECL unsigned meta[3] = {0}
#define META_PTR meta
#define META_SAVE(e, prefix) do { \
  (e)->prefix##_loads = __builtin_popcount(meta[0] & ~(0xfu << 8)); \
  (e)->prefix##_stores = __builtin_popcount(meta[1]); \
  (e)->prefix##_map = __builtin_popcount(meta[0] & (0xfu << 8)); \
} while (0)
#else
#define PROF(jit, field, amount) ((void)0)
#define META_DECL
#define META_PTR NULL
#define META_SAVE(e, prefix) ((void)0)
#endif

/* Bounded speculative pair cache, allocated only for wasm:chain.
 * Both code spans are checked by the generated module itself. No
 * reference to the lifetime of either original function is embedded. */
enum { k_max_pairs = 256, k_pair_sample = 128 };
struct wasm_chain_profile {
  wasm_block_func func;
  uint16_t target, streak, budget, review;
  uint32_t source_epoch, target_epoch;
  uint8_t source_region, target_region;
  uint8_t attempts, trial_calls, trial_double;
#ifdef WASM_DISPATCH_PROFILE
  uint8_t loads, stores, map;
#endif
};

static void
wasm_jit_clear_pair(struct wasm_jit* jit, struct wasm_chain_profile* p) {
  if (p->func) {
    wasmjit_clear((uintptr_t)p->func);
    p->func = 0;
    --jit->active;
  }
  p->streak = 0;
}

/* An observed closed path of 2–4 settled ROM fragments. Keep the
 * discovery edge separate from the generated cycle so retiring a
 * version does not invalidate other entries' observations. */
enum { k_cycle_nodes = 4, k_cycle_limit = 128, k_cycle_attempts = 256,
       k_cycle_lap_cap = 32, k_cycle_trial = 64 };
struct wasm_cycle_profile {
  wasm_block_func func;
  uint32_t edge_epoch, epoch[k_cycle_nodes];
  uint16_t edge_target, streak, pc[k_cycle_nodes], budget, review;
  uint8_t count, region_mask, attempts, trial_loops, find_delay;
#ifdef WASM_DISPATCH_PROFILE
  uint8_t loads, stores, map;
#endif
};

static void
wasm_jit_clear_cycle(struct wasm_jit* jit, struct wasm_cycle_profile* p) {
  if (p->func) {
    wasmjit_clear((uintptr_t)p->func);
    p->func = 0;
    jit->cycle_active[p - jit->cyclic] = 0;
    --jit->active;
  }
}

/* Separate cold/profile data from the ordinary block cache. A short window
 * measures baseline exits; trial and periodic review measure guest work per
 * region dispatch. No wall-clock reads in the hot dispatch path. */
enum { k_sample = 128, k_review = 8192 };
struct wasm_region_profile {
  uint32_t base_sum, region_sum;
  uint16_t base_count, candidate, votes, eligible;
  uint8_t retries;
};

static inline void
wasm_region_observe(struct wasm_region_profile* p, int cycles, unsigned exit) {
  if (cycles <= 0) return;
  p->base_sum += cycles > 255 ? 255 : cycles;
  ++p->base_count;
  if (!p->votes) { p->candidate = exit; p->votes = 1; }
  else if (p->candidate == exit) ++p->votes;
  else --p->votes;
}

static void
wasm_region_retry(struct wasm_jit* jit, struct wasm_jit_entry* e,
                  struct wasm_region_profile* p) {
  e->until_upgrade = 0;
  /* At most one delayed retry per unchanged baseline snapshot. */
  if (!p->retries) {
    unsigned delay = jit->region_hot * 4;
    e->until_upgrade = delay > 65535 ? 65535 : delay;
    p->retries = 1;
    ++jit->region_retried;
  }
  p->base_count = p->base_sum = p->votes = 0;
  p->region_sum = p->eligible = 0;
}

struct wasm_jit*
wasm_jit_create(unsigned region_hot, int adaptive, unsigned gain, int liveness, unsigned chain_hot, unsigned cycle_hot, int bridge, int is_65c12, int prefix, const uint32_t* rom_epoch) {
  struct wasm_jit* p = util_mallocz(sizeof(*p));
  p->region_hot = region_hot;
  p->region_gain = gain;
  p->liveness = liveness;
  p->bridge = bridge;
  p->is_65c12 = is_65c12;
  p->rom_epoch = rom_epoch;
  if (rom_epoch) p->validation = util_mallocz(sizeof(struct wasm_validation_entry)*65536);
  if (prefix) p->prefixes = util_mallocz(sizeof(struct wasm_prefix_entry) * 65536);
  p->chain_hot = chain_hot;
  p->cycle_hot = cycle_hot;
  if (cycle_hot) {
    p->cyclic = util_mallocz(sizeof(struct wasm_cycle_profile) * 65536);
    p->cycle_active = util_mallocz(65536);
    p->cycle_probe = 1;
    p->cycle_seed = 0xb137af31u;
  }
  p->chain_probe = 1;
  p->chain_seed = 0x12345678u;
  if (chain_hot) p->chains = util_mallocz(sizeof(struct wasm_chain_profile) * 65536);
  if (region_hot && adaptive)
    p->profiles = util_mallocz(sizeof(struct wasm_region_profile) * 65536);
  p->entries = util_mallocz(sizeof(struct wasm_jit_entry) * 65536);
  return p;
}

void
wasm_jit_destroy(struct wasm_jit* p_jit) {
  for (unsigned i = 0; i < 65536; ++i) {
    if (p_jit->prefixes && p_jit->prefixes[i].func)
      wasmjit_clear((uintptr_t)p_jit->prefixes[i].func);
    if (p_jit->entries[i].func) {
      wasmjit_clear((uintptr_t) p_jit->entries[i].func);
    }
    if (p_jit->cyclic && p_jit->cyclic[i].func)
      wasmjit_clear((uintptr_t)p_jit->cyclic[i].func);
    if (p_jit->chains && p_jit->chains[i].func)
      wasmjit_clear((uintptr_t)p_jit->chains[i].func);
    if (p_jit->entries[i].region_func) {
      wasmjit_clear((uintptr_t) p_jit->entries[i].region_func);
    }
  }
  util_free(p_jit->validation);
  util_free(p_jit->prefixes);
  util_free(p_jit->cycle_active);
  util_free(p_jit->cyclic);
  util_free(p_jit->chains);
  util_free(p_jit->profiles);
  util_free(p_jit->entries);
  util_free(p_jit);
}

void
wasm_jit_get_counters(struct wasm_jit* p_jit,
                      uint64_t* compiled, uint64_t* cycles) {
  *compiled = p_jit->compiled;
  *cycles = p_jit->cycles;
}

/* Compare in Wasm i64 chunks, including a short final overlapping chunk.
 * No callback or host JS is involved. The padded last load is within the
 * emulator's 64 KiB buffer (compiled starts are below FC00). The snapshot
 * includes these trailing bytes, conservatively invalidating on their change. */
static inline int
wasm_jit_bytes_match(struct wasm_jit* p_jit, const struct wasm_jit_entry* e, const uint8_t* mem) {
  PROF(p_jit, snapshots, 1);
  unsigned rounded = (e->len + 7u) & ~7u;
  for (unsigned i = 0; i < rounded; i += 8) {
    uint64_t a, b;
    memcpy(&a, e->bytes+i, sizeof(a));
    memcpy(&b, mem+i, sizeof(b));
    PROF(p_jit, snapshot_words, 1);
    if (a != b) {
      PROF(p_jit, snapshot_mismatches, 1);
      return 0;
    }
  }
  return 1;
}

/* Cold compilation and invalidation are kept out of the cached dispatch
 * path. Cached entries compare their full snapshot unless their immutable
 * ROM epoch is still current. */
static __attribute__((noinline)) wasm_block_func
wasm_jit_get_uncached(struct wasm_jit* p_jit, const uint8_t* mem, unsigned addr,
                      struct wasm_jit_entry* e) {
  PROF(p_jit, uncached, 1);
  if (e->func) {
    PROF(p_jit, invalidations, 1);
    if (p_jit->validation) memset(&p_jit->validation[addr], 0, sizeof(struct wasm_validation_entry));
    if (p_jit->prefixes) {
      struct wasm_prefix_entry* q = &p_jit->prefixes[addr];
      if (q->func) { wasmjit_clear((uintptr_t)q->func); --p_jit->active; PROF(p_jit, prefix_invalidated, 1); }
      memset(q, 0, sizeof(*q));
    }
    if (p_jit->cyclic) {
      struct wasm_cycle_profile* q = &p_jit->cyclic[addr];
      wasm_jit_clear_cycle(p_jit, q);
      memset(q, 0, sizeof(*q));
    }
    if (p_jit->chains) {
      struct wasm_chain_profile* pair = &p_jit->chains[addr];
      wasm_jit_clear_pair(p_jit, pair);
      memset(pair, 0, sizeof(*pair));
    }
    wasmjit_clear((uintptr_t)e->func);
    if (e->region_func) {
      wasmjit_clear((uintptr_t)e->region_func);
      e->region_func = 0;
      --p_jit->active;
    }
    e->func = 0;
    ++e->epoch;
    --p_jit->active;
    p_jit->hot[addr] = 0;
#ifdef WASM_DISPATCH_PROFILE
    e->seen_exit = 0;
#endif
    if (p_jit->profiles) memset(&p_jit->profiles[addr], 0, sizeof(*p_jit->profiles));
    return 0;
  }
  if (p_jit->active >= k_max_active || p_jit->compiled >= k_max_compilations) {
    p_jit->hot[addr] = k_wasm_jit_rejected;
    return 0;
  }
  unsigned available = 0xFC00 - addr;
  if (available > k_max_bytes) available = k_max_bytes;
  unsigned len = 0;
  struct jit_known_values facts[k_max_bytes];
  wasm_jit_analyze(mem+addr, available, facts);
  double started = emscripten_get_now();
  unsigned eliminated[2] = {0};
  unsigned meta[3] = {0};
  unsigned index = wasmjit_compile(mem+addr, addr, available, &len, facts, p_jit->hot, 0, NULL, -1, p_jit->liveness, eliminated, meta, !!p_jit->chains, 0);
  p_jit->baseline_compile_ms += emscripten_get_now() - started;
  if (!index || !len || len > available) {
    PROF(p_jit, compile_failed, 1);
    if (index) wasmjit_clear(index);
    p_jit->hot[addr] = k_wasm_jit_rejected;
    return 0;
  }
  p_jit->eliminated_effects += eliminated[0];
  p_jit->eliminated_bytes += eliminated[1];
  PROF(p_jit, compile_success, 1);
  META_SAVE(e, base);
#ifdef WASM_DISPATCH_PROFILE
  e->base_budget = meta[2];
#endif
  if (p_jit->prefixes) p_jit->prefixes[addr].budget = meta[2];
  e->func = (wasm_block_func)(uintptr_t)index;
  ++e->epoch;
  e->len = len;
  e->until_upgrade = addr >= 0x8000 ? p_jit->region_hot : 0;
  memcpy(e->bytes, mem+addr, (len+7u)&~7u);
  ++p_jit->active;
  ++p_jit->compiled;
  return e->func;
}

/* Only a timer-rejected, already-validated ROM baseline can enter here.
 * A separate function leaves full-budget generated code unchanged. */
static __attribute__((noinline)) int
wasm_jit_try_prefix(struct wasm_jit* jit, const uint8_t* mem, unsigned addr,
                    struct wasm_jit_entry* e, uint32_t* state, int remaining) {
  if (addr < 0x8000) return 0;
  struct wasm_prefix_entry* q = &jit->prefixes[addr];
  if (remaining > q->budget) return 0;
  if (!q->func) {
    if (q->misses >= 32 || ++q->misses < 32 ||
        jit->prefix_attempts >= 256 || jit->active >= k_max_active ||
        jit->compiled >= k_max_compilations) return 0;
    ++jit->prefix_attempts;
    struct jit_known_values facts[k_max_bytes];
    wasm_jit_analyze(mem+addr, e->len, facts);
    unsigned meta[2] = {0};
    unsigned index = wasmjit_compile_prefix(mem+addr, addr, e->len, facts, meta);
    if (!index) return 0;
    q->func = (wasm_block_func)(uintptr_t)index;
    ++jit->active;
    ++jit->compiled;
#ifdef WASM_DISPATCH_PROFILE
    q->loads = __builtin_popcount(meta[0] & ~(0xfu << 8));
    q->stores = __builtin_popcount(meta[1]);
    q->map = __builtin_popcount(meta[0] & (0xfu << 8));
#endif
  }
  PROF(jit, prefix_calls, 1);
  // Dispatch always has >8 cycles, so the first instruction's guard
  // cannot reject on budget before the scratch loads.
  PROF(jit, prefix_loads, q->loads);
  PROF(jit, prefix_stores, q->stores);
  PROF(jit, cpu_loads, q->loads);
  PROF(jit, cpu_stores, q->stores);
  PROF(jit, map_loads, q->map);
  int used = q->func(state, remaining);
  if (used) {
    PROF(jit, prefix_success, 1);
    PROF(jit, prefix_cycles, used);
  }
  return used;
}

static __attribute__((noinline)) void
wasm_jit_upgrade(struct wasm_jit* p_jit, const uint8_t* mem, unsigned addr,
                 struct wasm_jit_entry* e) {
  if (p_jit->active >= k_max_active || p_jit->compiled >= k_max_compilations) return;
  struct wasm_region_profile* p = p_jit->profiles ? &p_jit->profiles[addr] : NULL;
  int preferred = -1;
  if (p) {
    /* Boyer-Moore majority voting: positive net votes are only a candidate,
     * require a margin as well as enough successful baseline observations. */
    if (p->base_count < 32 || p->votes * 4 < p->base_count) {
      ++p_jit->region_unstable;
      wasm_region_retry(p_jit, e, p);
      return;
    }
    preferred = p->candidate;
  }
  unsigned available = 0xFC00 - addr;
  if (available > k_max_bytes) available = k_max_bytes;
  unsigned len = 0;
  struct jit_known_values facts[k_max_bytes];
  uint8_t region_bytes[k_max_bytes];
  ++p_jit->region_attempts;
  double started = emscripten_get_now();
  unsigned eliminated[2] = {0};
  META_DECL;
  unsigned index = wasmjit_compile(mem+addr, addr, available, &len, facts, p_jit->hot, 1, region_bytes, preferred, p_jit->liveness, eliminated, META_PTR, !!p_jit->chains, !!p_jit->validation);
  p_jit->region_compile_ms += emscripten_get_now() - started;
  if (!index) { if (p) wasm_region_retry(p_jit, e, p); return; }
  if (!(len & 256) || (len >> 9) > 255) {
    wasmjit_clear(index);
    return;
  }
  p_jit->eliminated_effects += eliminated[0];
  p_jit->eliminated_bytes += eliminated[1];
  META_SAVE(e, region);
  if (p_jit->validation) p_jit->validation[addr].region = 0;
  e->region_func = (wasm_block_func)(uintptr_t)index;
  ++e->epoch;
  e->region_budget = len >> 9;
  if (p) { e->until_upgrade = k_sample; p->region_sum = p->eligible = 0; }
  ++p_jit->active;
  ++p_jit->compiled;
  ++p_jit->regions;
}

/* Accepted regions remain eligible outside their short adaptive review
 * windows. Baselines awaiting promotion/trial are not eligible. */
static inline wasm_block_func
wasm_jit_settled_func(const struct wasm_jit_entry* e) {
  if (e->region_func) {
    if (!e->until_upgrade || e->until_upgrade > k_sample) return e->region_func;
    return 0;
  }
  return e->until_upgrade ? 0 : e->func;
}

static __attribute__((noinline)) void
wasm_jit_make_pair(struct wasm_jit* jit, struct wasm_jit_entry* e,
                   struct wasm_chain_profile* pair, struct wasm_jit_entry* dest) {
  wasm_block_func first = wasm_jit_settled_func(e), second = wasm_jit_settled_func(dest);
  pair->streak = 0;
  ++pair->attempts;
  ++jit->pair_attempts;
  if (!first || !second) return;
  unsigned meta[5] = {0};
  double started = emscripten_get_now();
  unsigned index = wasmjit_compile_pair((uintptr_t)first, (uintptr_t)second, meta);
  jit->pair_compile_ms += emscripten_get_now() - started;
  if (!index) return;
  if (!meta[0] || meta[0] > 65535) { wasmjit_clear(index); return; }
  pair->func = (wasm_block_func)(uintptr_t)index;
  pair->source_epoch = e->epoch;
  pair->target_epoch = dest->epoch;
  pair->source_region = !!e->region_func;
  pair->target_region = !!dest->region_func;
  pair->budget = meta[0];
  pair->trial_calls = pair->trial_double = 0;
  pair->review = k_pair_sample;
#ifdef WASM_DISPATCH_PROFILE
  pair->loads = __builtin_popcount(meta[1] & ~(0xfu << 8));
  pair->stores = __builtin_popcount(meta[2]);
  pair->map = __builtin_popcount(meta[1] & (0xfu << 8));
#endif
  jit->eliminated_effects += meta[3];
  jit->eliminated_bytes += meta[4];
  ++jit->active;
  ++jit->compiled;
  ++jit->pairs;
  if (pair->source_region || pair->target_region) ++jit->region_pairs;
}

static inline void
wasm_jit_observe_pair(struct wasm_jit* jit, unsigned addr,
                      struct wasm_jit_entry* e, unsigned target, int was_region) {
  if (addr < 0x8000 || target < 0x8000 || target >= 0xfc00 || target == addr ||
      jit->pairs >= k_max_pairs || jit->active >= k_max_active ||
      jit->compiled >= k_max_compilations) return;
  struct wasm_chain_profile* pair = &jit->chains[addr];
  if (pair->source_epoch != e->epoch) {
    wasm_jit_clear_pair(jit, pair);
    memset(pair, 0, sizeof(*pair));
    pair->source_epoch = e->epoch;
  }
  if (pair->func || pair->attempts >= 2 || !wasm_jit_settled_func(e) ||
      was_region != !!e->region_func) return;
  struct wasm_jit_entry* dest = &jit->entries[target];
  if (!wasm_jit_settled_func(dest)) {
    pair->streak = 0;
    return;
  }
  if (pair->target != target || pair->target_epoch != dest->epoch) {
    pair->target = target;
    pair->target_epoch = dest->epoch;
    pair->streak = 1;
  } else if (++pair->streak >= jit->chain_hot) {
    wasm_jit_make_pair(jit, e, pair, dest);
  }
}

static inline void
wasm_jit_observe_cycle_edge(struct wasm_jit* jit, unsigned addr, unsigned target, int was_region) {
  if (addr < 0x8000 || addr >= 0xfc00) return;
  struct wasm_jit_entry* e = &jit->entries[addr];
  if (!wasm_jit_settled_func(e) || was_region != !!e->region_func) return;
  struct wasm_cycle_profile* q = &jit->cyclic[addr];
  if (target < 0x8000 || target >= 0xfc00 || addr == target) {
    q->streak = 0;
    return;
  }
  if (q->edge_epoch != e->epoch) {
    wasm_jit_clear_cycle(jit, q);
    q->edge_epoch = e->epoch;
    q->streak = q->attempts = q->find_delay = 0;
  }
  if (q->edge_target != target) {
    q->edge_target = target;
    q->streak = 1;
    q->find_delay = 0;
  } else if (q->streak < 65535) {
    ++q->streak;
  }
}

static __attribute__((noinline)) void
wasm_jit_find_cycle(struct wasm_jit* jit, unsigned addr) {
  if (addr < 0x8000 || addr >= 0xfc00 || jit->cycle_compiled >= k_cycle_limit ||
      jit->cycle_attempts >= k_cycle_attempts ||
      jit->active >= k_max_active || jit->compiled >= k_max_compilations) return;
  struct wasm_cycle_profile* q = &jit->cyclic[addr];
  if (q->func || q->attempts >= 2 || q->streak < jit->cycle_hot) return;
  if (q->find_delay) { --q->find_delay; return; }
  q->find_delay = 7;
  unsigned nodes[k_cycle_nodes], indices[k_cycle_nodes], epochs[k_cycle_nodes];
  unsigned current = addr, count = 0, region_mask = 0;
  do {
    struct wasm_jit_entry* entry = &jit->entries[current];
    struct wasm_cycle_profile* edge = &jit->cyclic[current];
    wasm_block_func fn = wasm_jit_settled_func(entry);
    if (!fn || edge->edge_epoch != entry->epoch || edge->streak < jit->cycle_hot) return;
    for (unsigned j = 0; j < count; ++j) if (nodes[j] == current) return;
    nodes[count] = current;
    indices[count] = (uintptr_t)fn;
    epochs[count] = entry->epoch;
    if (entry->region_func) region_mask |= 1u << count;
    ++count;
    current = edge->edge_target;
    if (current < 0x8000 || current >= 0xfc00) return;
  } while (current != addr && count < k_cycle_nodes);
  if (current != addr || count < 2) return;
  ++q->attempts;
  ++jit->cycle_attempts;
  unsigned meta[3] = {0};
  double started = emscripten_get_now();
  unsigned index = wasmjit_compile_cycle(indices, count, meta);
  jit->cycle_compile_ms += emscripten_get_now() - started;
  if (!index) return;
  if (!meta[0] || meta[0] > 65535) { wasmjit_clear(index); return; }
  for (unsigned i = 0; i < count; ++i) {
    q->pc[i] = nodes[i];
    q->epoch[i] = epochs[i];
  }
  q->func = (wasm_block_func)(uintptr_t)index;
  jit->cycle_active[addr] = 1;
  q->count = count;
  q->region_mask = region_mask;
  q->budget = meta[0];
  q->review = k_cycle_trial;
  q->trial_loops = 0;
#ifdef WASM_DISPATCH_PROFILE
  q->loads = __builtin_popcount(meta[1] & ~(0xfu << 8));
  q->stores = __builtin_popcount(meta[2]);
  q->map = __builtin_popcount(meta[1] & (0xfu << 8));
#endif
  ++jit->active;
  ++jit->compiled;
  ++jit->cycle_compiled;
  ++jit->cycle_sizes[count-2];
  if (region_mask) ++jit->cycle_regions;
}

#ifdef WASM_DISPATCH_PROFILE
static inline void
wasm_jit_record_exit(struct wasm_jit* jit, struct wasm_jit_entry* e, unsigned exit) {
  if (e->seen_exit) {
    PROF(jit, compared_edges, 1);
    if (e->last_exit == exit) PROF(jit, repeated_edges, 1);
  }
  e->seen_exit = 1;
  e->last_exit = exit;
  ++e->successful_calls;
}
#endif

/* Cold relative to normal dispatch: called only for a compiled cyclic
 * path. Bound laps to the earliest region review, so every fragment
 * receives the same feedback as separate calls. */
static __attribute__((noinline)) int
wasm_jit_run_cycle(struct wasm_jit* jit, struct wasm_cycle_profile* q,
                    uint32_t* state, int remaining, uint32_t* region_cycles,
                    unsigned* logical, unsigned* last) {
  unsigned cap = k_cycle_lap_cap;
  for (unsigned i = 0; i < q->count; ++i) {
    struct wasm_jit_entry* e = &jit->entries[q->pc[i]];
    if (e->epoch != q->epoch[i]) {
      wasm_jit_clear_cycle(jit, q);
      q->attempts = 0;
      return 0;
    }
    if (!wasm_jit_settled_func(e)) return 0;
    if ((q->region_mask & (1u << i)) && e->until_upgrade) {
      unsigned available = e->until_upgrade - k_sample;
      if (available < cap) cap = available;
    }
  }
  if (cap < 2) return 0;
  state[13] = cap;
  ++jit->cycle_calls;
  PROF(jit, cycle_calls, 1);
  int cycles = q->func(state, remaining);
  if (cycles < 0) {
    ++jit->cycle_stale;
    PROF(jit, cycle_stale, 1);
    PROF(jit, map_loads, 1);
    wasm_jit_clear_cycle(jit, q);
    return 0;
  }
  PROF(jit, cpu_loads, q->loads);
  PROF(jit, cpu_stores, q->stores);
  PROF(jit, map_loads, q->map);
  PROF(jit, cycle_loads, q->loads);
  PROF(jit, cycle_stores, q->stores);
  unsigned total = 0;
  if (cycles) {
    ++jit->cycle_success;
    PROF(jit, cycle_success, 1);
    jit->cycle_guest_cycles += cycles;
    for (unsigned i = 0; i < q->count; ++i) {
      unsigned calls = state[14+i];
      total += calls;
      if (q->region_mask & (1u << i)) {
        struct wasm_jit_entry* e = &jit->entries[q->pc[i]];
        *region_cycles += state[18+i];
        if (e->until_upgrade) e->until_upgrade -= calls;
      }
    }
    // The generated loop executes only consecutive path prefixes.
    // Even a guard at the start of the next fragment preserves the
    // last positive-progress fragment's destination.
    unsigned end = (total - 1) % q->count;
    *last = q->pc[end];
    *logical = total;
    jit->cycle_blocks += total;
    jit->cycle_laps += total / q->count;
    if (total > q->count) ++jit->cycle_multi;
    if (total > jit->cycle_max_blocks) jit->cycle_max_blocks = total;
    PROF(jit, cycle_blocks, total);
#ifdef WASM_DISPATCH_PROFILE
    // Aggregate each fragment's observed exits, exactly as if executed
    // separately. All but the last exit from the final fragment are
    // predicted backedges; the last may exit the path.
    for (unsigned i = 0; i < q->count; ++i) {
      unsigned calls = state[14+i];
      if (!calls) continue;
      struct wasm_jit_entry* e = &jit->entries[q->pc[i]];
      unsigned next = q->pc[(i+1)%q->count];
      unsigned on_path = calls - (i == end);
      if (on_path) {
        wasm_jit_record_exit(jit, e, next);
        PROF(jit, compared_edges, on_path-1);
        PROF(jit, repeated_edges, on_path-1);
        e->successful_calls += on_path-1;
      }
      if (i == end) wasm_jit_record_exit(jit, e, state[4]);
    }
#endif
  } else {
    PROF(jit, cycle_zero, 1);
  }
  // Retain paths that actually repeat. Check phases periodically, only
  // on calls with room for multiple laps and outside region reviews.
  if (q->review && --q->review < k_cycle_trial) {
    q->trial_loops += total > q->count || (q->count > 2 && total == q->count);
    if (!q->review) {
      if (q->trial_loops < k_cycle_trial / 2) {
        ++jit->cycle_retired;
        wasm_jit_clear_cycle(jit, q);
      } else {
        q->review = k_review;
        q->trial_loops = 0;
      }
    }
  }
  return cycles;
}

/* Evaluate only small windows, not every instruction. Compare progress on
 * eligible calls with the baseline mean, and require enough opportunities
 * to amortize the wider guards. Periodic review notices phase changes. */
static __attribute__((noinline)) void
wasm_region_review(struct wasm_jit* jit, struct wasm_jit_entry* e,
                   struct wasm_region_profile* p) {
  uint32_t base = (p->base_sum + p->base_count - 1) / p->base_count;
  if (p->eligible < k_sample / 4 ||
      p->region_sum * 100 < (uint32_t)p->eligible * base * jit->region_gain) {
    wasmjit_clear((uintptr_t)e->region_func);
    e->region_func = 0;
    ++e->epoch;
    --jit->active;
    ++jit->region_retired;
    wasm_region_retry(jit, e, p);
  } else {
    ++jit->region_accepted;
    e->until_upgrade = k_review;
    p->region_sum = p->eligible = 0;
  }
}

void
wasm_jit_get_region_counters(struct wasm_jit* p_jit, uint64_t* regions,
                            uint64_t* region_cycles) {
  *regions = p_jit->regions;
  *region_cycles = p_jit->region_cycles;
}

/* Cheap control-flow and status transitions through a rejected ROM
 * entry. Decode current bytes directly (no cached code and no stale-bank
 * assumption). Never touch I/O, change I, or execute across a timer edge.
 * This is only reached when the normal chained dispatcher would stop. */
static __attribute__((noinline)) int
wasm_jit_bridge(struct wasm_jit* jit, const uint8_t* mem, uint8_t* wr,
                 uint32_t* state, unsigned pc) {
  unsigned op = mem[pc], next = pc + 1, cycles = 0;
  unsigned sp = state[9];
  switch (op) {
    case 0x20: /* JSR */
      if (pc >= 0xfbfe) return 0;
      wr[0x100 + sp] = (pc + 2) >> 8;
      wr[0x100 + ((sp - 1) & 255)] = pc + 2;
      state[9] = (sp - 2) & 255;
      next = mem[pc+1] | (mem[pc+2] << 8);
      cycles = 6;
      break;
    case 0x60: /* RTS */
      next = ((wr[0x100 + ((sp + 1) & 255)] |
               (wr[0x100 + ((sp + 2) & 255)] << 8)) + 1) & 65535;
      state[9] = (sp + 2) & 255;
      cycles = 6;
      break;
    case 0x4c: /* JMP abs */
      if (pc >= 0xfbfe) return 0;
      next = mem[pc+1] | (mem[pc+2] << 8);
      cycles = 3;
      break;
    case 0x6c: { /* JMP indirect, with the reference CPU's page-wrap rule. */
      if (pc >= 0xfbfe) return 0;
      unsigned ptr = mem[pc+1] | (mem[pc+2] << 8);
      unsigned hi = jit->is_65c12 ? ptr+1 : ((ptr & 0xff00) | ((ptr+1) & 255));
      if (ptr >= 0xfc00 || hi >= 0xfc00) return 0;
      next = mem[ptr] | (mem[hi] << 8);
      cycles = jit->is_65c12 ? 6 : 5;
      break;
    }
    case 0x18: state[3] &= ~1u; cycles = 2; break;
    case 0x38: state[3] |= 1; cycles = 2; break;
    case 0xb8: state[3] &= ~64u; cycles = 2; break;
    case 0xd8: state[3] &= ~8u; cycles = 2; break;
    case 0xf8: state[3] |= 8; cycles = 2; break;
    case 0x08: { /* PHP */
      unsigned flags = (state[3] & 0x7d) | (state[10] >= 128 ? 0x80 : 0) |
                       ((state[10] & 255) == 0 ? 2 : 0);
      wr[0x100+sp] = flags | 0x30;
      state[9] = (sp - 1) & 255;
      cycles = 3;
      break;
    }
    default:
      if ((op & 0x1f) != 0x10 || pc >= 0xfbff) return 0;
      /* Common NMOS/CMOS conditional branches. */
      {
        unsigned mask = (op < 0x40) ? 0x80 : (op < 0x80) ? 0x40 :
                        (op < 0xc0) ? 1 : 2;
        int set = mask == 0x80 ? state[10] >= 128 : mask == 2 ?
                  (state[10] & 255) == 0 : (state[3] & mask) != 0;
        next = pc+2;
        cycles = 2;
        if (set == !!(op & 0x20)) {
          unsigned target = (next + (int8_t) mem[pc+1]) & 65535;
          cycles = 3 + ((next >> 8) != (target >> 8));
          next = target;
        }
      }
      break;
  }
  state[4] = next;
  PROF(jit, bridge_calls, 1);
  PROF(jit, bridge_cycles, cycles);
  PROF(jit, bridge_opcodes[op], 1);
  return cycles;
}

static inline __attribute__((always_inline)) int
wasm_jit_try_impl(struct wasm_jit* p_jit, const uint8_t* mem,
             uint8_t* mem_write, uint16_t read_limit, uint16_t write_limit,
             int64_t countdown, uint16_t* pc,
             uint8_t* a, uint8_t* x, uint8_t* y, uint8_t* sp, uint8_t* flags, int enable_cycle, int enable_bridge, int enable_prefix, int enable_epoch) {
  /* The generated version specializes on the standard memory map.
   * Master contextual shadow mapping is still handled by the interpreter. */
  if (read_limit != 0xFC00 || write_limit != 0x8000) return 0;
  /* A X Y P PC, read base, write base, callback thresholds, S, lazy NZ. Generated
   * code cannot call a peripheral or remap memory. Hold state in this scratch
   * buffer across dispatches; avoid unpacking/repacking individual flags. */
  uint32_t normal_state[13], cycle_state[22];
  uint32_t* state = enable_cycle ? cycle_state : normal_state;
  memcpy(state, (uint32_t[]){ *a, *x, *y, *flags, *pc,
                        (uintptr_t)mem, (uintptr_t)mem_write,
                        read_limit, write_limit, *sp,
                        ((*flags & 0x80) << 1) | !(*flags & 2), 0, 0 }, 13 * sizeof(uint32_t));
  int budget = countdown > 0x7FFFFFFF ? 0x7FFFFFFF : (int) countdown;
  int remaining = budget;
  unsigned addr = *pc;
  struct wasm_jit_entry* e = &p_jit->entries[addr];
  uint32_t region_cycles = 0;
  uint32_t rom_epoch = enable_epoch ? *p_jit->rom_epoch : 0;
#ifdef WASM_DISPATCH_PROFILE
  uint32_t completed = 0, previous = 0;
  PROF(p_jit, batches, 1);
#endif
  do {
    int cycles = 0, was_prefix = 0;
    unsigned pair_second = 0, cycle_blocks = 0, cycle_last = 0;
    int was_region = 0, used_pair = 0, pair_second_region = 0;
    if (enable_cycle && p_jit->cycle_active[addr]) {
      struct wasm_cycle_profile* q = &p_jit->cyclic[addr];
      if (remaining > q->budget)
        cycles = wasm_jit_run_cycle(p_jit, q, state, remaining, &region_cycles,
                                    &cycle_blocks, &cycle_last);
    }
    // Try settled baselines or regions outside adaptive review windows.
    // Fall back on any stale snapshot, tight budget, or zero-cycle prefix.
    if (!cycles && p_jit->chains) {
      struct wasm_chain_profile* pair = &p_jit->chains[addr];
      if (pair->func && remaining > pair->budget) {
        struct wasm_jit_entry* dest = &p_jit->entries[pair->target];
        if (e->epoch != pair->source_epoch || dest->epoch != pair->target_epoch) {
          wasm_jit_clear_pair(p_jit, pair);
          // A different compiled version may have a different good edge.
          pair->attempts = 0;
        } else if (wasm_jit_settled_func(e) && wasm_jit_settled_func(dest)) {
          ++p_jit->pair_calls;
          if (pair->source_region || pair->target_region) ++p_jit->pair_region_calls;
          PROF(p_jit, pair_calls, 1);
          cycles = pair->func(state, remaining);
          if (cycles < 0) {
            ++p_jit->pair_stale;
            PROF(p_jit, pair_stale, 1);
            PROF(p_jit, map_loads, 1);
            wasm_jit_clear_pair(p_jit, pair);
            cycles = 0;
          } else {
            PROF(p_jit, cpu_loads, pair->loads);
            PROF(p_jit, cpu_stores, pair->stores);
            PROF(p_jit, map_loads, pair->map);
            PROF(p_jit, pair_loads, pair->loads);
            PROF(p_jit, pair_stores, pair->stores);
            if (cycles > 0) {
              PROF(p_jit, pair_success, 1);
              p_jit->pair_cycles += cycles;
              used_pair = 1;
              was_region = pair->source_region;
              if (pair->source_region) {
                region_cycles += state[12];
                p_jit->pair_region_cycles += state[12];
                if (e->until_upgrade) --e->until_upgrade;
              }
              if (state[11] == 2) {
                pair_second = pair->target;
                pair_second_region = pair->target_region;
                ++p_jit->pair_double;
                PROF(p_jit, pair_double, 1);
                if (pair->target_region) {
                  region_cycles += cycles - state[12];
                  p_jit->pair_region_cycles += cycles - state[12];
                  if (dest->until_upgrade) --dest->until_upgrade;
                }
              }
            } else {
              PROF(p_jit, pair_zero, 1);
            }
            // Short trial, followed by occasional review for phase
            // changes. At most two builds per unchanged source.
            if (pair->review && --pair->review < k_pair_sample) {
              ++pair->trial_calls;
              pair->trial_double += !!pair_second;
              if (!pair->review) {
                if (pair->trial_double < k_pair_sample * 3 / 4) {
                  ++p_jit->pair_retired;
                  wasm_jit_clear_pair(p_jit, pair);
                } else {
                  pair->review = k_review;
                  pair->trial_calls = pair->trial_double = 0;
                }
              }
            }
          }
        }
      }
    }
    /* A successful region contains its own complete byte guards. Avoid
     * validating the overlapping baseline snapshot a second time. */
    if (!cycles && e->region_func) {
      int eligible = remaining > e->region_budget;
      if (eligible) {
        PROF(p_jit, region_calls, 1);
        if (enable_epoch) {
          state[11] = rom_epoch && p_jit->validation[addr].region == rom_epoch;
          if (state[11]) { PROF(p_jit, epoch_region_hits, 1); }
          else { PROF(p_jit, epoch_region_checks, 1); }
        }
        cycles = e->region_func(state, remaining);
        if (enable_epoch && (!state[11] || cycles < 0))
          p_jit->validation[addr].region = cycles >= 0 ? rom_epoch : 0;
        if (cycles < 0) {
          PROF(p_jit, region_stale, 1);
          PROF(p_jit, map_loads, 1); /* only RD before source check */
        } else {
          /* Eligible regions pass the initial timer check, even if an
           * instruction guard exits with zero guest cycles. */
          PROF(p_jit, cpu_loads, e->region_loads);
          PROF(p_jit, cpu_stores, e->region_stores);
          PROF(p_jit, map_loads, e->region_map);
          PROF(p_jit, region_loads, e->region_loads);
          PROF(p_jit, region_stores, e->region_stores);
          if (cycles) { PROF(p_jit, region_success, 1); }
          else { PROF(p_jit, region_zero, 1); }
        }
      } else { PROF(p_jit, region_skipped, 1); }
      if (cycles < 0) {
        wasmjit_clear((uintptr_t)e->region_func);
        e->region_func = 0;
        ++e->epoch;
        e->until_upgrade = p_jit->region_hot;
        --p_jit->active;
        ++p_jit->region_stale;
        if (p_jit->profiles) memset(&p_jit->profiles[addr], 0, sizeof(*p_jit->profiles));
        cycles = 0;
      } else if (e->until_upgrade && --e->until_upgrade < k_sample) {
        struct wasm_region_profile* p = &p_jit->profiles[addr];
        {
          if (eligible) {
            ++p->eligible;
            p->region_sum += cycles > 255 ? 255 : cycles;
          } else {
            ++p_jit->region_budget_skips;
          }
        }
        if (e->until_upgrade == 0) wasm_region_review(p_jit, e, p);
      }
      region_cycles += cycles;
      was_region = cycles > 0;
    }
    if (!cycles) {
      wasm_block_func func = e->func;
      int epoch_hit = enable_epoch && rom_epoch && addr >= 0x8000 &&
          p_jit->validation[addr].base == rom_epoch;
      if (epoch_hit && func) { PROF(p_jit, epoch_base_hits, 1); }
      if (!func || (!epoch_hit && !wasm_jit_bytes_match(p_jit, e, mem+addr))) {
        func = wasm_jit_get_uncached(p_jit, mem, addr, e);
        if (!func) { PROF(p_jit, end_no_code, 1); break; }
      }
      if (enable_epoch && !epoch_hit && addr >= 0x8000 && addr+((e->len+7u)&~7u) <= 0xfc00)
        p_jit->validation[addr].base = rom_epoch;
      // A warmed prefix's budget metadata proves the full baseline
      // would return zero. Avoid its indirect call, but still observe
      // the same zero in adaptive-region accounting below.
      if (enable_prefix && remaining <= 256 && p_jit->prefixes[addr].func &&
          remaining <= p_jit->prefixes[addr].budget) {
        PROF(p_jit, prefix_direct, 1);
      } else {
      PROF(p_jit, baseline_calls, 1);
#ifdef WASM_DISPATCH_PROFILE
      if (remaining > e->base_budget) {
        PROF(p_jit, cpu_loads, e->base_loads);
        PROF(p_jit, cpu_stores, e->base_stores);
        PROF(p_jit, map_loads, e->base_map);
        PROF(p_jit, baseline_loads, e->base_loads);
        PROF(p_jit, baseline_stores, e->base_stores);
      }
#endif
      cycles = func(state, remaining);
      if (cycles) { PROF(p_jit, baseline_success, 1); }
      else {
        PROF(p_jit, baseline_zero, 1);
#ifdef WASM_DISPATCH_PROFILE
        if (remaining <= e->base_budget) PROF(p_jit, zero_budget, 1);
        else PROF(p_jit, zero_guard, 1);
#endif
      }
      }
      if (!e->region_func && e->until_upgrade) {
        if (p_jit->profiles && e->until_upgrade <= k_sample)
          wasm_region_observe(&p_jit->profiles[addr], cycles, state[4]);
        if (--e->until_upgrade == 0)
          wasm_jit_upgrade(p_jit, mem, addr, e);
      }
      /* A just-compiled upgrade starts on the next visit. */
      if (!cycles && enable_prefix) {
        cycles = wasm_jit_try_prefix(p_jit, mem, addr, e, state, remaining);
        was_prefix = cycles > 0;
      }
      if (!cycles) { PROF(p_jit, end_zero, 1); break; }
    }
    // Sparse, deliberately uneven sampling avoids a full successor lookup
    // on every dispatch and avoids phase-locking to a fixed-length loop.
    // The actual compiled pair still checks its successor on every call.
    if (p_jit->chains && !was_prefix && !cycle_blocks && !used_pair && p_jit->pairs < k_max_pairs &&
        --p_jit->chain_probe == 0) {
      p_jit->chain_seed = p_jit->chain_seed * 1664525u + 1013904223u;
      p_jit->chain_probe = 4 + (p_jit->chain_seed >> 28);
      wasm_jit_observe_pair(p_jit, addr, e, state[4], was_region);
    }
    // Separate, sparser graph sampling. Do not perturb the established
    // pair predictor's sampling stream or traverse the graph on every
    // hot dispatch (including frequent successful pairs).
    if (enable_cycle && !was_prefix && !cycle_blocks &&
        p_jit->cycle_compiled < k_cycle_limit && p_jit->cycle_attempts < k_cycle_attempts &&
        --p_jit->cycle_probe == 0) {
      p_jit->cycle_seed = p_jit->cycle_seed * 1664525u + 1013904223u;
      p_jit->cycle_probe = 16 + (p_jit->cycle_seed >> 27);
      if (pair_second) {
        wasm_jit_observe_cycle_edge(p_jit, addr, pair_second, was_region);
        wasm_jit_observe_cycle_edge(p_jit, pair_second, state[4], pair_second_region);
      } else wasm_jit_observe_cycle_edge(p_jit, addr, state[4], was_region);
      wasm_jit_find_cycle(p_jit, addr);
    }
#ifdef WASM_DISPATCH_PROFILE
    if (completed) {
      PROF(p_jit, chained, 1);
      if (previous >= 0x8000 && addr >= 0x8000)
        PROF(p_jit, rom_chained, 1);
    }
    if (cycle_blocks) {
      PROF(p_jit, chained, cycle_blocks-1);
      PROF(p_jit, rom_chained, cycle_blocks-1);
      completed += cycle_blocks;
      previous = cycle_last;
    } else if (pair_second) {
      wasm_jit_record_exit(p_jit, e, pair_second);
      wasm_jit_record_exit(p_jit, &p_jit->entries[pair_second], state[4]);
      PROF(p_jit, chained, 1);
      PROF(p_jit, rom_chained, 1);
      completed += 2;
      previous = pair_second;
    } else {
      wasm_jit_record_exit(p_jit, e, state[4]);
      ++completed;
      previous = addr;
    }
#endif
    remaining -= cycles;
    if (remaining <= 8) { PROF(p_jit, end_budget, 1); break; }
    addr = state[4];
    e = &p_jit->entries[addr];
    /* Compiled entries are always hot, even after a bank switch (the
     * snapshot check on the next iteration handles invalidation). */
    if (!e->func && !wasm_jit_is_hot(p_jit, addr)) {
      if (enable_bridge) {
        int did_bridge = 0;
        while (addr >= 0x8000 && addr < 0xfc00 &&
               p_jit->hot[addr] == k_wasm_jit_rejected) {
          int bridged = wasm_jit_bridge(p_jit, mem, mem_write, state, addr);
          if (!bridged) break;
#ifdef WASM_DISPATCH_PROFILE
          PROF(p_jit, chained, 1);
          if (previous >= 0x8000) PROF(p_jit, rom_chained, 1);
          wasm_jit_record_exit(p_jit, e, state[4]);
          previous = addr;
          ++completed;
#endif
          did_bridge = 1;
          remaining -= bridged;
          addr = state[4];
          e = &p_jit->entries[addr];
          if (remaining <= 8) break;
        }
        if (remaining <= 8) { PROF(p_jit, end_budget, 1); break; }
        if (did_bridge && (e->func || wasm_jit_is_hot(p_jit, addr))) continue;
      }
#ifdef WASM_DISPATCH_PROFILE
      if (p_jit->hot[addr] == k_wasm_jit_rejected) ++p_jit->dispatch.end_rejected;
      else ++p_jit->dispatch.end_cold;
#endif
      break;
    }
  } while (1);
#ifdef WASM_DISPATCH_PROFILE
  if (completed) {
    PROF(p_jit, successful_batches, 1);
    ++p_jit->dispatch.batch_sizes[completed == 1 ? 0 : completed <= 4 ? 1 : completed <= 16 ? 2 : 3];
    if (completed > p_jit->dispatch.max_batch) p_jit->dispatch.max_batch = completed;
  }
#endif
  int used = budget - remaining;
  if (!used) return 0;
  *a = state[0];
  *x = state[1];
  *y = state[2];
  *flags = (state[3] & 0x7D) | (state[10] >= 128 ? 0x80 : 0) |
           ((state[10] & 0xFF) == 0 ? 2 : 0);
  *pc = state[4];
  *sp = state[9];
  p_jit->cycles += used;
  p_jit->region_cycles += region_cycles;
  return used;
}

/* Keep the standard hot dispatcher free of cycle checks and larger
 * scratch state. Both specializations share the same implementation so
 * that future guard/timer changes apply equally to both paths. */
static __attribute__((noinline)) int
wasm_jit_try_cyclic(struct wasm_jit* p_jit, const uint8_t* mem,
                    uint8_t* mem_write, uint16_t read_limit, uint16_t write_limit,
                    int64_t countdown, uint16_t* pc,
                    uint8_t* a, uint8_t* x, uint8_t* y, uint8_t* sp, uint8_t* flags) {
  return wasm_jit_try_impl(p_jit, mem, mem_write, read_limit, write_limit,
                           countdown, pc, a, x, y, sp, flags, 1, p_jit->bridge, p_jit->prefixes != NULL, p_jit->validation != NULL);
}

static __attribute__((noinline)) int
wasm_jit_try_bridge(struct wasm_jit* p_jit, const uint8_t* mem,
                    uint8_t* mem_write, uint16_t read_limit, uint16_t write_limit,
                    int64_t countdown, uint16_t* pc,
                    uint8_t* a, uint8_t* x, uint8_t* y, uint8_t* sp, uint8_t* flags) {
  return wasm_jit_try_impl(p_jit, mem, mem_write, read_limit, write_limit,
                           countdown, pc, a, x, y, sp, flags, 0, 1, 0, 0);
}

static __attribute__((noinline)) int
wasm_jit_try_budget(struct wasm_jit* p_jit, const uint8_t* mem,
                    uint8_t* mem_write, uint16_t read_limit, uint16_t write_limit,
                    int64_t countdown, uint16_t* pc,
                    uint8_t* a, uint8_t* x, uint8_t* y, uint8_t* sp, uint8_t* flags) {
  return wasm_jit_try_impl(p_jit, mem, mem_write, read_limit, write_limit,
                           countdown, pc, a, x, y, sp, flags, 0, p_jit->bridge, 1, 0);
}

static __attribute__((noinline)) int
wasm_jit_try_epoch(struct wasm_jit* p_jit, const uint8_t* mem,
                    uint8_t* mem_write, uint16_t read_limit, uint16_t write_limit,
                    int64_t countdown, uint16_t* pc,
                    uint8_t* a, uint8_t* x, uint8_t* y, uint8_t* sp, uint8_t* flags) {
  return wasm_jit_try_impl(p_jit, mem, mem_write, read_limit, write_limit,
                           countdown, pc, a, x, y, sp, flags, 0, p_jit->bridge,
                           p_jit->prefixes != NULL, 1);
}

int
wasm_jit_try(struct wasm_jit* p_jit, const uint8_t* mem,
             uint8_t* mem_write, uint16_t read_limit, uint16_t write_limit,
             int64_t countdown, uint16_t* pc,
             uint8_t* a, uint8_t* x, uint8_t* y, uint8_t* sp, uint8_t* flags) {
  if (p_jit->cyclic)
    return wasm_jit_try_cyclic(p_jit, mem, mem_write, read_limit, write_limit,
                               countdown, pc, a, x, y, sp, flags);
  if (p_jit->validation)
    return wasm_jit_try_epoch(p_jit, mem, mem_write, read_limit, write_limit,
                             countdown, pc, a, x, y, sp, flags);
  if (p_jit->prefixes)
    return wasm_jit_try_budget(p_jit, mem, mem_write, read_limit, write_limit,
                              countdown, pc, a, x, y, sp, flags);
  if (p_jit->bridge)
    return wasm_jit_try_bridge(p_jit, mem, mem_write, read_limit, write_limit,
                              countdown, pc, a, x, y, sp, flags);
  return wasm_jit_try_impl(p_jit, mem, mem_write, read_limit, write_limit,
                           countdown, pc, a, x, y, sp, flags, 0, 0, 0, 0);
}

#ifdef WASM_DISPATCH_PROFILE
void
wasm_jit_dump_dispatch_profile(struct wasm_jit* p_jit) {
  struct wasm_dispatch_profile* d = &p_jit->dispatch;
#define FIELD(f) " " #f "=%" PRIu64
#define V(f) d->f
  printf("WASM dispatch:" FIELD(batches) FIELD(successful_batches)
         FIELD(baseline_calls) FIELD(baseline_success) FIELD(baseline_zero) FIELD(zero_budget) FIELD(zero_guard)
         FIELD(region_calls) FIELD(region_success) FIELD(region_zero)
         FIELD(region_stale) FIELD(region_skipped) "\n",
         V(batches), V(successful_batches), V(baseline_calls), V(baseline_success),
         V(baseline_zero), V(zero_budget), V(zero_guard), V(region_calls), V(region_success), V(region_zero),
         V(region_stale), V(region_skipped));
  printf("WASM pair profile:" FIELD(pair_calls) FIELD(pair_success) FIELD(pair_double)
         FIELD(pair_zero) FIELD(pair_stale) FIELD(pair_loads) FIELD(pair_stores) "\n",
         V(pair_calls), V(pair_success), V(pair_double), V(pair_zero), V(pair_stale), V(pair_loads), V(pair_stores));
  printf("WASM cycle profile:" FIELD(cycle_calls) FIELD(cycle_success) FIELD(cycle_blocks)
         FIELD(cycle_zero) FIELD(cycle_stale) FIELD(cycle_loads) FIELD(cycle_stores) "\n",
         V(cycle_calls), V(cycle_success), V(cycle_blocks), V(cycle_zero), V(cycle_stale),
         V(cycle_loads), V(cycle_stores));
  printf("WASM transfers:" FIELD(cpu_loads) FIELD(cpu_stores) FIELD(map_loads)
         FIELD(baseline_loads) FIELD(baseline_stores) FIELD(region_loads) FIELD(region_stores) "\n",
         V(cpu_loads), V(cpu_stores), V(map_loads), V(baseline_loads), V(baseline_stores),
         V(region_loads), V(region_stores));
  printf("WASM ROM validation:" FIELD(epoch_base_hits) FIELD(epoch_region_hits) FIELD(epoch_region_checks) "\n",
         V(epoch_base_hits), V(epoch_region_hits), V(epoch_region_checks));
  printf("WASM cache:" FIELD(snapshots) FIELD(snapshot_words) FIELD(snapshot_mismatches)
         FIELD(uncached) FIELD(invalidations) FIELD(compile_success) FIELD(compile_failed) "\n",
         V(snapshots), V(snapshot_words), V(snapshot_mismatches), V(uncached), V(invalidations),
         V(compile_success), V(compile_failed));
  printf("WASM chaining:" FIELD(chained) FIELD(rom_chained) FIELD(repeated_edges)
         FIELD(compared_edges) " one=%" PRIu64 " two_to_four=%" PRIu64
         " five_to_sixteen=%" PRIu64 " over_sixteen=%" PRIu64 FIELD(max_batch) "\n",
         V(chained), V(rom_chained), V(repeated_edges), V(compared_edges),
         d->batch_sizes[0], d->batch_sizes[1], d->batch_sizes[2], d->batch_sizes[3], V(max_batch));
  printf("WASM stops:" FIELD(end_budget) FIELD(end_cold) FIELD(end_rejected) FIELD(end_no_code) FIELD(end_zero) "\n",
         V(end_budget), V(end_cold), V(end_rejected), V(end_no_code), V(end_zero));
  printf("WASM prefix profile:" FIELD(prefix_calls) FIELD(prefix_success) FIELD(prefix_cycles) FIELD(prefix_loads) FIELD(prefix_stores) FIELD(prefix_direct) FIELD(prefix_invalidated) "\n",
         V(prefix_calls), V(prefix_success), V(prefix_cycles), V(prefix_loads), V(prefix_stores), V(prefix_direct), V(prefix_invalidated));
  printf("WASM entry bridge opportunity:" FIELD(entry_candidates) FIELD(entry_next_hot) "\n",
         V(entry_candidates), V(entry_next_hot));
  printf("WASM connector profile:" FIELD(bridge_calls) FIELD(bridge_cycles) "\n",
         V(bridge_calls), V(bridge_cycles));
  for (unsigned op = 0; op < 256; ++op)
    if (d->bridge_opcodes[op]) printf("WASM bridge opcode: op=%02X count=%" PRIu64 "\n", op, d->bridge_opcodes[op]);
  printf("WASM interpreter entries:" FIELD(loop_entries) FIELD(loop_special) FIELD(loop_irq)
         FIELD(loop_timer) FIELD(loop_map) FIELD(loop_outside) FIELD(loop_rejected)
         FIELD(loop_cold) FIELD(loop_eligible) "\n",
         V(loop_entries), V(loop_special), V(loop_irq), V(loop_timer), V(loop_map),
         V(loop_outside), V(loop_rejected), V(loop_cold), V(loop_eligible));
  /* The interpreter executes one opcode after each dispatch batch, so
   * opcode counts include that fallback as well as noneligible entries. */
  uint64_t opcode_counts[256];
  memcpy(opcode_counts, d->interp_opcodes, sizeof(opcode_counts));
  for (unsigned k = 0; k < 8; ++k) {
    unsigned best = 0;
    for (unsigned i = 1; i < 256; ++i)
      if (opcode_counts[i] > opcode_counts[best]) best = i;
    if (!opcode_counts[best]) break;
    printf("WASM hot interpreted opcode: op=%02X count=%" PRIu64 "\n", best, opcode_counts[best]);
    opcode_counts[best] = 0;
  }
  unsigned rejected[8];
  for (unsigned k = 0; k < 8; ++k) {
    unsigned best = 0;
    for (unsigned i = 0; i < 65536; ++i) {
      int skip = 0;
      for (unsigned j = 0; j < k; ++j) if (rejected[j] == i) skip = 1;
      if (!skip && d->rejected_pc[i] > d->rejected_pc[best]) best = i;
    }
    if (!d->rejected_pc[best]) break;
    rejected[k] = best;
    printf("WASM hot rejected entry: pc=%04X calls=%" PRIu64 " bytes=%02X%02X%02X\n",
           best, d->rejected_pc[best], d->rejected_bytes[best][0],
           d->rejected_bytes[best][1], d->rejected_bytes[best][2]);
  }
  /* Frequency by guest entry PC, not by unique module or ROM bank. */
  unsigned selected[8];
  for (unsigned k = 0; k < 8; ++k) {
    unsigned best = 0;
    for (unsigned i = 0; i < 65536; ++i) {
      int skip = 0;
      for (unsigned j = 0; j < k; ++j) if (selected[j] == i) skip = 1;
      if (!skip && p_jit->entries[i].successful_calls > p_jit->entries[best].successful_calls) best = i;
    }
    if (!p_jit->entries[best].successful_calls) break;
    selected[k] = best;
    printf("WASM hot entry: pc=%04X calls=%" PRIu64 " last_exit=%04X\n",
           best, p_jit->entries[best].successful_calls, p_jit->entries[best].last_exit);
  }
#undef FIELD
#undef V
}
#endif
