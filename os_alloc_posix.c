#include "os_alloc.h"

#include "log.h"
#include "util.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include <sys/mman.h>

struct os_alloc_mapping {
  void *p_addr;
  size_t size;
#ifdef BEEBJIT_WEB_API
  int owns_mapping;
#endif
};

#ifdef __EMSCRIPTEN__
struct {
  intptr_t handle;
  void *p_addr;
} s_emscripten_maps[32];

static void emscripten_register_map(intptr_t handle, void *p_addr) {
  int i;
  for (i = 0; i < 32; ++i) {
    if (s_emscripten_maps[i].handle == 0) {
      s_emscripten_maps[i].handle = handle;
      s_emscripten_maps[i].p_addr = p_addr;
      return;
    }
  }
  util_bail("emscripten_register_map: too many maps");
}

static void *emscripten_find_map(intptr_t handle) {
  int i;
  for (i = 0; i < 32; ++i) {
    if (s_emscripten_maps[i].handle == handle) {
      return s_emscripten_maps[i].p_addr;
    }
  }
  return NULL;
}

static void emscripten_unregister_map(intptr_t handle) {
  int i;
  for (i = 0; i < 32; ++i) {
    if (s_emscripten_maps[i].handle == handle) {
      s_emscripten_maps[i].handle = 0;
      s_emscripten_maps[i].p_addr = NULL;
      return;
    }
  }
}
#endif

void *os_alloc_get_aligned(size_t alignment, size_t size) {
  int ret;
  void *p_alloc = NULL;

  ret = posix_memalign(&p_alloc, alignment, size);
  if (ret != 0) {
    util_bail("posix_memalign failed");
  }

  return p_alloc;
}

void os_alloc_free_aligned(void *p) { free(p); }

intptr_t os_alloc_get_memory_handle(size_t size) {
  int fd;
  int ret;
  char file_name[19];

  (void)strcpy(file_name, "/tmp/beebjitXXXXXX");
  fd = mkstemp(file_name);
  if (fd < 0) {
    util_bail("mkstemp failed");
  }

  ret = unlink(file_name);
  if (ret != 0) {
    util_bail("unlink failed");
  }

  ret = ftruncate(fd, size);
  if (ret != 0) {
    util_bail("ftruncate failed");
  }

  return fd;
}

void os_alloc_free_memory_handle(intptr_t h) {
  int fd = (int)h;
  int ret = close(fd);
  if (ret != 0) {
    util_bail("close failed");
  }
#ifdef __EMSCRIPTEN__
  emscripten_unregister_map(h);
#endif
}

void *os_alloc_get_mapping_addr(struct os_alloc_mapping *p_mapping) {
  return p_mapping->p_addr;
}

struct os_alloc_mapping *os_alloc_get_mapping_from_handle(intptr_t handle,
                                                          void *p_addr,
                                                          size_t offset,
                                                          size_t size) {
  void *p_map;
  int map_flags = 0;
  int try_huge = 0;
  int map_prot = (PROT_READ | PROT_WRITE);

  struct os_alloc_mapping *p_ret =
      util_mallocz(sizeof(struct os_alloc_mapping));

  (void)try_huge;

/* macOS lacks MAP_HUGETLB. */
#ifdef MAP_HUGETLB
  if ((size % (2 * 1024 * 1024)) == 0) {
    try_huge = 1;
    map_flags |= MAP_HUGETLB;
  }
#endif

  if (handle == -1) {
    map_flags |= (MAP_PRIVATE | MAP_ANONYMOUS);
  } else {
#ifdef __EMSCRIPTEN__
    /* Check if we already have a buffer for this handle. */
    void *p_existing = emscripten_find_map(handle);
    if (p_existing) {
      p_ret->p_addr = (void *)((uintptr_t)p_existing + offset);
      p_ret->size = size;
      /* We don't mmap, just alias. user must be careful not to free it via
       * munmap? */
      /* Actually os_alloc_free_mapping calls munmap. */
      /* We should probably mmap it if possible, but we can't. */
      /* So os_alloc_free_mapping needs to know NOT to munmap aliases? */
      /* Or we just don't care about freeing leaks on web for now for global
       * memory. */
      return p_ret;
    } else {
      /* Pass through to below to allocate, then register. */
      /* Requires caller to have allocated handle via os_alloc_get_memory_handle
         which we will hook next? */
      /* No, os_alloc_get_memory_handle returns a fd. We allocate the backing
         store on the FIRST mapping. */
    }

    /* Emscripten doesn't support MAP_SHARED with file descriptors well in this
     * context. */
    /* Just use anonymous memory. */
    map_flags |= (MAP_PRIVATE | MAP_ANONYMOUS);
    /* We keep the handle to register it below. */
    /* handle = -1; */
#else
    map_flags |= MAP_SHARED;
#endif
  }

#ifdef __EMSCRIPTEN__
  /* Ignore requested address, let Emscripten choose. */
  p_addr = NULL;
#endif

  p_map = mmap(p_addr, size, map_prot, map_flags, (handle == -1) ? -1 : handle,
               offset);

#ifdef __EMSCRIPTEN__
  if (handle != -1 && p_map != MAP_FAILED) {
    // If this is the first mapping (offset 0), register it as the base.
    // But what if first mapping is offset 0?
    // bbc.c maps raw at offset 0.
    if (offset == 0) {
      emscripten_register_map(handle, p_map);
    }
  }
#endif
/* macOS lacks MAP_HUGETLB. */
#ifdef MAP_HUGETLB
  if (try_huge) {
    if (p_map == MAP_FAILED) {
      map_flags &= ~MAP_HUGETLB;
      p_map = mmap(p_addr, size, map_prot, map_flags, handle, offset);
      /* MAP_HUGETLB needs pre-reserved pages (vm.nr_hugepages), which most
       * systems don't have. Ask for transparent huge pages instead.
       */
      if (p_map != MAP_FAILED) {
        if (madvise(p_map, size, MADV_HUGEPAGE) == 0) {
          log_do_log(k_log_misc, k_log_info, "used MADV_HUGEPAGE");
        }
      }
    } else {
      log_do_log(k_log_misc, k_log_info, "used MAP_HUGETLB");
    }
  }
#endif
  if (p_map == MAP_FAILED) {
    fprintf(stderr,
            "mmap failed: addr=%p, size=%zu, prot=%x, flags=%x, handle=%ld, "
            "offset=%zu\n",
            p_addr, size, map_prot, map_flags, (long)handle, offset);
    perror("mmap error");
    util_bail("mmap failed");
  }

  if ((p_addr != NULL) && (p_map != p_addr)) {
#ifndef __EMSCRIPTEN__
    util_bail("mmap in wrong location (expected %p, got %p)"
              ", heap %p binary %p",
              p_addr, p_map, p_ret, os_alloc_get_mapping_from_handle);
#endif
  }

  p_ret->p_addr = p_map;
  p_ret->size = size;
#ifdef BEEBJIT_WEB_API
  p_ret->owns_mapping = 1;
#endif

  return p_ret;
}

