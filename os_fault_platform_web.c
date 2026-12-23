#include "os_fault.h"
#include "os_fault_platform.h"

#include <stdlib.h>

void os_fault_platform_install_handlers(void) {}

void os_debug_trap(void) { /* __builtin_trap(); */ }

void os_fault_platform_install_sigint_handler(void) {}

void os_fault_register_handler(os_fault_callback_t p_fault_callback) {
  (void)p_fault_callback;
}

void os_fault_bail(void) { abort(); }

int os_fault_is_carry_flag_set(uintptr_t host_flags) {
  (void)host_flags;
  return 0;
}

int os_fault_is_overflow_flag_set(uintptr_t host_flags) {
  (void)host_flags;
  return 0;
}
