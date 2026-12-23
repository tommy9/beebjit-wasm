/* Private, single-machine embedding ABI. No main(), SDL or host event loop.
 * The ES module wrapper validates external inputs and owns scheduling. */
#include "bbc.h"
#include "config.h"
#include "cpu_driver.h"
#include "state_6502.h"
#include "video.h"
#include "util.h"
#include "render.h"
#include "keyboard.h"
#include "disc_drive.h"
#include "disc.h"
#include "sound.h"
#include "via.h"
#include <stdio.h>

#include <stdint.h>
#include <malloc.h>
#include <stdlib.h>
#include <string.h>

enum { k_web_b = 0, k_web_b_no_gxr = 1, k_web_master = 2,
       k_web_owlet_b = 3, k_web_owlet_b_no_gxr = 4, k_web_native_b = 5 };
enum { k_web_os_slot = 16, k_web_rom_count = 17 };
static struct bbc_struct* s_machine;
static uint8_t s_os[k_bbc_rom_size];
static char s_options[100];
static int s_stopped;
static int s_fast_clock;
static uint32_t s_profile;
static int s_basic_supported;
static uint8_t* s_frame;
static uint32_t s_frame_sequence, s_frame_valid, s_frame_warmup, s_frame_rgba;
static uint64_t s_frame_cycles;
static uint8_t s_keys[256];
static int s_disc_slot[2] = {-1,-1};
static const char* s_disc_paths[2][2] = {
  {"/web-drive0-a.ssd", "/web-drive0-b.ssd"},
  {"/web-drive1-a.ssd", "/web-drive1-b.ssd"}
};
enum { k_web_max_ssd = 80 * 10 * 256 };

/* Fixed-capacity mono PCM ring. Overflow discards oldest samples, never
 * stalls the CPU. No SharedArrayBuffer or browser audio device in WASM. */
enum { k_web_audio_capacity = 8192 };
static int16_t s_audio[k_web_audio_capacity];
static uint32_t s_audio_head, s_audio_count;
static int s_audio_capture;
void web_audio_samples(const int16_t* samples, uint32_t count) {
  if (!s_audio_capture) return;
  for (uint32_t i=0; i<count; ++i) {
    if (s_audio_count == k_web_audio_capacity) {
      s_audio_head = (s_audio_head+1) % k_web_audio_capacity;
      --s_audio_count;
    }
    s_audio[(s_audio_head+s_audio_count) % k_web_audio_capacity] = samples[i];
    ++s_audio_count;
  }
}
int web_audio_capture(uint32_t enabled) {
  if (!s_machine || enabled > 1) return -1;
  if (enabled) sound_web_activate(bbc_get_sound(s_machine));
  s_audio_capture = enabled;
  s_audio_head = s_audio_count = 0;
  return 0;
}
uint32_t web_audio_read(int16_t* out, uint32_t capacity) {
  if (!out) return 0;
  uint32_t count = capacity < s_audio_count ? capacity : s_audio_count;
  for (uint32_t i=0; i<count; ++i) {
    out[i] = s_audio[s_audio_head];
    s_audio_head = (s_audio_head+1) % k_web_audio_capacity;
  }
  s_audio_count -= count;
  return count;
}

void web_frame_ready(struct bbc_struct* bbc, int clear) {
  if (!s_frame || bbc != s_machine) return;
  struct render_struct* render = bbc_get_render(bbc);
  if (s_frame_warmup) {
    s_frame_warmup = 0;
  } else {
    render_process_full_buffer(render);
    /* Copy the completed native frame. Convert only if a JS client
     * consumes it; turbo may coalesce many snapshots before a draw. */
    memcpy(s_frame, render_get_buffer(render), render_get_buffer_size(render));
    s_frame_rgba = 0;
    s_frame_cycles = bbc_get_cycles(bbc);
    ++s_frame_sequence;
    s_frame_valid = 1;
  }
  if (clear) render_clear_buffer(render);
}