struct os_alloc_mapping *os_alloc_get_mapping(void *p_addr, size_t size) {
  return os_alloc_get_mapping_from_handle(-1, p_addr, 0, size);
}

void os_alloc_free_mapping(struct os_alloc_mapping *p_mapping) {
  int ret;

  void *p_addr = p_mapping->p_addr;
  size_t size = p_mapping->size;

#ifdef BEEBJIT_WEB_API
  if (p_mapping->owns_mapping && munmap(p_addr, size) != 0) {
    util_bail("munmap failed");
  }
  (void)ret;
#elif defined(__EMSCRIPTEN__)
  (void)ret;
  (void)p_addr;
  (void)size;
  /* If this is an alias, we shouldn't munmap it if it's not the owner.
   * But we don't track ownership easily.
   * However, bbc.c frees specific mappings.
   * If we munmap the backing store, aliases point to invalid memory.
   * If we munmap an alias that was just a pointer arithmetic, munmap might fail
   * or unmap the backing! Emscripten munmap on a pointer that wasn't retured by
   * mmap might fail. The base pointer WAS returned by mmap. If p_addr is
   * offset, munmap might unmap the middle of the block?
   *
   * For the main memory (raw + read), they are allocated once and exist for the
   * lifetime.
   * bbc.c frees specific small mappings in page_rom.
   *
   * Let's assuming checking if it's a registered base?
   */
  /* Implementation detail: if we returned an alias pointer (existing + offset),
     munmap on it might be dangerous.
     But in this specific case, p_mem_raw and p_mem_read are mapped at offset 0.
     So they are the SAME address.
     Double munmap?
     First munmap succeeds. Second munmap fails?
     We should avoid double free.
   */
  /* Simple hack: don't munmap on web. The browser cleans up on exit/reload. */
#else
  ret = munmap(p_addr, size);
  if (ret != 0) {
    util_bail("munmap failed");
  }
#endif

  util_free(p_mapping);
}

void os_alloc_make_mapping_read_only(void *p_addr, size_t size) {
#ifndef __EMSCRIPTEN__
  int ret = mprotect(p_addr, size, PROT_READ);
  if (ret != 0) {
    util_bail("mprotect R failed @%p", p_addr);
  }
#endif
}

void os_alloc_make_mapping_read_write(void *p_addr, size_t size) {
#ifndef __EMSCRIPTEN__
  int ret = mprotect(p_addr, size, (PROT_READ | PROT_WRITE));
  if (ret != 0) {
    util_bail("mprotect RW failed @%p", p_addr);
  }
#endif
}

void os_alloc_make_mapping_read_write_exec(void *p_addr, size_t size) {
#ifndef __EMSCRIPTEN__
  int ret = mprotect(p_addr, size, (PROT_READ | PROT_WRITE | PROT_EXEC));
  if (ret != 0) {
    util_bail("mprotect RWX failed @%p", p_addr);
  }
#endif
}

void os_alloc_make_mapping_read_exec(void *p_addr, size_t size) {
#ifndef __EMSCRIPTEN__
  int ret = mprotect(p_addr, size, (PROT_READ | PROT_EXEC));
  if (ret != 0) {
    util_bail("mprotect RX failed @%p", p_addr);
  }
#endif
}

void os_alloc_make_mapping_none(void *p_addr, size_t size) {
#ifndef __EMSCRIPTEN__
  int ret = mprotect(p_addr, size, PROT_NONE);
  if (ret != 0) {
    util_bail("mprotect N failed @%p", p_addr);
  }
#endif
}
