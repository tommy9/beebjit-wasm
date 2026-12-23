#ifndef BEEBJIT_WASM_JIT_VALUES_H
#define BEEBJIT_WASM_JIT_VALUES_H

#include "jit_optimizer_values.h"

enum { k_wasm_jit_max_bytes = 64 };

/* One fact record per byte offset; non-instruction offsets remain unknown.
 * Use the common NMOS opcode metadata. The emitter is responsible for
 * accepting only instructions with identical NMOS and CMOS semantics. */
void wasm_jit_analyze(const uint8_t* bytes, unsigned available,
                      struct jit_known_values* facts);

void wasm_jit_analyze_region(const uint8_t* bytes, unsigned available,
                             struct jit_known_values* facts,
                             uint32_t taken_lo, uint32_t taken_hi);

#endif