int web_display(uint32_t enabled) {
  if (!s_machine || enabled > 1) return -1;
  if (enabled && !s_frame) {
    s_frame = util_malloc(render_get_buffer_size(bbc_get_render(s_machine)));
    s_frame_valid = 0;
    s_frame_warmup = 1;
    video_web_enable(bbc_get_video(s_machine), 1);
    video_web_set_fast(bbc_get_video(s_machine), s_fast_clock);
  } else if (!enabled && s_frame) {
    video_web_enable(bbc_get_video(s_machine), 0);
    util_free(s_frame);
    s_frame = NULL;
    s_frame_valid = 0;
  }
  return 0;
}
uint32_t web_frame_sequence(void) { return s_frame_valid ? s_frame_sequence : 0; }
uint64_t web_frame_cycles(void) { return s_frame_cycles; }
uint32_t web_frame_width(void) { return s_machine ? render_get_width(bbc_get_render(s_machine)) : 0; }
uint32_t web_frame_height(void) { return s_machine ? render_get_height(bbc_get_render(s_machine)) : 0; }
const uint8_t* web_frame_data(void) {
  if (!s_frame_valid) return NULL;
  if (!s_frame_rgba) {
    uint32_t* pixels = (uint32_t*)s_frame;
    uint32_t count = render_get_buffer_size(bbc_get_render(s_machine)) / 4;
    for (uint32_t i=0; i<count; ++i) {
      uint32_t p = pixels[i]; /* LE ARGB integer -> RGBA bytes */
      pixels[i] = 0xff000000 | (p & 0x0000ff00) |
                  ((p & 0xff) << 16) | ((p >> 16) & 0xff);
    }
    s_frame_rgba = 1;
  }
  return s_frame;
}

/* Core key numbers are private. JS maps finite logical BBC key names to
 * these codes, merging aliases for the same physical matrix switch. */
int web_key(uint32_t key, uint32_t down) {
  if (!s_machine || key > 254 || down > 1) return -1;
  if (s_keys[key] == down) return 0;
  s_keys[key] = down;
  struct keyboard_struct* k = bbc_get_keyboard(s_machine);
  if (down) keyboard_system_key_pressed(k, key);
  else keyboard_system_key_released(k, key);
  keyboard_read_queue(k);
  return 0;
}
void web_release_keys(void) {
  if (!s_machine) return;
  /* Release only keys owned by this API. In particular a paused/reset
   * state notification or canvas blur must not release MOS autoboot's
   * synthetic SHIFT, which has its own guest-cycle timer. */
  for (uint32_t key=0; key<255; ++key)
    if (s_keys[key]) (void)web_key(key, 0);
}
static struct disc_drive_struct* web_drive(uint32_t drive) {
  if (!s_machine || drive > 1) return NULL;
  return drive ? bbc_get_drive_1(s_machine) : bbc_get_drive_0(s_machine);
}
int web_drive_spinning(uint32_t drive) {
  struct disc_drive_struct* d = web_drive(drive);
  return d ? disc_drive_is_spinning(d) : -1;
}
int web_mount_ssd(uint32_t drive, const uint8_t* bytes, uint32_t len, uint32_t protect) {
  struct disc_drive_struct* d = web_drive(drive);
  if (!d || !bytes || len < 512 || len > k_web_max_ssd || len % 256 || protect > 1) return -1;
  if (disc_drive_is_spinning(d)) return -2;
  int old = s_disc_slot[drive], slot = old == 0 ? 1 : 0;
  const char* path = s_disc_paths[drive][slot];
  FILE* f = fopen(path, "wb");
  if (!f) return -3;
  size_t written = fwrite(bytes, 1, len, f);
  int closed = fclose(f);
  if (written != len || closed) { remove(path); return -3; }
  if (bbc_web_mount_ssd(s_machine, drive, path, protect)) {
    remove(path); return -3;
  }
  s_disc_slot[drive] = slot;
  if (old >= 0) remove(s_disc_paths[drive][old]);
  return 0;
}
int web_eject_ssd(uint32_t drive) {
  struct disc_drive_struct* d = web_drive(drive);
  if (!d) return -1;
  if (disc_drive_is_spinning(d)) return -2;
  if (bbc_web_mount_ssd(s_machine, drive, NULL, 1)) return -3;
  if (s_disc_slot[drive] >= 0) remove(s_disc_paths[drive][s_disc_slot[drive]]);
  s_disc_slot[drive] = -1;
  return 0;
}
int web_disc_size(uint32_t drive) {
  struct disc_drive_struct* d = web_drive(drive);
  if (!d || s_disc_slot[drive] < 0) return -1;
  if (disc_drive_is_spinning(d)) return -2;
  struct disc_struct* disc = disc_drive_get_disc(d);
  disc_flush_writes(disc);
  uint64_t len = util_file_get_size(disc_get_file(disc));
  return len <= k_web_max_ssd ? (int)len : -3;
}
int web_export_ssd(uint32_t drive, uint8_t* out, uint32_t len) {
  int size = web_disc_size(drive);
  if (size < 0) return size;
  if (!out || len != (uint32_t)size) return -1;
  struct util_file* file = disc_get_file(disc_drive_get_disc(web_drive(drive)));
  util_file_seek(file, 0);
  return util_file_read(file, out, len) == len ? 0 : -3;
}

