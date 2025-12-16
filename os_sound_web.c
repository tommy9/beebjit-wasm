#include "os_sound.h"

#include "util.h"

#include <SDL2/SDL.h>

struct os_sound_struct {
  SDL_AudioDeviceID device;
  uint32_t sample_rate;
  uint32_t buffer_size;
  uint32_t num_periods;
};

uint32_t os_sound_get_default_sample_rate(void) { return 44100; }

uint32_t os_sound_get_default_buffer_size(void) { return 1024; }

uint32_t os_sound_get_default_num_periods(void) { return 4; }

struct os_sound_struct *os_sound_create(char *p_device_name,
                                        uint32_t sample_rate,
                                        uint32_t buffer_size,
                                        uint32_t num_periods) {
  struct os_sound_struct *p_sound =
      util_mallocz(sizeof(struct os_sound_struct));
  p_sound->sample_rate = sample_rate;
  p_sound->buffer_size = buffer_size;
  p_sound->num_periods = num_periods;
  (void)p_device_name;
  return p_sound;
}

void os_sound_destroy(struct os_sound_struct *p_sound) {
  if (p_sound->device) {
    SDL_CloseAudioDevice(p_sound->device);
  }
  util_free(p_sound);
}

int os_sound_init(struct os_sound_struct *p_sound) {
  SDL_AudioSpec want;
  SDL_AudioSpec have;

  if (SDL_Init(SDL_INIT_AUDIO) < 0) {
    return -1;
  }

  SDL_zero(want);
  want.freq = p_sound->sample_rate;
  want.format = AUDIO_S16SYS;
  want.channels = 1;
  want.samples = p_sound->buffer_size;

  p_sound->device = SDL_OpenAudioDevice(NULL, 0, &want, &have, 0);
  if (p_sound->device == 0) {
    return -1;
  }

  SDL_PauseAudioDevice(p_sound->device, 0);

  return 0;
}

uint32_t os_sound_get_sample_rate(struct os_sound_struct *p_sound) {
  return p_sound->sample_rate;
}

uint32_t os_sound_get_buffer_size(struct os_sound_struct *p_sound) {
  return p_sound->buffer_size;
}

uint32_t os_sound_get_period_size(struct os_sound_struct *p_sound) {
  return p_sound->buffer_size;
}

void os_sound_write(struct os_sound_struct *p_sound, int16_t *p_frames,
                    uint32_t num_frames) {
  SDL_QueueAudio(p_sound->device, p_frames, num_frames * 2);
}
