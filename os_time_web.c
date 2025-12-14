#include "os_time.h"

#include <emscripten.h>
#include <unistd.h>

#include "util.h"

struct os_time_sleeper {
  int dummy;
};

void os_time_setup_hi_res(void) {}

uint64_t os_time_get_us(void) {
  return (uint64_t)(emscripten_get_now() * 1000.0);
}

struct os_time_sleeper *os_time_create_sleeper(void) {
  struct os_time_sleeper *p_sleeper =
      util_mallocz(sizeof(struct os_time_sleeper));
  return p_sleeper;
}

void os_time_free_sleeper(struct os_time_sleeper *p_sleeper) {
  util_free(p_sleeper);
}

void os_time_sleeper_sleep_us(struct os_time_sleeper *p_sleeper, uint64_t us) {
  /* Busy wait or just return? For now, just return as we don't want to block
   * the browser thread. */
  /* Or use emscripten_sleep? But that requires ASYNCIFY. */
  /* Since we are single threaded and sliced, we shouldn't be sleeping much. */
  (void)p_sleeper;
  (void)us;
}
