#include "wasm_jit_values.h"

#include <assert.h>
#include <string.h>

void
wasm_jit_analyze(const uint8_t* bytes, unsigned available,
                 struct jit_known_values* facts) {
  uint8_t* types = defs_6502_get_6502_optype_map();
  uint8_t* modes = defs_6502_get_6502_opmode_map();
  uint8_t joins[k_wasm_jit_max_bytes] = { 0 };
  struct jit_known_values values;
  assert(available <= k_wasm_jit_max_bytes);

  /* Conservatively identify potential forward entries before propagating
   * facts. A target may be an external exit instead of a linked branch;
   * losing a fact in that case is harmless. Never propagate facts through
   * a join based only on the fall-through predecessor. */
  for (unsigned i = 0; i < available; ++i) {
    jit_known_values_reset(&facts[i]);
  }
  unsigned end = 0;
  for (unsigned n = 0; n < 32 && end < available; ++n) {
    uint8_t type = types[bytes[end]];
    uint8_t mode = modes[bytes[end]];
    unsigned size = g_opmodelens[mode];
    if (!size || size > available - end) break;
    if (mode == k_rel) {
      int target = (int) end + 2 + (int8_t) bytes[end+1];
      if (target > (int) end && target < (int) available) joins[target] = 1;
    }
    end += size;
    if (g_opbranch[type] == k_bra_y) break;
  }

  jit_known_values_reset(&values);
  for (unsigned i = 0; i < end;) {
    uint8_t type = types[bytes[i]];
    uint8_t mode = modes[bytes[i]];
    unsigned size = g_opmodelens[mode];
    uint8_t reg = (mode == k_acc) ? k_a : g_optype_sets_register[type];
    uint16_t operand = (size > 1) ? bytes[i+1] : 0;
    if (size > 2) operand |= ((uint16_t) bytes[i+2] << 8);
    if (joins[i]) jit_known_values_reset(&values);
    facts[i] = values;
    jit_known_values_step(&values, type, mode, reg, operand, 0);
    /* A compiled ADC/SBC only reaches its fall-through in binary mode.
     * This is the same premise as native replace_uops' had_check_bcd. */
    if (type == k_adc || type == k_sbc) values.flag_decimal = 0;
    i += size;
  }
}

// Region byte stream is already a single guarded path, in execution order.
// No join enters it mid-path. Branch/RTS mismatches exit before subsequent
// instructions, so facts can flow through calls, returns and taken branches.
void
wasm_jit_analyze_region(const uint8_t* bytes, unsigned available,
                        struct jit_known_values* facts,
                        uint32_t taken_lo, uint32_t taken_hi) {
  uint8_t* types = defs_6502_get_6502_optype_map();
  uint8_t* modes = defs_6502_get_6502_opmode_map();
  struct jit_known_values values;
  assert(available <= k_wasm_jit_max_bytes);
  jit_known_values_reset(&values);
  for (unsigned i = 0; i < available; ++i) jit_known_values_reset(&facts[i]);
  for (unsigned i = 0; i < available;) {
    uint8_t type = types[bytes[i]], mode = modes[bytes[i]];
    unsigned size = g_opmodelens[mode];
    if (!size || size > available - i) break;
    uint8_t reg = (mode == k_acc) ? k_a : g_optype_sets_register[type];
    uint16_t operand = (size > 1) ? bytes[i+1] : 0;
    if (size > 2) operand |= ((uint16_t)bytes[i+2] << 8);
    facts[i] = values;
    int taken = ((i < 32 ? taken_lo : taken_hi) >> (i & 31)) & 1;
    if (taken && (type == k_bcc || type == k_bcs)) {
      values.flag_carry = (type == k_bcs);
    } else if (type != k_jsr && type != k_rts && type != k_jmp) {
      jit_known_values_step(&values, type, mode, reg, operand, 0);
    }
    if (type == k_adc || type == k_sbc) values.flag_decimal = 0;
    i += size;
  }
}
