#include "os_poller.h"
#include "util.h"
#include <assert.h>

/* Forward declaration from os_channel_web.c */
int web_channel_is_readable(intptr_t handle);

enum {
  k_os_poller_max_handles = 2,
};

struct os_poller_struct {
  intptr_t handles[k_os_poller_max_handles];
  int triggered[k_os_poller_max_handles];
  uint32_t num_used_handles;
};

struct os_poller_struct *os_poller_create() {
  struct os_poller_struct *p_poller =
      util_mallocz(sizeof(struct os_poller_struct));
  p_poller->num_used_handles = 0;
  return p_poller;
}

void os_poller_destroy(struct os_poller_struct *p_poller) {
  util_free(p_poller);
}

void os_poller_add_handle(struct os_poller_struct *p_poller, intptr_t handle) {
  uint32_t num_used_handles = p_poller->num_used_handles;

  if (num_used_handles == k_os_poller_max_handles) {
    util_bail("os_poller_add_handle out of handles");
  }

  p_poller->handles[num_used_handles] = handle;
  p_poller->triggered[num_used_handles] = 0;
  p_poller->num_used_handles++;
}

void os_poller_poll(struct os_poller_struct *p_poller) {
  uint32_t i;
  uint32_t num_used_handles = p_poller->num_used_handles;

  /* Check each handle for readability (non-blocking) */
  for (i = 0; i < num_used_handles; ++i) {
    p_poller->triggered[i] = web_channel_is_readable(p_poller->handles[i]);
  }
}

int os_poller_handle_triggered(struct os_poller_struct *p_poller,
                               uint32_t index) {
  assert(index < p_poller->num_used_handles);
  return p_poller->triggered[index];
}
