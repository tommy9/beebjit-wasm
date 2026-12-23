#include "bbc.h"
#include "config.h"
#include "cpu_driver.h"
#include "keyboard.h"
#include "interp.h"
#include "log.h"
#include "os_channel.h"
#include "os_poller.h"
#include "os_sound.h"
#include "os_terminal.h"
#include "os_thread.h"
#include "os_time.h"
#include "os_window.h"
#include "render.h"
#include "serial_ula.h"
#include "sound.h"
#include "state.h"
#include "state_6502.h"
#include "test.h"
#include "util.h"
#include "version.h"
#include "video.h"
#include "via.h"
#include "wd_fdc.h"

/* For asm_jit_is_default(). */
#include "asm/asm_jit.h"

#include <assert.h>
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum {
  k_max_discs_per_drive = 4,
  k_max_tapes = 4,
  k_max_keyboard_remaps = 16,
};

static int s_argc;
static const char **s_argv;

#ifndef __EMSCRIPTEN__
static void main_save_frame(const char *p_frames_dir, uint32_t save_frame_count,
                            uint64_t ticks, struct render_struct *p_render) {
  char file_name[256];
  struct util_file *p_file;
  uint32_t *p_buffer = render_get_buffer(p_render);
  uint32_t size = render_get_buffer_size(p_render);

  (void)snprintf(file_name, sizeof(file_name),
                 "%s/beebjit_frame_%d_%" PRIu64 ".bgra", p_frames_dir,
                 save_frame_count, ticks);
  p_file = util_file_open(&file_name[0], 1, 1);
  if (p_file == NULL) {
    util_bail("util_file_open failed");
  }

  util_file_write(p_file, p_buffer, size);

  util_file_close(p_file);
}
#endif

#ifdef __EMSCRIPTEN__
#include <emscripten.h>

static struct bbc_struct *g_p_bbc = NULL;
static struct os_window_struct *g_p_window = NULL;
static struct os_poller_struct *g_p_poller = NULL;
static struct render_struct *g_p_render = NULL;
static struct video_struct *g_p_video = NULL;
/* The core fast flag is the source of truth for both the UI and scheduling. */
static int g_web_last_fast_mode = -1;
/* Keep explicit -accurate sessions cycle-accurate even when fast-forwarding. */
static int g_web_realtime_keyboard = 1;
static int g_web_initial_fast = 0;

static void web_update_fast_mode_control(void) {
  int mode = bbc_get_fast_flag(g_p_bbc);
  if (mode != g_web_last_fast_mode) {
    if (g_web_realtime_keyboard) {
      via_set_t1_wall_clock(bbc_get_sysvia(g_p_bbc),
                           mode || g_web_initial_fast);
    }
    g_web_last_fast_mode = mode;
    EM_ASM(
        {
          var checkbox = document.getElementById('fastMode');
          if (checkbox) {
            checkbox.checked = !!$0;
            checkbox.disabled = false;
          }
        },
        mode);
  }
}

EMSCRIPTEN_KEEPALIVE
void set_web_fast_mode(int mode) {
  if (!g_p_bbc) {
    return;
  }
  bbc_set_fast_flag(g_p_bbc, !!mode);
  web_update_fast_mode_control();
  log_do_log(k_log_misc, k_log_info, "Web fast mode: %d", !!mode);
}

static void web_main_loop(void) {
  /* Use emscripten's high resolution timer to drive variable time steps. */
  static double s_last_time = 0.0;
  double now = emscripten_get_now();

  if (s_last_time == 0.0) {
    s_last_time = now;
    return;
  }

  /* delta is in milliseconds. */
  double delta_ms = now - s_last_time;
  s_last_time = now;

  /* Cap delta to avoid spiral of death if we get suspended.
   * 100ms is 5 frames at 50Hz.
   */
  if (delta_ms > 100.0) {
    delta_ms = 100.0;
  }

  /* Run CPU as fast as possible within our time budget.
   * We target using most of the frame time for emulation.
   * Reserve a little time for browser overhead (e.g. use 80-90% of delta).
   */
  double work_time_budget = delta_ms;
  /* If budget is huge (startup/resume), clamp individual slice. */
  if (work_time_budget > 12.0)
    work_time_budget = 12.0;

  double start_work = emscripten_get_now();
  int do_render_sync = 0;
  int do_clear = 0;

  double pending_full_render = 0;
  /* Poll all host events before emulating, without changing CPU pacing. */
  os_window_web_process_events(g_p_window);
  int fast = bbc_get_fast_flag(g_p_bbc);
  web_update_fast_mode_control();

  /* Don't carry realtime debt into or out of uncapped execution. */
  static double s_cycle_debt = 0.0;
  static int s_was_fast = 0;
  if (fast != s_was_fast) {
    s_cycle_debt = 0.0;
    s_was_fast = fast;
  }

  if (fast) {
    /* FAST MODE: Run uncapped within time budget */
    do {
      bbc_run_slice(g_p_bbc, 10000);

      /* DRAIN MESSAGE QUEUE */
      os_poller_poll(g_p_poller);
      if (os_poller_handle_triggered(g_p_poller, 0)) {
        struct bbc_message message;
        int do_full_render;
        int do_clear_after_paint;
        int do_ack_rendered;

        bbc_client_receive_message(g_p_bbc, &message);
        do_full_render = message.data[1];
        do_clear_after_paint = message.data[2];
        do_ack_rendered = message.data[4];

        if (message.data[0] == k_message_exited) {
          log_do_log(k_log_misc, k_log_info, "BBC exited");
          emscripten_cancel_main_loop();
          return;
        }
        if (message.data[0] == k_message_vsync) {
          if (do_full_render)
            pending_full_render = 1;
          if (do_clear_after_paint)
            do_clear = 1;
          do_render_sync = 1;
          if (do_ack_rendered) {
            message.data[0] = k_message_render_done;
            bbc_client_send_message(g_p_bbc, &message);
          }
        }
      }
    } while ((emscripten_get_now() - start_work) < work_time_budget);

  } else {
    /* NORMAL MODE: Run at 2MHz synced to real time */
    double cycles_to_run = (delta_ms * 2000.0) + s_cycle_debt;
    /* Limit chunk size to avoid stutter if we fall behind */
    if (cycles_to_run > 200000.0)
      cycles_to_run = 200000.0;

    while (cycles_to_run >= 10000.0) {
      /* The BBC housekeeping timer already advances peripherals. */
      bbc_run_slice(g_p_bbc, 10000);
      cycles_to_run -= 10000.0;

      /* DRAIN MESSAGE QUEUE */
      os_poller_poll(g_p_poller);
      if (os_poller_handle_triggered(g_p_poller, 0)) {
        struct bbc_message message;
        bbc_client_receive_message(g_p_bbc, &message);
        if (message.data[0] == k_message_exited) {
          log_do_log(k_log_misc, k_log_info, "BBC exited");
          emscripten_cancel_main_loop();
          return;
        }
        int do_full_render = message.data[1];
        int do_clear_after_paint = message.data[2];
        int do_ack_rendered = message.data[4];

        if (message.data[0] == k_message_vsync) {
          if (do_full_render)
            pending_full_render = 1;
          if (do_clear_after_paint)
            do_clear = 1;
          do_render_sync = 1;
          if (do_ack_rendered) {
            message.data[0] = k_message_render_done;
            bbc_client_send_message(g_p_bbc, &message);
          }
        }
      }
    }
    s_cycle_debt = cycles_to_run;
  }

  if (do_render_sync) {
    if (pending_full_render) {
      video_render_full_frame(g_p_video);
    }
    render_process_full_buffer(g_p_render);
    os_window_sync_buffer_to_screen(g_p_window);

    if (do_clear) {
      render_clear_buffer(g_p_render);
    }
  }
}
#endif