static int
web_profile(uint32_t profile, const char** names, int* ram, int* wd) {
  if (profile > k_web_native_b) return 0;
  if (profile == k_web_master) {
    config_apply_master_128_mos320(&names[k_web_os_slot], names, ram, wd);
  } else {
    names[k_web_os_slot] = "roms/os12.rom";
    int owlet = profile == k_web_owlet_b || profile == k_web_owlet_b_no_gxr;
    names[owlet ? 0xF : 0xC] = "roms/basic.rom";
    if (profile == k_web_native_b) {
      names[0xD] = "roms/DFS-0.9.rom";
      names[0xE] = "roms/gxr.rom";
    } else if (profile == k_web_b || profile == k_web_owlet_b) {
      names[0xD] = "roms/gxr.rom";
      names[0xE] = "roms/DFS-0.9.rom";
    } else {
      names[owlet ? 0xE : 0xD] = "roms/DFS-0.9.rom";
    }
  }
  return 1;
}

uint32_t web_abi_version(void) { return 6; }

/* Profile ROM identities (CRC32 of the padded 16KiB images). These are
 * compatibility fingerprints, not cryptographic trust/authentication.
 * Custom ROMs can still run through the low-level embedding API, but must
 * not use the BASIC workspace/signature protocol unless recognised. */
static int web_known_basic_roms(uint32_t profile, const uint8_t* roms) {
  static const uint32_t master[k_web_rom_count] = {
    [9] = 0x5e5d82ca, [10] = 0x1a831564, [11] = 0x1a4a1113,
    [12] = 0x805529c7, [13] = 0x10583dfe, [14] = 0xbdc9b5df,
    [15] = 0x353b46b0, [16] = 0xaa317ef5
  };
  uint32_t expected[k_web_rom_count] = {0};
  if (profile == k_web_master) {
    memcpy(expected, master, sizeof(expected));
  } else {
    const char* names[k_web_rom_count] = {0};
    int ram[k_bbc_num_roms] = {0}, wd = 0;
    if (!web_profile(profile, names, ram, &wd)) return 0;
    expected[16] = 0x3c14fc70;
    for (unsigned bank = 12; bank < 16; ++bank) {
      if (!names[bank]) continue;
      if (!strcmp(names[bank], "roms/basic.rom")) expected[bank] = 0x79434781;
      else if (!strcmp(names[bank], "roms/gxr.rom")) expected[bank] = 0xc26f198b;
      else if (!strcmp(names[bank], "roms/DFS-0.9.rom")) expected[bank] = 0x26f3b9f2;
    }
  }
  for (unsigned bank = 0; bank < k_web_rom_count; ++bank) {
    if (!expected[bank]) continue;
    uint32_t crc = util_crc32_finish(util_crc32_add(util_crc32_init(),
                            (uint8_t*)roms + bank * k_bbc_rom_size, k_bbc_rom_size));
    if (crc != expected[bank]) return 0;
  }
  return 1;
}

