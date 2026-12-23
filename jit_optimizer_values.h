#ifndef BEEBJIT_JIT_OPTIMIZER_VALUES_H
#define BEEBJIT_JIT_OPTIMIZER_VALUES_H

#include "defs_6502.h"
#include <stdint.h>

/* The architecture-independent value analysis from jit_optimizer.c.
 * The original native optimizer and the WASM emitter share this code.
 * A caller must reset it at control-flow joins and other unknown entries. */
enum { k_value_unknown = -1 };
struct jit_known_values {
  int32_t reg_a;
  int32_t reg_x;
  int32_t reg_y;
  int32_t flag_carry;
  int32_t flag_decimal;
};

static inline void
jit_known_values_reset(struct jit_known_values* p_values) {
  *p_values = (struct jit_known_values) { -1, -1, -1, -1, -1 };
}

/* The values after the instruction, on its fall-through path. */
static inline void
jit_known_values_step(struct jit_known_values* p_values,
                      uint8_t optype, uint8_t opmode, uint8_t opreg,
                      uint16_t operand_6502, int is_dynamic_operand) {
  int changes_carry = g_optype_changes_carry[optype];
  switch (optype) {
  case k_clc:
  case k_bcs:
    p_values->flag_carry = 0;
    break;
  case k_sec:
  case k_bcc:
    p_values->flag_carry = 1;
    break;
  case k_dey:
    if (p_values->reg_y != k_value_unknown) {
      p_values->reg_y = (uint8_t) (p_values->reg_y - 1);
    }
    break;
  case k_txa:
    p_values->reg_a = p_values->reg_x;
    break;
  case k_tya:
    p_values->reg_a = p_values->reg_y;
    break;
  case k_ldy:
    if ((opmode == k_imm) && (!is_dynamic_operand)) {
      p_values->reg_y = operand_6502;
    } else {
      p_values->reg_y = k_value_unknown;
    }
    break;
  case k_ldx:
    if ((opmode == k_imm) && !is_dynamic_operand) {
      p_values->reg_x = operand_6502;
    } else {
      p_values->reg_x = k_value_unknown;
    }
    break;
  case k_tay:
    p_values->reg_y = p_values->reg_a;
    break;
  case k_lda:
    if ((opmode == k_imm) && !is_dynamic_operand) {
      p_values->reg_a = operand_6502;
    } else {
      p_values->reg_a = k_value_unknown;
    }
    break;
  case k_tax:
    p_values->reg_x = p_values->reg_a;
    break;
  case k_iny:
    if (p_values->reg_y != k_value_unknown) {
      p_values->reg_y = (uint8_t) (p_values->reg_y + 1);
    }
    break;
  case k_dex:
    if (p_values->reg_x != k_value_unknown) {
      p_values->reg_x = (uint8_t) (p_values->reg_x - 1);
    }
    break;
  case k_cld:
    p_values->flag_decimal = 0;
    break;
  case k_inx:
    if (p_values->reg_x != k_value_unknown) {
      p_values->reg_x = (uint8_t) (p_values->reg_x + 1);
    }
    break;
  case k_sed:
    p_values->flag_decimal = 1;
    break;
  case k_plp:
    p_values->flag_carry = k_value_unknown;
    p_values->flag_decimal = k_value_unknown;
    break;
  default:
    switch (opreg) {
    case k_a:
      p_values->reg_a = k_value_unknown;
      break;
    case k_x:
      p_values->reg_x = k_value_unknown;
      break;
    case k_y:
      p_values->reg_y = k_value_unknown;
      break;
    default:
      break;
    }
    if (changes_carry) {
      p_values->flag_carry = k_value_unknown;
    }
    break;
  }
}

#endif
