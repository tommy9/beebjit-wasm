#ifndef BEEBJIT_INTERP_H
#define BEEBJIT_INTERP_H

#include <stdint.h>

struct cpu_driver;
struct cpu_driver_funcs;
struct interp_struct;

struct cpu_driver* interp_create(struct cpu_driver_funcs* p_funcs,
                                 int is_65c12);

void interp_set_instruction_callback(
    struct interp_struct* p_interp,
    int (*instruction_callback)(void* p,
                                uint16_t next_pc,
                                uint8_t done_opcode,
                                uint16_t done_addr,
                                int next_is_irq,
                                int irq_pending),
    void* p_callback_context);

int64_t interp_enter_with_countdown(struct interp_struct* p_interp,
                                    int64_t countdown);
int interp_has_memory_written_callback(struct interp_struct* p_interp);

#ifdef __EMSCRIPTEN__
void interp_wasmjit_region_counters(struct cpu_driver* p_cpu_driver,
                                      uint64_t* regions, uint64_t* cycles);
void interp_wasmjit_region_profile(struct cpu_driver* p_cpu_driver,
                                    uint64_t* attempts, uint64_t* stale,
                                    double* base_ms, double* region_ms);

#ifdef WASM_DISPATCH_PROFILE
void interp_wasmjit_dispatch_profile(struct cpu_driver* cpu);
#endif
void interp_wasmjit_cyclic(struct cpu_driver* cpu, uint64_t* out, double* ms);
void interp_wasmjit_chaining(struct cpu_driver* cpu, uint64_t* out, double* ms);
void interp_wasmjit_liveness(struct cpu_driver* cpu, uint64_t* out);
void interp_wasmjit_region_adaptive(struct cpu_driver* cpu, uint64_t* out);

#endif

void interp_testing_unexit(struct interp_struct* p_interp);

#endif /* BEEBJIT_INTERP_H */