const char*
web_rom_name(uint32_t profile, uint32_t bank) {
  const char* names[k_web_rom_count] = {0};
  int ram[k_bbc_num_roms] = {0}, wd = 0;
  if (bank >= k_web_rom_count || !web_profile(profile, names, ram, &wd)) return NULL;
  return names[bank];
}

int
web_create(uint32_t profile, uint32_t backend, uint32_t features,
           const uint8_t* roms, uint32_t length) {
  const char* names[k_web_rom_count] = {0};
  int ram[k_bbc_num_roms] = {0}, wd = 0;
  int master = profile == k_web_master;
  if (s_machine || !roms || length != k_web_rom_count * k_bbc_rom_size ||
      backend > 1 || (features & ~15u) || (!backend && features) ||
      !web_profile(profile, names, ram, &wd)) return -1;

  /* Strings and OS bytes outlive bbc_create and all device accesses. */
  memcpy(s_os, roms + k_web_os_slot * k_bbc_rom_size, sizeof(s_os));
  s_options[0] = '\0';
  if (features & 1) strcat(s_options, ",wasm:regions");
  if (features & 2) strcat(s_options, ",wasm:bridge");
  if (features & 4) strcat(s_options, ",wasm:prefix");
  if (features & 8) strcat(s_options, ",wasm:rom-epoch");
  /* All devices start cycle-clocked; interactive fast mode selectively
   * switches system VIA T1 and decimates video rendering. */
  s_machine = bbc_create(backend ? k_cpu_mode_wasmjit : k_cpu_mode_interp,
                         master, master, s_os, wd, 0, 0, 0, 1, 1, 0, 0,
                         s_options, "");
  if (!s_machine) return -2;
  video_set_headless(bbc_get_video(s_machine), 1);
  bbc_web_reset(s_machine, 1);
  for (uint32_t bank = 0; bank < k_bbc_num_roms; ++bank) {
    if (names[bank]) bbc_load_rom(s_machine, bank,
                                 (uint8_t*)roms + bank * k_bbc_rom_size);
    if (ram[bank]) bbc_make_sideways_ram(s_machine, bank);
  }
  s_profile = profile;
  s_basic_supported = web_known_basic_roms(profile, roms);
  s_stopped = 0;
  return 0;
}

/* Only the interactive scheduler opts in. Finite runs and BASIC boot
 * always restore cycle-clocked T1 before executing instructions. */
int web_set_fast_clock(uint32_t enabled) {
  if (!s_machine || enabled > 1) return -1;
  if (s_fast_clock == (int)enabled) return 0;
  s_fast_clock = enabled;
  via_set_t1_wall_clock(bbc_get_sysvia(s_machine), enabled);
  video_web_set_fast(bbc_get_video(s_machine), enabled);
  if (s_frame && !enabled) s_frame_warmup = 1;
  return 0;
}

int web_advance_wall_clock(uint32_t us) {
  if (!s_machine || us > 50000) return -1;
  if (s_fast_clock && us) {
    via_apply_wall_time_delta(bbc_get_sysvia(s_machine), us);
    video_web_advance_clock(bbc_get_video(s_machine), us);
  }
  return 0;
}

int web_reset(uint32_t hard) {
  if (!s_machine || hard > 1) return -1;
  web_set_fast_clock(0);
  web_release_keys();
  s_audio_head = s_audio_count = 0;
  bbc_web_reset(s_machine, hard);
  if (hard && s_frame) {
    s_frame_valid = 0; s_frame_warmup = 1;
    video_web_enable(bbc_get_video(s_machine), 1);
  }
  s_stopped = 0;
  return 0;
}

int web_reset_autoboot(void) {
  if (!s_machine || s_disc_slot[0] < 0) return -1;
  bbc_set_autoboot(s_machine, 1);
  int ret = web_reset(1);
  bbc_set_autoboot(s_machine, 0);
  return ret;
}

