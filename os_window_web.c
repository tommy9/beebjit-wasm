#include "os_window.h"

#include "keyboard.h"
#include "util.h"

#include <SDL2/SDL.h>
#include <emscripten.h>
#include <stdio.h>

struct os_window_struct {
  SDL_Window *p_window;
  SDL_Renderer *p_renderer;
  SDL_Texture *p_texture;
  uint32_t *p_buffer;
  uint32_t width;
  uint32_t height;
  int closed;
  struct keyboard_struct *p_keyboard;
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
  (void)p_window;
  (void)p_focus_lost_callback;
  (void)p_focus_lost_callback_object;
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

void os_window_process_events(struct os_window_struct *p_window) {
  SDL_Event event;
  while (SDL_PollEvent(&event)) {
    // printf("SDL Event: type=%x\n", event.type);
    switch (event.type) {
    case SDL_QUIT:
      p_window->closed = 1;
      break;
    case SDL_KEYDOWN:
    case SDL_KEYUP:
      printf("SDL Key Event: type=%x scancode=%d sym=%d\n", event.type,
             event.key.keysym.scancode, event.key.keysym.sym);
      if (p_window->p_keyboard) {
        int key = os_window_map_key(event.key.keysym.sym);
        printf("Mapped key: %d\n", key);
        if (key) {
          if (event.type == SDL_KEYDOWN) {
            keyboard_system_key_pressed(p_window->p_keyboard, key);
          } else {
            keyboard_system_key_released(p_window->p_keyboard, key);
          }
        }
      }
      break;
    }
  }
}

int os_window_is_closed(struct os_window_struct *p_window) {
  return p_window->closed;
}
