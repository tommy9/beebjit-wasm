#include "os_channel.h"
#include "util.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define WEB_CHANNEL_SIZE (1024 * 1024)

struct web_channel {
  uint8_t *buffer;
  uint32_t head;
  uint32_t tail;
  uint32_t size;
  /* Simple refcounting: 2 means open by both ends, 1 means one end closed, 0
   * means free. */
  int ref_count;
};

/* Defined in os_poller_web.c usually, but we need it here if we want to share
 * definitions. Actually, os_poller_web.c will just cast intptr_t to struct
 * web_channel*. */

void os_channel_create(intptr_t *p_handle_read, intptr_t *p_handle_write) {
  struct web_channel *p_channel = util_mallocz(sizeof(struct web_channel));
  p_channel->buffer = util_mallocz(WEB_CHANNEL_SIZE);
  p_channel->size = WEB_CHANNEL_SIZE;
  p_channel->ref_count = 2;

  *p_handle_read = (intptr_t)p_channel;
  *p_handle_write = (intptr_t)p_channel;
}

void os_channel_close(intptr_t handle) {
  struct web_channel *p_channel = (struct web_channel *)handle;
  if (p_channel) {
    p_channel->ref_count--;
    if (p_channel->ref_count <= 0) {
      util_free(p_channel->buffer);
      util_free(p_channel);
    }
  }
}

void os_channel_read(intptr_t handle, void *p_buffer, uint32_t size) {
  struct web_channel *p_channel = (struct web_channel *)handle;
  uint8_t *p_params_buffer = (uint8_t *)p_buffer;
  uint32_t i;

  for (i = 0; i < size; ++i) {
    if (p_channel->head == p_channel->tail) {
      /* Buffer empty. Since this is non-blocking (typically), we just return?
       * But os_channel_read contract is usually blocking or failing?
       * The existing Posix impl used read().
       * If we are simulating non-blocking, we should return if empty.
       * BUT the callers usually assume it reads 'size' bytes or fails.
       * Checking usage: bbc_client_receive_message calls util_channel_read.
       */
      break;
    }
    p_params_buffer[i] = p_channel->buffer[p_channel->tail];
    p_channel->tail = (p_channel->tail + 1) % p_channel->size;
  }
}

void os_channel_write(intptr_t handle, const void *p_buffer, uint32_t size) {
  struct web_channel *p_channel = (struct web_channel *)handle;
  const uint8_t *p_params_buffer = (const uint8_t *)p_buffer;
  uint32_t i;

  // Debug logging: log first byte of write every once in a while
  // or just log that a write happened.
  // Assuming 50Hz, this might be spammy, so conditionalize.
  /*
  static int write_count = 0;
  write_count++;
  if ((write_count % 100) == 0) {
    uint8_t msg_type = p_params_buffer[0];
    printf("Channel Write: %d bytes, Type %d, Head %d, Tail %d\n", size,
           msg_type, p_channel->head, p_channel->tail);
  }
  */

  for (i = 0; i < size; ++i) {
    uint32_t next_head = (p_channel->head + 1) % p_channel->size;
    if (next_head == p_channel->tail) {
      /* Full */
      util_bail("web_channel overflow");
    }
    p_channel->buffer[p_channel->head] = p_params_buffer[i];
    p_channel->head = next_head;
  }
}

void os_channel_get_handles(intptr_t *p_handle_read_ui,
                            intptr_t *p_handle_write_bbc,
                            intptr_t *p_handle_read_bbc,
                            intptr_t *p_handle_write_ui) {
  os_channel_create(p_handle_read_ui, p_handle_write_bbc);
  os_channel_create(p_handle_read_bbc, p_handle_write_ui);
}

void os_channel_free_handles(intptr_t read1, intptr_t write1, intptr_t read2,
                             intptr_t write2) {
  os_channel_close(read1);
  os_channel_close(write1);
  os_channel_close(read2);
  os_channel_close(write2);
}

/* Helpers for poller */
int web_channel_is_readable(intptr_t handle) {
  struct web_channel *p_channel = (struct web_channel *)handle;
  return p_channel->head != p_channel->tail;
}