void web_destroy(void) {
  if (s_machine) {
    web_set_fast_clock(0);
    web_display(0);
    web_audio_capture(0);
    web_release_keys();
    /* A power-on reset stops the disc controller and other devices first. */
    bbc_web_reset(s_machine, 1);
    bbc_destroy(s_machine);
    s_machine = NULL;
    for (int d=0; d<2; ++d) {
      if (s_disc_slot[d] >= 0) remove(s_disc_paths[d][s_disc_slot[d]]);
      s_disc_slot[d] = -1;
    }
    s_frame_sequence = 0;
  }
  s_stopped = 0;
  s_basic_supported = 0;
}

uint64_t web_cycles(void) { return s_machine ? bbc_get_cycles(s_machine) : 0; }

int web_run(uint32_t cycles) {
  if (!s_machine || !cycles || cycles > 1000000) return -1;
  if (s_stopped) return 1;
  if (bbc_web_run_slice(s_machine, cycles) == 0xFFFFFFFE) return 0;
  s_stopped = 1;
  return 1;
}

static int
web_valid_range(uint32_t addr, uint32_t len) {
  if (addr > 0xFFFF || len > 0x10000 - addr) return 0;
  /* No hardware register accesses. The API is an observational peek. */
  if (len && addr < 0xFF00 && addr + len > 0xFC00) return 0;
  return 1;
}

int web_read(uint32_t addr, uint32_t len, uint8_t* out) {
  if (!s_machine || !out || !web_valid_range(addr, len)) return -1;
  memcpy(out, bbc_get_mem_read(s_machine) + addr, len);
  return 0;
}

int web_read_view(uint32_t view, uint32_t addr, uint32_t len, uint8_t* out) {
  if (!s_machine || !out || !web_valid_range(addr, len)) return -1;
  return bbc_web_read_view(s_machine, view, addr, len, out);
}

/* CRTC registers and wrap, plus current raw hardware paging latches. */
int web_video_state(uint8_t* out) {
  if (!s_machine || !out) return -1;
  struct video_struct* video = bbc_get_video(s_machine);
  video_get_crtc_registers(video, out);
  uint32_t wrap = video_web_screen_wrap(video);
  out[18] = wrap & 255;
  out[19] = wrap >> 8;
  out[20] = bbc_get_romsel(s_machine);
  out[21] = bbc_get_acccon(s_machine);
  out[22] = video_get_ula_control(video);
  video_get_ula_full_palette(video, out + 23);
  return 0;
}

int web_screen_read(uint8_t* out, uint32_t capacity) {
  if (!s_machine || !out) return -1;
  return video_web_screen_read(bbc_get_video(s_machine), out, capacity);
}

int web_write(uint32_t addr, uint32_t len, const uint8_t* data) {
  if (!s_machine || !data || !web_valid_range(addr, len) ||
      !bbc_web_can_write_main(s_machine, addr + len)) return -1;
  bbc_set_memory_block(s_machine, (uint16_t)addr, len, (uint8_t*)data);
  return 0;
}

int web_registers(uint8_t* out) {
  uint16_t pc;
  if (!s_machine || !out) return -1;
  state_6502_get_registers(bbc_get_6502(s_machine), out, out+1, out+2,
                           out+3, out+4, &pc);
  out[5] = pc & 255;
  out[6] = pc >> 8;
  return 0;
}

/* Legacy Owlet/BBCMicrobot holds only the RAM, CPU, writable CRTC
 * registers and ULA. Apply after a clean MOS boot; do not use forced
 * RAM writes to access I/O registers. Preserve booted peripherals,
 * reconstruct ROMSEL from the MOS copy and screen wrap from MODE. */