static void main_request_exit(struct bbc_struct *p_bbc, uint32_t exit_value) {
  /* Ask the BBC thread to stop. It sends k_message_exited, the main loop
   * breaks, and the normal teardown runs (e.g. finishing a -wavfile).
   */
  struct cpu_driver *p_cpu_driver = bbc_get_cpu_driver(p_bbc);
  if (!(p_cpu_driver->p_funcs->get_flags(p_cpu_driver) & k_cpu_flag_exited)) {
    p_cpu_driver->p_funcs->apply_flags(p_cpu_driver, k_cpu_flag_exited, 0);
    p_cpu_driver->p_funcs->set_exit_value(p_cpu_driver, exit_value);
  }
}

static void beebjit_main(void) {
  int i_args;
  size_t read_ret;
  uint8_t os_rom[k_bbc_rom_size];
  uint8_t load_rom[k_bbc_rom_size];
  uint32_t i;
  uint32_t j;
  struct os_poller_struct *p_poller;
  struct bbc_struct *p_bbc;
  struct keyboard_struct *p_keyboard;
  struct video_struct *p_video;
  struct render_struct *p_render;
  uint32_t run_result;
  uint32_t *p_render_buffer;
  intptr_t handle_channel_read_ui;
  intptr_t handle_channel_write_bbc;
  intptr_t handle_channel_read_bbc;
  intptr_t handle_channel_write_ui;
  char *p_opt_flags;
  char *p_log_flags;
  int mode;

  const char *rom_names[k_bbc_num_roms] = {NULL};
  int sideways_ram[k_bbc_num_roms] = {0};
  const char *disc_names[2][k_max_discs_per_drive] = {{NULL}};
  const char *p_tape_file_names[k_max_tapes] = {NULL};

  struct os_window_struct *p_window = NULL;
  struct os_sound_struct *p_sound_driver = NULL;
  intptr_t window_handle = -1;
  const char *os_rom_name = "roms/os12.rom";
  const char *load_name = NULL;
  const char *capture_name = NULL;
  const char *replay_name = NULL;
  const char *wav_file_name = NULL;
  const char *p_create_hfe_file = NULL;
  const char *p_create_hfe_spec = NULL;
  const char *p_frames_dir = ".";
  const char *p_commands = NULL;
  int debug_flag = 0;
  int run_flag = 0;
  int print_flag = 0;
  int fast_flag = 0;
  int test_flag = 0;
  int accurate_flag = 0;
  int test_map_flag = 0;
  int disc_writeable_flag = 0;
  int disc_mutable_flag = 0;
  int terminal_flag = 0;
  int headless_flag = 0;
  int fasttape_flag = 0;
  int convert_hfe_flag = 0;
  int convert_ssd_flag = 0;
  int convert_adl_flag = 0;
  int no_dfs_flag = 0;
  int wd_1770_type = 0;
  int watford_flag = 0;
  int opus_flag = 0;
  int dfs12_flag = 0;
  int is_master_flag = 0;
  int has_sideways_ram = 0;
  int autoboot_flag = 0;
  int extended_roms_flag = 0;
  int nula_flag = 0;
  int32_t pc = -1;
  uint64_t stop_cycles = 0;
  uint32_t expect = 0;
  int window_open = 0;
  uint32_t num_discs_0 = 0;
  uint32_t num_discs_1 = 0;
  uint32_t num_tapes = 0;
  int keyboard_links = -1;
  uint32_t save_frame_count = 0;
  uint64_t frame_cycles = 0;
  uint32_t max_frames = 1;
  int is_exit_on_max_frames_flag = 0;
  uint32_t keyboard_num_remaps = 0;
  uint8_t keyboard_remap_from[k_max_keyboard_remaps];
  uint8_t keyboard_remap_to[k_max_keyboard_remaps];

  if (asm_jit_is_default()) {
    mode = k_cpu_mode_jit;
  } else {
    mode = k_cpu_mode_interp;
  }

  p_opt_flags = util_mallocz(1);
  p_log_flags = util_mallocz(1);

  for (i_args = 1; i_args < s_argc; ++i_args) {
    const char *arg = s_argv[i_args];
    int has_1 = 0;
    int has_2 = 0;
    const char *val1 = NULL;
    const char *val2 = NULL;

    if ((i_args + 1) < s_argc) {
      has_1 = 1;
      val1 = s_argv[i_args + 1];
    }
    if ((i_args + 2) < s_argc) {
      has_2 = 1;
      val2 = s_argv[i_args + 2];
    }

    if (has_2 && !strcmp(arg, "-rom")) {
      int32_t bank = (int32_t)util_parse_u64(val1, 1);
      if (bank < 0 || bank >= k_bbc_num_roms) {
        util_bail("ROM bank number out of range");
      }
      rom_names[bank] = val2;
      i_args += 2;
    } else if (has_2 && (!strcmp(arg, "-create-hfe"))) {
      p_create_hfe_file = val1;
      p_create_hfe_spec = val2;
      i_args += 2;
    } else if (has_2 && (!strcmp(arg, "-key-remap"))) {
      if (keyboard_num_remaps < k_max_keyboard_remaps) {
        uint8_t from = (uint8_t)util_parse_u64(val1, 0);
        uint8_t to = (uint8_t)util_parse_u64(val2, 0);
        keyboard_remap_from[keyboard_num_remaps] = from;
        keyboard_remap_to[keyboard_num_remaps] = to;
        keyboard_num_remaps++;
      }
      i_args += 2;
    } else if (has_1 && !strcmp(arg, "-os")) {
      os_rom_name = val1;
      ++i_args;
    } else if (has_1 && !strcmp(arg, "-load")) {
      load_name = val1;
      ++i_args;
    } else if (has_1 && !strcmp(arg, "-capture")) {
      capture_name = val1;
      ++i_args;
    } else if (has_1 && !strcmp(arg, "-replay")) {
      replay_name = val1;
      ++i_args;
    } else if (has_1 && !strcmp(arg, "-wavfile")) {
      wav_file_name = val1;
      ++i_args;
    } else if (has_1 && (!strcmp(arg, "-disc") || !strcmp(arg, "-disc0") ||
                         !strcmp(arg, "-0"))) {
      if (num_discs_0 == k_max_discs_per_drive) {
        util_bail("too many discs for drive 0");
      }
      disc_names[0][num_discs_0] = val1;
      ++num_discs_0;
      ++i_args;
    } else if (has_1 && (!strcmp(arg, "-disc1") || !strcmp(arg, "-1"))) {
      if (num_discs_1 == k_max_discs_per_drive) {
        util_bail("too many discs for drive 1");
      }
      disc_names[1][num_discs_1] = val1;
      ++num_discs_1;
      ++i_args;
    } else if (has_1 && !strcmp(arg, "-tape")) {
      if (num_tapes == k_max_tapes) {
        util_bail("too many tapes");
      }
      p_tape_file_names[num_tapes] = val1;
      ++num_tapes;
      ++i_args;
    } else if (has_1 && !strcmp(arg, "-opt")) {
      char *p_old_opt_flags = p_opt_flags;
      p_opt_flags = util_strdup2(p_opt_flags, ",");
      util_free(p_old_opt_flags);
      p_old_opt_flags = p_opt_flags;
      p_opt_flags = util_strdup2(p_opt_flags, val1);
      util_free(p_old_opt_flags);
      ++i_args;
    } else if (has_1 && !strcmp(arg, "-log")) {
      char *p_old_log_flags = p_log_flags;
      p_log_flags = util_strdup2(p_log_flags, ",");
      util_free(p_old_log_flags);
      p_old_log_flags = p_log_flags;
      p_log_flags = util_strdup2(p_log_flags, val1);
      util_free(p_old_log_flags);
      ++i_args;
    } else if (has_1 && !strcmp(arg, "-pc")) {
      pc = (uint16_t)util_parse_u64(val1, 1);
      ++i_args;
    } else if (has_1 && !strcmp(arg, "-mode")) {
      if (!strcmp(val1, "jit")) {
        mode = k_cpu_mode_jit;
      } else if (!strcmp(val1, "interp")) {
        mode = k_cpu_mode_interp;
#ifdef __EMSCRIPTEN__
      } else if (!strcmp(val1, "wasmjit")) {
        mode = k_cpu_mode_wasmjit;
#endif
      } else if (!strcmp(val1, "inturbo")) {
        mode = k_cpu_mode_inturbo;
      } else {
        util_bail("unknown mode");
      }
      ++i_args;
    } else if (has_1 && !strcmp(arg, "-swram")) {
      int32_t bank = (int32_t)util_parse_u64(val1, 1);
      if ((bank < 0) || (bank >= k_bbc_num_roms)) {
        util_bail("RAM bank number out of range");
      }
      sideways_ram[bank] = 1;
      has_sideways_ram = 1;
      ++i_args;
    } else if (has_1 && !strcmp(arg, "-cycles")) {
      stop_cycles = util_parse_u64(val1, 0);
      ++i_args;
    } else if (has_1 && !strcmp(arg, "-frame-cycles")) {
      frame_cycles = util_parse_u64(val1, 0);
      ++i_args;
    } else if (has_1 && !strcmp(arg, "-max-frames")) {
      max_frames = (uint32_t)util_parse_u64(val1, 0);
      ++i_args;
    } else if (has_1 && !strcmp(arg, "-frames-dir")) {
      p_frames_dir = val1;
      ++i_args;
    } else if (has_1 && !strcmp(arg, "-expect")) {
      expect = (uint32_t)util_parse_u64(val1, 1);
      ++i_args;
    } else if (has_1 && !strcmp(arg, "-log-file")) {
      log_set_log_filename(val1);
      ++i_args;
    } else if (has_1 && !strcmp(arg, "-keyboard-links")) {
      keyboard_links = (uint32_t)util_parse_u64(val1, 1);
      ++i_args;
    } else if (has_1 && !strcmp(arg, "-commands")) {
      p_commands = val1;
      ++i_args;
    } else if (!strcmp(arg, "-debug")) {
      debug_flag = 1;
    } else if (!strcmp(arg, "-run")) {
      run_flag = 1;
    } else if (!strcmp(arg, "-print")) {
      print_flag = 1;
    } else if (!strcmp(arg, "-fast")) {
      fast_flag = 1;
    } else if (!strcmp(arg, "-test")) {
      test_flag = 1;
      test_map_flag = 1;
    } else if (!strcmp(arg, "-accurate")) {
      accurate_flag = 1;
    } else if (!strcmp(arg, "-writeable")) {
      disc_writeable_flag = 1;
    } else if (!strcmp(arg, "-mutable")) {
      disc_mutable_flag = 1;
    } else if (!strcmp(arg, "-terminal")) {
      terminal_flag = 1;
    } else if (!strcmp(arg, "-headless")) {
      headless_flag = 1;
    } else if (!strcmp(arg, "-fasttape")) {
      fasttape_flag = 1;
    } else if (!strcmp(arg, "-convert-hfe")) {
      convert_hfe_flag = 1;
    } else if (!strcmp(arg, "-convert-ssd")) {
      convert_ssd_flag = 1;
    } else if (!strcmp(arg, "-convert-adl")) {
      convert_adl_flag = 1;
    } else if (!strcmp(arg, "-no-dfs")) {
      no_dfs_flag = 1;
    } else if (!strcmp(arg, "-1770")) {
      wd_1770_type = 1;
    } else if (!strcmp(arg, "-watford")) {
      watford_flag = 1;
    } else if (!strcmp(arg, "-opus")) {
      opus_flag = 1;
    } else if (!strcmp(arg, "-dfs12")) {
      dfs12_flag = 1;
    } else if (!strcmp(arg, "-autoboot")) {
      autoboot_flag = 1;
    } else if (!strcmp(arg, "-extended-roms")) {
      extended_roms_flag = 1;
    } else if (!strcmp(arg, "-exit-on-max-frames")) {
      is_exit_on_max_frames_flag = 1;
    } else if (!strcmp(arg, "-master")) {
      is_master_flag = 1;
      config_apply_master_128_mos320(&os_rom_name, &rom_names[0],
                                     &sideways_ram[0], &wd_1770_type);
    } else if (!strcmp(arg, "-mos35")) {
      is_master_flag = 1;
      config_apply_master_128_mos350(&os_rom_name, &rom_names[0],
                                     &sideways_ram[0], &wd_1770_type);
    } else if (!strcmp(arg, "-compact")) {
      is_master_flag = 1;
      config_apply_master_compact(&os_rom_name, &rom_names[0], &sideways_ram[0],
                                  &wd_1770_type);
    } else if (!strcmp(arg, "-test-map")) {
      test_map_flag = 1;
    } else if (!strcmp(arg, "-no-log-stdout")) {
      log_set_do_log_to_stdout(0);
    } else if (!strcmp(arg, "-nula")) {
      nula_flag = 1;
    } else if (!strcmp(arg, "-version") || !strcmp(arg, "-v")) {
      (void)printf("beebjit " BEEBJIT_VERSION "\n");
      os_exit(0);
    } else if (!strcmp(arg, "-help") || !strcmp(arg, "--help") ||
               !strcmp(arg, "-h")) {
      (void)printf(
          "The most common command line flags follow. See EXAMPLES or -more "
          "for more.\n"
          "-0 -disc -disc0 <f>: load disc image file <f> into drive 0/2.\n"
          "-1 -disc1       <f>: load disc image file <f> into drive 1/3.\n"
          "-autoboot          : do a shift+break boot at startup.\n"
          "-writeable         : discs are not write protected (by default they "
          "are).\n"
          "-mutable           : disc image changes are written back to host "
          "image file.\n"
          "-tape           <f>: load tape image file <f>.\n"
          "-fasttape          : emulate fast when the tape motor is on.\n"
          "-swram        <hex>: specified ROM bank is sideways RAM.\n"
          "-rom      <hex> <f>: load ROM file <f> into specified ROM bank.\n"
          "-debug             : enable 6502 debugger and start in debugger.\n"
          "-run               : if -debug, run instead of starting in "
          "debugger.\n"
          "-print             : if -debug, print every instruction run.\n"
          "-mode              : CPU emulation driver: jit,interp,inturbo "
          "(default jit on supported native hosts).\n"
#ifdef __EMSCRIPTEN__
          "                   : WASM: interp (default), wasmjit (experimental).\n"
#endif
          "-fast              : run CPU as fast as host can; lowers accuracy.\n"
          "-accurate          : run accurately; only does anything with "
          "-fast.\n"
          "-log-file       <f>: log to file <f> as well as stdout.\n"
          "-1770              : emulate a 1770 instead of an 8271 floppy "
          "controller.\n"
          "-master            : set up a Master 128 with MOS 3.20.\n"
          "-mos35             : set up a Master 128 with MOS 3.50.\n"
          "-compact           : set up a BBC Master Compact.\n"
          "-help              : show this help text.\n"
          "-more              : show more, less common options.\n"
          "");
      os_exit(0);
    } else if (!strcmp(arg, "-more")) {
      (void)printf(
          "-frame-cycles   <c>: start saving frame images after <c> cycles.\n"
          "-max-frames     <m>: max frame images to save, default 1.\n"
          "-exit-on-max-frames: exit the process once max-frames is hit.\n"
          "-frames-dir     <d>: directory for frame files, default '.'.\n"
          "-watford           : for a model B with a 1770, load Watford DDFS "
          "ROM.\n"
          "-opus              : for a model B with a 1770, load Opus DDOS "
          "ROM.\n"
          "-dfs12             : for a model B with an 8271, load newer DFS "
          "v1.2 ROM.\n"
          "-extended-roms     : disable ROM slot aliasing.\n"
          "-key-remap  <f> <t>: remap physical key from / to. See EXAMPLES.\n"
          "-nula              : use a VideoNuLA (early support).\n"
          "");
      os_exit(0);
    } else {
      log_do_log(k_log_misc, k_log_warning,
                 "unknown command line option or missing argument: %s", arg);
    }
  }

#ifdef __EMSCRIPTEN__
  /* The native code generators do not target WebAssembly yet. */
  if ((mode != k_cpu_mode_interp && mode != k_cpu_mode_wasmjit) || test_flag) {
    util_bail("WASM supports -mode interp and -mode wasmjit (not -test)");
  }
  if (headless_flag && !stop_cycles) {
    util_bail("WASM -headless requires a finite -cycles budget");
  }
  if (!headless_flag && stop_cycles) {
    util_bail("WASM -cycles currently requires -headless");
  }
  if (headless_flag && frame_cycles) {
    util_bail("WASM headless frame capture is not implemented yet");
  }
#endif

  if (is_master_flag) {
    has_sideways_ram = 1;
  }

  if (util_has_option(p_log_flags, "os:addrs")) {
    log_do_log(k_log_misc, k_log_info,
               "binary 0x%" PRIx64 " stack 0x%" PRIx64 " heap 0x%" PRIx64,
               (uint64_t)beebjit_main, (uint64_t)&i_args,
               (uint64_t)p_opt_flags);
  }

  (void)memset(os_rom, '\0', k_bbc_rom_size);
  (void)memset(load_rom, '\0', k_bbc_rom_size);

  read_ret = util_file_read_fully(os_rom_name, os_rom, k_bbc_rom_size);
  if (read_ret != k_bbc_rom_size) {
    util_bail("can't load OS rom");
  }

  if (terminal_flag) {
    /* If we're in terminal mode and it appears to be an OS v1.2 MOS ROM,
     * patch some default data values to enable serial I/O from boot.
     */
    if (memcmp(&os_rom[0x2825], "OS 1.2", 6) == 0) {
      /* This is *FX2,1, aka. RS423 for input. */
      os_rom[0xD981 - 0xC000] = 1;
      /* For our *FX2,1 hack to work, we also need to change the default ACIA
       * control register value to enable receive interrupts.
       * Enabling transmit interrupts crashes due to an unexpected early IRQ.
       */
      os_rom[0xD990 - 0xC000] = 0x96;
      /* This is *FX3,5, aka. screen and RS423 for output.
       * This works without needing to hack on the ACIA transmit interrupt. I
       * am unsure why.
       */
      os_rom[0xD9BC - 0xC000] = 5;
    }
  }

  if (test_flag) {
    mode = k_cpu_mode_jit;
  }

  if (!util_has_option(p_opt_flags, "os:no-hi-res")) {
    /* This tries to coax better resolution out of the system wake ups. Gives a
     * lot of benefit on Windows.
     */
    os_time_setup_hi_res();
  }

  p_bbc =
      bbc_create(mode, is_master_flag, has_sideways_ram, os_rom, wd_1770_type,
                 debug_flag, run_flag, print_flag, fast_flag, accurate_flag,
                 fasttape_flag, test_map_flag, p_opt_flags, p_log_flags);
  if (p_bbc == NULL) {
    util_bail("bbc_create failed");
  }

  if (test_flag) {
    test_do_tests(p_bbc);
    os_exit(0);
  }

  if (nula_flag) {
    bbc_set_nula(p_bbc, nula_flag);
  }

#ifndef __EMSCRIPTEN__
  if (stop_cycles != 0) {
    bbc_set_stop_cycles(p_bbc, stop_cycles);
  }
#endif
  if (p_commands != NULL) {
    bbc_set_commands(p_bbc, p_commands);
  }

  if (rom_names[k_bbc_default_basic_rom_slot] == NULL) {
    rom_names[k_bbc_default_basic_rom_slot] = "roms/basic.rom";
  }
  if ((wd_1770_type > 0) && opus_flag) {
    struct wd_fdc_struct *p_wd_fdc = bbc_get_wd_fdc(p_bbc);
    wd_fdc_set_is_opus(p_wd_fdc, 1);
  }
  if (!no_dfs_flag && (rom_names[k_bbc_default_dfs_rom_slot] == NULL)) {
    const char *p_dfs_rom_name;
    if (wd_1770_type > 0) {
      if (watford_flag) {
        p_dfs_rom_name = "roms/WDDFS154T";
      } else if (opus_flag) {
        p_dfs_rom_name = "roms/ODDOS346";
      } else {
        p_dfs_rom_name = "roms/DFS226";
      }
    } else {
      if (watford_flag) {
        p_dfs_rom_name = "roms/WDFS144";
      } else if (dfs12_flag) {
        p_dfs_rom_name = "roms/acorn_dnfs.rom";
      } else {
        p_dfs_rom_name = "roms/DFS-0.9.rom";
      }
    }
    rom_names[k_bbc_default_dfs_rom_slot] = p_dfs_rom_name;
  }

  if (extended_roms_flag) {
    bbc_enable_extended_rom_addressing(p_bbc);
  }

  /* Load the discs into the drive! */
  for (i = 0; i <= 1; ++i) {
    for (j = 0; j < k_max_discs_per_drive; ++j) {
      const char *p_filename = disc_names[i][j];

      if (p_filename == NULL) {
        continue;
      }
      bbc_add_disc(p_bbc, p_filename, i, disc_writeable_flag, disc_mutable_flag,
                   convert_hfe_flag, convert_ssd_flag, convert_adl_flag);
    }
  }
  if (p_create_hfe_file) {
    if (num_discs_0 == k_max_discs_per_drive) {
      util_bail("can't create hfe, too many discs");
    }
    bbc_add_raw_disc(p_bbc, p_create_hfe_file, p_create_hfe_spec);
  }

  if (convert_hfe_flag || convert_ssd_flag || convert_adl_flag) {
    os_exit(0);
  }

  /* Load the tapes! */
  for (i = 0; i < k_max_tapes; ++i) {
    const char *p_file_name = p_tape_file_names[i];
    if (p_file_name != NULL) {
      bbc_add_tape(p_bbc, p_file_name);
    }
  }

  /* Set autoboot before calling bbc_power_on_reset().
   * Currently, autoboot is handled by resetting the autoboot timer in this
   * function.
   */
  if (autoboot_flag) {
    bbc_set_autoboot(p_bbc, 1);
  }

  /* Set up the render buffer before calling bbc_power_on_reset().
   * This is needed so the video subsystem can work out if rendering should be
   * active or not.
   */
  p_render = bbc_get_render(p_bbc);
  p_keyboard = bbc_get_keyboard(p_bbc);
  if (!headless_flag) {
    p_window = os_window_create(render_get_width(p_render),
                                render_get_height(p_render));
    if (p_window == NULL) {
      util_bail("os_window_create failed");
    }
    window_open = 1;
    os_window_set_name(p_window, "beebjit technology preview");
    os_window_set_keyboard_callback(p_window, p_keyboard);
    os_window_set_focus_lost_callback(p_window, bbc_focus_lost_callback, p_bbc);
    p_render_buffer = os_window_get_buffer(p_window);
    render_set_buffer(p_render, p_render_buffer);

    window_handle = os_window_get_handle(p_window);
  } else if (frame_cycles > 0) {
    /* TODO: push this down into video.c. */
    render_create_internal_buffer(p_render);
  } else {
    /* Headless doesn't render, unless saving frames or using framestop. */
    video_set_headless(bbc_get_video(p_bbc), 1);
  }

  /* Links need to be set before bbc_power_on_reset(). */
  if (keyboard_links != -1) {
    keyboard_set_links(p_keyboard, keyboard_links);
  }
  for (i = 0; i < keyboard_num_remaps; i++) {
    keyboard_add_remap(p_keyboard, keyboard_remap_from[i],
                       keyboard_remap_to[i]);
  }

  /* Do the power on reset before any of the below options that change state:
   * - Loading a state file.
   * - Setting the PC.
   * - Loading a ROM file into a sideways RAM bank.
   */
  bbc_power_on_reset(p_bbc);

  if (load_name != NULL) {
    state_load(p_bbc, load_name);
  }

  if (pc >= 0) {
    bbc_set_pc(p_bbc, pc);
  }

  for (i = 0; i < k_bbc_num_roms; ++i) {
    const char *p_rom_name = rom_names[i];
    if (p_rom_name != NULL) {
      (void)memset(load_rom, '\0', k_bbc_rom_size);
      (void)util_file_read_fully(p_rom_name, load_rom, k_bbc_rom_size);
      bbc_load_rom(p_bbc, i, load_rom);
    }
    if (sideways_ram[i]) {
      bbc_make_sideways_ram(p_bbc, i);
    }
  }

  /* Set up keyboard capture / replay / links. */
  if (capture_name) {
    keyboard_set_capture_file_name(p_keyboard, capture_name);
  }
  if (replay_name) {
    const char *p_version;
    keyboard_set_replay_file_name(p_keyboard, replay_name);
    p_version = keyboard_get_replay_version(p_keyboard);
    if (p_version[0] == '\0') {
      /* Pre-0.9.9; activate compatibility quirks. */
      log_do_log(k_log_misc, k_log_info, "replay: compatability for pre-0.9.9");
      bbc_set_compat_old_1MHz_cycles(p_bbc);
    }
  }

  p_poller = os_poller_create();
  if (p_poller == NULL) {
    util_bail("os_poller_create failed");
  }

  if (!headless_flag && !util_has_option(p_opt_flags, "sound:off")) {
    int ret;
    char *p_device_name = NULL;
    uint32_t sound_sample_rate = os_sound_get_default_sample_rate();
    uint32_t sound_buffer_size = os_sound_get_default_buffer_size();
    uint32_t num_periods = os_sound_get_default_num_periods();
    (void)util_get_u32_option(&sound_sample_rate, p_opt_flags, "sound:rate=");
    (void)util_get_u32_option(&sound_buffer_size, p_opt_flags, "sound:buffer=");
    (void)util_get_u32_option(&num_periods, p_opt_flags, "sound:periods=");
    (void)util_get_str_option(&p_device_name, p_opt_flags, "sound:dev=");

    p_sound_driver = os_sound_create(p_device_name, sound_sample_rate,
                                     sound_buffer_size, num_periods);
    util_free(p_device_name);
    ret = os_sound_init(p_sound_driver);
    if (ret == 0) {
      sound_set_driver(bbc_get_sound(p_bbc), p_sound_driver);
    }
  }
  if (wav_file_name != NULL) {
    sound_set_wav_file_name(bbc_get_sound(p_bbc), wav_file_name);
  }

#ifndef __EMSCRIPTEN__
#endif

  if (terminal_flag) {
    struct serial_ula_struct *p_serial_ula = bbc_get_serial_ula(p_bbc);
    intptr_t stdin_handle = os_terminal_get_stdin_handle();
    intptr_t stdout_handle = os_terminal_get_stdout_handle();

    os_terminal_setup(stdin_handle);

    serial_ula_set_io_handles(p_serial_ula, stdin_handle, stdout_handle);
  }

  os_channel_get_handles(&handle_channel_read_ui, &handle_channel_write_bbc,
                         &handle_channel_read_bbc, &handle_channel_write_ui);
  bbc_set_channel_handles(p_bbc, handle_channel_read_bbc,
                          handle_channel_write_bbc, handle_channel_read_ui,
                          handle_channel_write_ui);

#ifdef __EMSCRIPTEN__
  if (headless_flag) {
    /* Run the same interpreter as the browser, without SDL or its event loop.
     * bbc_run_slice installs its own stop timer. This process is single-use;
     * exit directly rather than joining a native CPU thread that never ran.
     */
    struct cpu_driver *p_cpu = bbc_get_cpu_driver(p_bbc);
    uint64_t start_cycles = bbc_get_cycles(p_bbc);
    double start_ms = emscripten_get_now();
    bbc_run_slice(p_bbc, stop_cycles);
    double elapsed_ms = emscripten_get_now() - start_ms;
    uint64_t cycles = bbc_get_cycles(p_bbc) - start_cycles;
    double mhz = (elapsed_ms > 0.0) ? cycles / (elapsed_ms * 1000.0) : 0.0;
    run_result = p_cpu->p_funcs->get_exit_value(p_cpu);
    printf("WASM headless: cycles=%" PRIu64 " pc=%04X result=%08X "
           "elapsed_ms=%.3f MHz=%.2f\n",
           cycles, (unsigned int)state_6502_get_pc(bbc_get_6502(p_bbc)),
           (unsigned int)run_result, elapsed_ms, mhz);
    /* Deterministic comparison data, independent of elapsed wall time. */
    uint8_t a, x, y, sp, p;
    uint16_t pc;
    uint32_t hash = 2166136261u;
    uint64_t c1, c2;
    state_6502_get_registers(bbc_get_6502(p_bbc), &a, &x, &y, &sp, &p, &pc);
    const uint8_t* mem = bbc_get_mem_read(p_bbc);
    for (unsigned i = 0; i < 65536; ++i) {
      hash = (hash ^ mem[i]) * 16777619u;
    }
    p_cpu->p_funcs->get_custom_counters(p_cpu, &c1, &c2);
    printf("WASM state: A=%02X X=%02X Y=%02X S=%02X P=%02X PC=%04X "
           "mem=%08X\n", a, x, y, sp, p, pc, hash);
    if (mode == k_cpu_mode_wasmjit) {
      printf("WASM JIT: compiled=%" PRIu64 " guest_cycles=%" PRIu64 "\n",
             c1, c2);
      uint64_t regions, region_cycles;
      interp_wasmjit_region_counters(p_cpu, &regions, &region_cycles);
      printf("WASM regions: compiled=%" PRIu64 " guest_cycles=%" PRIu64 "\n",
             regions, region_cycles);
      uint64_t attempts, stale;
      double base_ms, region_ms;
      interp_wasmjit_region_profile(p_cpu, &attempts, &stale, &base_ms, &region_ms);
      printf("WASM region profile: attempts=%" PRIu64 " stale=%" PRIu64
             " baseline_compile_ms=%.3f region_compile_ms=%.3f\n",
             attempts, stale, base_ms, region_ms);
      uint64_t cyclic[15];
      double cyclic_ms;
      interp_wasmjit_cyclic(p_cpu, cyclic, &cyclic_ms);
      printf("WASM cycles: compiled=%" PRIu64 " attempts=%" PRIu64 " calls=%" PRIu64
             " success=%" PRIu64 " blocks=%" PRIu64 " laps=%" PRIu64
             " multi=%" PRIu64 " guest_cycles=%" PRIu64 " stale=%" PRIu64
             " retired=%" PRIu64 " max_blocks=%" PRIu64 " region_paths=%" PRIu64
             " two=%" PRIu64 " three=%" PRIu64 " four=%" PRIu64 " compile_ms=%.3f\n",
             cyclic[0], cyclic[1], cyclic[2], cyclic[3], cyclic[4], cyclic[5], cyclic[6],
             cyclic[7], cyclic[8], cyclic[9], cyclic[10], cyclic[11], cyclic[12],
             cyclic[13], cyclic[14], cyclic_ms);
      uint64_t chaining[10];
      double pair_ms;
      interp_wasmjit_chaining(p_cpu, chaining, &pair_ms);
      printf("WASM pairs: compiled=%" PRIu64 " attempts=%" PRIu64 " calls=%" PRIu64
             " double=%" PRIu64 " guest_cycles=%" PRIu64 " stale=%" PRIu64
             " retired=%" PRIu64 " compile_ms=%.3f region_pairs=%" PRIu64
             " region_calls=%" PRIu64 " region_cycles=%" PRIu64 "\n",
             chaining[0], chaining[1], chaining[2], chaining[3], chaining[4],
             chaining[5], chaining[6], pair_ms, chaining[7], chaining[8], chaining[9]);
      uint64_t eliminated[2];
      interp_wasmjit_liveness(p_cpu, eliminated);
      printf("WASM liveness: eliminated_effects=%" PRIu64 " eliminated_bytes=%" PRIu64 "\n",
             eliminated[0], eliminated[1]);
#ifdef WASM_DISPATCH_PROFILE
      interp_wasmjit_dispatch_profile(p_cpu);
      /* Text-mode snapshot makes long replay phases identifiable. The
       * CRTC start address is circular, not necessarily &7C00. */
      if (util_has_option(p_opt_flags, "wasm:profile-screen")) {
        struct video_struct* v = bbc_get_video(p_bbc);
        if (video_get_ula_control(v) & 2) {
          uint8_t crtc[k_video_crtc_num_registers];
          video_get_crtc_registers(v, crtc);
          unsigned start = ((unsigned)crtc[12] << 8) | crtc[13];
          unsigned base = (!is_master_flag && !(start & 0x800)) ? 0x3c00 : 0x7c00;
          for (unsigned row = 0; row < 25; ++row) {
            char line[41];
            for (unsigned col = 0; col < 40; ++col) {
              unsigned ch = mem[base | ((start + row*40 + col) & 0x3ff)] & 127;
              line[col] = ch >= 32 && ch < 127 ? (char)ch : ' ';
            }
            line[40] = 0;
            printf("WASM screen: %s\n", line);
          }
        } else {
          printf("WASM screen: (bitmap mode; text snapshot unavailable)\n");
        }
      }
#endif
      uint64_t adaptive[5];
      interp_wasmjit_region_adaptive(p_cpu, adaptive);
      printf("WASM adaptive: accepted=%" PRIu64 " retired=%" PRIu64
             " retried=%" PRIu64 " unstable=%" PRIu64 " sampled_budget_skips=%" PRIu64 "\n",
             adaptive[0], adaptive[1], adaptive[2], adaptive[3], adaptive[4]);
    }
    if (expect && run_result != expect) {
      util_bail("run result %X is not as expected (%X)", run_result, expect);
    }
    exit(0);
  }
  p_video = bbc_get_video(p_bbc);
  g_p_bbc = p_bbc;
  g_p_window = p_window;
  g_p_poller = p_poller;
  g_p_render = p_render;
  g_p_video = p_video;

  (void)window_handle;
  (void)p_frames_dir;
  (void)window_open;
  (void)save_frame_count;
  (void)max_frames;
  (void)is_exit_on_max_frames_flag;

  os_poller_add_handle(p_poller, handle_channel_read_ui);

  g_web_realtime_keyboard = !accurate_flag;
  g_web_initial_fast = fast_flag && !accurate_flag;
  /* Apply the launch-time flag through the same path as runtime toggles. */
  bbc_set_fast_flag(p_bbc, bbc_get_fast_flag(p_bbc));
  web_update_fast_mode_control();
  emscripten_set_main_loop(web_main_loop, 0, 1);
#else
  bbc_run_async(p_bbc);

  os_poller_add_handle(p_poller,
                       os_channel_get_poll_handle(handle_channel_read_ui));
  if (window_handle != -1) {
    os_poller_add_handle(p_poller, window_handle);
  }

  p_video = bbc_get_video(p_bbc);

  while (1) {
    os_poller_poll(p_poller);

    if (os_poller_handle_triggered(p_poller, 0)) {
      struct bbc_message message;
      int do_full_render;
      int do_clear_after_paint;
      int save_frame;
      uint64_t ticks;
      int do_ack_rendered;

      bbc_client_receive_message(p_bbc, &message);
      if (message.data[0] == k_message_exited) {
        log_do_log(k_log_misc, k_log_info, "BBC thread exited");
        break;
      }

      assert(message.data[0] == k_message_vsync);
      assert(render_has_buffer(p_render));

      do_full_render = message.data[1];
      do_clear_after_paint = message.data[2];
      ticks = message.data[3];
      do_ack_rendered = message.data[4];

      save_frame = 0;
      if ((frame_cycles > 0) && (ticks >= frame_cycles) &&
          (save_frame_count < max_frames)) {
        save_frame = 1;
      }
      if (do_full_render) {
        video_render_full_frame(p_video);
      }
      render_process_full_buffer(p_render);
      if (window_open) {
        os_window_sync_buffer_to_screen(p_window);
      }
      if (save_frame) {
        main_save_frame(p_frames_dir, save_frame_count, ticks, p_render);
        save_frame_count++;
        if (is_exit_on_max_frames_flag && (save_frame_count == max_frames)) {
          log_do_log(k_log_misc, k_log_info, "save frame count exit");
          main_request_exit(p_bbc, 0xFFFFFFFE);
        }
      }
      if (do_clear_after_paint) {
        render_clear_buffer(p_render);
      }
      if (do_ack_rendered) {
        message.data[0] = k_message_render_done;
        bbc_client_send_message(p_bbc, &message);
      }
    }

    if (window_open && os_poller_handle_triggered(p_poller, 1)) {
      os_window_process_events(p_window);
    }
    /* Checked every time around, because window events may also be processed
     * when syncing a frame to the screen.
     */
    if (window_open && os_window_is_closed(p_window)) {
      log_do_log(k_log_misc, k_log_info, "OS window closed");
      window_open = 0;
      main_request_exit(p_bbc, 0xFFFFFFFF);
    }
  }
#endif

  run_result = bbc_get_run_result(p_bbc);
  if (expect) {
    if (run_result != expect) {
      util_bail("run result %X is not as expected (%X)", run_result, expect);
    }
  }

  os_poller_destroy(p_poller);
  if (p_window != NULL) {
    os_window_destroy(p_window);
  }
  bbc_destroy(p_bbc);

  os_channel_free_handles(handle_channel_read_ui, handle_channel_write_bbc,
                          handle_channel_read_bbc, handle_channel_write_ui);

  if (p_sound_driver != NULL) {
    os_sound_destroy(p_sound_driver);
  }

  util_free(p_opt_flags);
  util_free(p_log_flags);

  os_exit(0);
}

int main(int argc, const char *argv[]) {
  s_argc = argc;
  s_argv = argv;
  /* The beebjit_main function calls os_exit() and should not return.
   * The OS window function can launch beebjit_main on a new thread if it needs
   * the main thread for itself. This is the case on MacOS. For other OS's,
   * beebjit_main is simply called on the main thread.
   */
  os_window_main_thread_start(beebjit_main);
  /* Not reached. */
  assert(0);
  return 0;
}
