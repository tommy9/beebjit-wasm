#include "os_window.h"

#include "keyboard.h"
#include "util.h"

#include <SDL2/SDL.h>
#include <emscripten.h>
#include <stdio.h>
#include <string.h>

enum { k_web_key_queue_size = 256, k_web_key_batch_size = 8 };
struct web_key_event { uint8_t key; uint8_t down; };

struct os_window_struct {
  SDL_Window *p_window;
  SDL_Renderer *p_renderer;
  SDL_Texture *p_texture;
  uint32_t *p_buffer;
  uint32_t width;
  uint32_t height;
  int closed;
  struct keyboard_struct *p_keyboard;
  uint8_t host_keys_down[256];
  double next_transition_ms[256];
  double next_make_ms;
  struct web_key_event key_queue[k_web_key_queue_size];
  unsigned int key_head;
  unsigned int key_tail;
  void (*p_focus_lost_callback)(void *p);
  void *p_focus_lost_callback_object;
};

void os_window_main_thread_start(void (*p_beebjit_main)(void)) {
  p_beebjit_main();
}

struct os_window_struct *os_window_create(uint32_t width, uint32_t height) {
  struct os_window_struct *p_window =
      util_mallocz(sizeof(struct os_window_struct));

  if (SDL_Init(SDL_INIT_VIDEO) < 0) {
    util_free(p_window);
    return NULL;
  }

  p_window->width = width;
  p_window->height = height;

  p_window->p_window = SDL_CreateWindow("BeebJIT", SDL_WINDOWPOS_UNDEFINED,
                                        SDL_WINDOWPOS_UNDEFINED, width, height,
                                        SDL_WINDOW_SHOWN);
  if (!p_window->p_window) {
    util_free(p_window);
    return NULL;
  }

  SDL_SetHint(SDL_HINT_RENDER_VSYNC, "0");
  p_window->p_renderer =
      SDL_CreateRenderer(p_window->p_window, -1, SDL_RENDERER_SOFTWARE);
  p_window->p_texture =
      SDL_CreateTexture(p_window->p_renderer, SDL_PIXELFORMAT_ARGB8888,
                        SDL_TEXTUREACCESS_STREAMING, width, height);
  p_window->p_buffer = util_mallocz(width * height * 4);

  return p_window;
}

void os_window_destroy(struct os_window_struct *p_window) {
  util_free(p_window->p_buffer);
  SDL_DestroyTexture(p_window->p_texture);
  SDL_DestroyRenderer(p_window->p_renderer);
  SDL_DestroyWindow(p_window->p_window);
  util_free(p_window);
}

void os_window_set_name(struct os_window_struct *p_window, const char *p_name) {
  SDL_SetWindowTitle(p_window->p_window, p_name);
}

void os_window_set_keyboard_callback(struct os_window_struct *p_window,
                                     struct keyboard_struct *p_keyboard) {
  p_window->p_keyboard = p_keyboard;
}

void os_window_set_focus_lost_callback(struct os_window_struct *p_window,
                                       void (*p_focus_lost_callback)(void *p),
                                       void *p_focus_lost_callback_object) {
  p_window->p_focus_lost_callback = p_focus_lost_callback;
  p_window->p_focus_lost_callback_object = p_focus_lost_callback_object;
}

uint32_t *os_window_get_buffer(struct os_window_struct *p_window) {
  return p_window->p_buffer;
}

intptr_t os_window_get_handle(struct os_window_struct *p_window) {
  return (intptr_t)p_window;
}

void os_window_sync_buffer_to_screen(struct os_window_struct *p_window) {
  SDL_UpdateTexture(p_window->p_texture, NULL, p_window->p_buffer,
                    p_window->width * 4);
  SDL_RenderClear(p_window->p_renderer);
  SDL_RenderCopy(p_window->p_renderer, p_window->p_texture, NULL, NULL);
  SDL_RenderPresent(p_window->p_renderer);
}