int web_restore_legacy(const uint8_t* in, uint32_t len) {
  if (!s_machine || !s_basic_supported || s_profile == k_web_master ||
      !in || len != 0x8000 + 7 + 16 + 1 + 16) return -1;
  const uint8_t* cpu = in + 0x8000;
  const uint8_t* crtc = cpu + 7;
  const uint8_t* palette = crtc + 17;
  struct video_struct* video = bbc_get_video(s_machine);
  static const uint8_t wrap_bits[] = {0x20,0x20,0x20,0,0x30,0x30,0x10,0};
  /* Unlock the normal CRTC write paths so their derived timing state is
   * updated too; R16/R17 are read-only light pen registers. */
  bbc_set_memory_block(s_machine, 0, 0x8000, (uint8_t*)in);
  bbc_sideways_select(s_machine, in[0xf4]);
  bbc_set_IC32(s_machine, (bbc_get_IC32(s_machine) & ~0x30) |
                        wrap_bits[in[0x355] & 7]);
  video_set_ula_control(video, crtc[16]);
  for (uint8_t r = 0; r < 16; ++r) {
    video_crtc_write(video, 0, r);
    video_crtc_write(video, 1, crtc[r]);
  }
  video_set_ula_full_palette(video, palette);
  state_6502_set_registers(bbc_get_6502(s_machine), cpu[0], cpu[1], cpu[2],
                          cpu[3], cpu[4], cpu[5] | (cpu[6] << 8));
  if (s_frame) {
    s_frame_valid = 0; s_frame_warmup = 1;
    video_web_enable(video, 1);
  }
  s_audio_head = s_audio_count = 0;
  s_stopped = 0;
  return 0;
}

/* Private test instrumentation, not public API. Counts live heap allocations
 * rather than WASM memory high-water size, which cannot shrink. */
uint32_t web_allocated_bytes(void) {
  return (uint32_t)mallinfo().uordblks;
}
uint64_t web_jit_cycles(void) {
  uint64_t compilations = 0, cycles = 0;
  if (s_machine) {
    struct cpu_driver* cpu = bbc_get_cpu_driver(s_machine);
    cpu->p_funcs->get_custom_counters(cpu, &compilations, &cycles);
  }
  return cycles;
}

/* BBC BASIC II and IV foreground workspace, verified with real numbered
 * input, TOP/LOMEM/HIMEM queries, and ordinary RUN. Limit this protocol
 * to a freshly booted empty BASIC prompt; do not install over a live
 * program, INPUT, OSCLI, or a pending keyboard command. */
enum {
  k_basic_lomem = 0x00, k_basic_vartop = 0x02,
  k_basic_himem = 0x06, k_basic_top = 0x12, k_basic_page = 0x18,
  k_basic_min_headroom = 256
};
static uint16_t web_word(const uint8_t* mem, uint32_t addr) {
  return (uint16_t)(mem[addr] | (mem[addr + 1] << 8));
}
static uint32_t web_ring_read(void) {
  return s_profile == k_web_master ? 0x2d7 : 0x2d8;
}
static uint32_t web_ring_write(void) {
  return s_profile == k_web_master ? 0x2e0 : 0x2e1;
}

/* The two outer return addresses are the BASIC prompt -> line reader ->
 * OSWORD 0 chain. S=&F3 and PC at one of the instruction boundaries of
 * the MOS foreground RDCH polling loop, not an IRQ or arbitrary screen
 * prompt. Check ROMSEL and the empty freshly-initialised workspace too. */
static int web_basic_prompt(void) {
  if (!s_machine || s_stopped || !s_basic_supported) return 0;
  const uint8_t* m = bbc_get_mem_read(s_machine);
  int master = s_profile == k_web_master;
  uint8_t a, x, y, sp, p;
  uint16_t pc;
  state_6502_get_registers(bbc_get_6502(s_machine), &a, &x, &y, &sp, &p, &pc);
  if (sp != 0xf3 || x != 0 ||
      (master ? (bbc_get_romsel(s_machine) & 0x8f) != 12 :
                (bbc_get_romsel(s_machine) & 3) !=
                ((s_profile == k_web_owlet_b || s_profile == k_web_owlet_b_no_gxr) ? 3 : 0))) return 0;
  if (master) {
    if (web_word(m, 0x1fc) != 0xba8c || web_word(m, 0x1fe) != 0x8f96) return 0;
    if (pc != 0xe7e1 && pc != 0xe7e4 && pc != 0xe7e6 && pc != 0xe7e8) return 0;
  } else {
    if (web_word(m, 0x1fc) != 0xbc1f || web_word(m, 0x1fe) != 0x8b0a) return 0;
    if (pc != 0xdeed && pc != 0xdef0 && pc != 0xdef2 && pc != 0xdef4) return 0;
  }
  uint32_t page = m[k_basic_page] << 8;
  uint32_t himem = web_word(m, k_basic_himem);
  /* Expected PAGE minima are profile-specific; the actual booted value
   * determines placement. HIMEM is the real BASIC upper bound. */
  uint32_t min_page = master ? 0xe00 : ((s_profile == k_web_b || s_profile == k_web_owlet_b) ? 0x1c00 : 0x1900);
  if (page < min_page || page + 2 + k_basic_min_headroom > himem ||
      himem > 0x8000 || web_word(m, 4) != himem ||
      !bbc_web_can_write_main(s_machine, himem)) return 0;
  if (m[page] != 0x0d || m[page+1] != 0xff ||
      web_word(m, k_basic_top) != page + 2 ||
      web_word(m, k_basic_lomem) != page + 2 ||
      web_word(m, k_basic_vartop) != page + 2) return 0;
  return 1;
}

int web_basic_supported(void) { return s_machine && s_basic_supported; }

/* 1 ready; 0 keep running; -1 unrecognised ROMs. */
int web_basic_ready(void) {
  if (!web_basic_supported()) return -1;
  if (!web_basic_prompt()) return 0;
  const uint8_t* m = bbc_get_mem_read(s_machine);
  uint8_t rd = m[web_ring_read()], wr = m[web_ring_write()];
  return rd >= 0xe0 && wr == rd;
}

static int web_basic_valid(const uint8_t* bytes, uint32_t len) {
  if (!bytes || len < 2 || len > 0x8000) return 0;
  uint32_t i = 0;
  int previous = -1;
  while (i < len) {
    if (bytes[i] != 0x0d || len - i < 2) return 0;
    if (bytes[i+1] == 0xff) return len - i == 2;
    if (len - i < 4 || bytes[i+1] >= 0x80) return 0;
    int line = (bytes[i+1] << 8) | bytes[i+2];
    uint32_t size = bytes[i+3];
    if (line <= previous || size < 4 || size > len - i) return 0;
    for (uint32_t j = i + 4; j < i + size; ++j)
      if (bytes[j] == 0x0d) return 0;
    previous = line;
    i += size;
  }
  return 0;
}

static void web_basic_set_word(uint32_t addr, uint32_t value) {
  bbc_memory_write(s_machine, (uint16_t)addr, value & 0xff);
  bbc_memory_write(s_machine, (uint16_t)(addr+1), value >> 8);
}

/* All checks occur before any guest write. On success the program and
 * workspace match a newly entered program; normal MOS input consumes RUN.
 * Reserve one ring slot and leave conservative workspace/stack headroom.
 * Return -1 not ready, -2 malformed, -3 capacity, -4 invalid/full ring. */
int web_basic_install(const uint8_t* bytes, uint32_t len) {
  if (!web_basic_valid(bytes, len)) return -2;
  if (!web_basic_prompt()) return -1;
  const uint8_t* m = bbc_get_mem_read(s_machine);
  uint32_t page = m[k_basic_page] << 8;
  uint32_t himem = web_word(m, k_basic_himem);
  uint32_t top = page + len;
  if (top + k_basic_min_headroom > himem ||
      !bbc_web_can_write_main(s_machine, top)) return -3;
  uint32_t rd = m[web_ring_read()], wr = m[web_ring_write()];
  if (rd < 0xe0 || wr < 0xe0 || ((rd - wr - 1) & 31) < 4) return -4;
  if (rd != wr) return -1;

  bbc_set_memory_block(s_machine, (uint16_t)page, len, (uint8_t*)bytes);
  web_basic_set_word(k_basic_top, top);
  web_basic_set_word(k_basic_lomem, top);
  web_basic_set_word(k_basic_vartop, top);
  static const uint8_t run[] = { 'R', 'U', 'N', 0x0d };
  for (unsigned i = 0; i < sizeof(run); ++i) {
    bbc_memory_write(s_machine, (uint16_t)(0x300 + wr), run[i]);
    wr = 0xe0 | ((wr + 1) & 31);
  }
  /* Publish the tail only after all bytes have been installed. */
  bbc_memory_write(s_machine, (uint16_t)web_ring_write(), wr);
  return 0;
}