static int os_window_map_key(SDL_Keycode key) {
  /* TODO: Map SDL keys to BeebJIT keys. */
  /* This is a very basic mapping. */
  if (key >= SDLK_a && key <= SDLK_z) {
    return (key - SDLK_a) + 'A';
  }
  if (key >= SDLK_0 && key <= SDLK_9) {
    return (key - SDLK_0) + '0';
  }
  switch (key) {
  case SDLK_SPACE:
    return ' ';
  case SDLK_RETURN:
    return k_keyboard_key_enter;
  case SDLK_BACKSPACE:
    return k_keyboard_key_backspace;
  case SDLK_ESCAPE:
    return k_keyboard_key_escape;
  case SDLK_LSHIFT:
    return k_keyboard_key_shift_left;
  case SDLK_RSHIFT:
    return k_keyboard_key_shift_right;
  case SDLK_LCTRL:
    return k_keyboard_key_ctrl;
  case SDLK_RCTRL:
    return k_keyboard_key_ctrl;
  case SDLK_CAPSLOCK:
    return k_keyboard_key_caps_lock;
  case SDLK_F12:
    return k_keyboard_key_f12;
  default:
    // pass through
    return key;
  }
}

static void os_window_web_release_all(struct os_window_struct *p_window) {
  memset(p_window->host_keys_down, 0, sizeof(p_window->host_keys_down));
  memset(p_window->next_transition_ms, 0,
         sizeof(p_window->next_transition_ms));
  p_window->next_make_ms = 0;
  p_window->key_head = p_window->key_tail = 0;
  if (p_window->p_focus_lost_callback) {
    p_window->p_focus_lost_callback(p_window->p_focus_lost_callback_object);
  }
}

/* Keep event order (including modifier chords and repeated taps). Drain SDL
 * immediately, then deliver a bounded batch of ready transitions. No physical
 * key ever changes the browser's CPU speed. */
void os_window_web_process_events(struct os_window_struct *p_window) {
  SDL_Event event;
  double now = emscripten_get_now();
  while (SDL_PollEvent(&event)) {
    switch (event.type) {
    case SDL_QUIT:
      p_window->closed = 1;
      break;
    case SDL_WINDOWEVENT:
      if (event.window.event == SDL_WINDOWEVENT_FOCUS_LOST) {
        os_window_web_release_all(p_window);
        return;
      }
      break;
    case SDL_KEYDOWN:
    case SDL_KEYUP:
      if (p_window->p_keyboard) {
        int key = os_window_map_key(event.key.keysym.sym);
        int down = event.type == SDL_KEYDOWN;
        if (key <= 0 || key >= 255 || event.key.repeat ||
            p_window->host_keys_down[key] == down) {
          break;
        }
        unsigned int next = (p_window->key_head + 1) % k_web_key_queue_size;
        if (next == p_window->key_tail) {
          /* Never leave stuck keys after a queue overrun. */
          os_window_web_release_all(p_window);
          return;
        }
        p_window->host_keys_down[key] = down;
        p_window->key_queue[p_window->key_head].key = key;
        p_window->key_queue[p_window->key_head].down = down;
        p_window->key_head = next;
      }
      break;
    }
  }
  for (unsigned int i = 0; i < k_web_key_batch_size &&
       p_window->key_tail != p_window->key_head; ++i) {
    struct web_key_event key_event = p_window->key_queue[p_window->key_tail];
    int key = key_event.key;
    int down = key_event.down;
    int modifier = (key == k_keyboard_key_shift_left ||
                    key == k_keyboard_key_shift_right ||
                    key == k_keyboard_key_ctrl);
    if (now < p_window->next_transition_ms[key] ||
        (down && !modifier && now < p_window->next_make_ms)) {
      break;
    }
    p_window->key_tail = (p_window->key_tail + 1) % k_web_key_queue_size;
    /* 25ms minimum make and 10ms break let the 100Hz MOS scan see both
     * edges. Ordinary long presses and chords incur no extra delay. */
    p_window->next_transition_ms[key] = now + (down ? 25.0 : 10.0);
    /* Do not collapse a release and the next character into the same
     * keyboard scan, even when they refer to different keys. */
    if (!down && !modifier) {
      p_window->next_make_ms = now + 10.0;
    }
    if (down) {
      keyboard_system_key_pressed(p_window->p_keyboard, key);
    } else {
      keyboard_system_key_released(p_window->p_keyboard, key);
    }
  }
}

int os_window_is_closed(struct os_window_struct *p_window) {
  return p_window->closed;
}
