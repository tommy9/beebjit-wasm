# Milestone 17 — reusable browser emulator API (design)

Status: milestone 17 design, 21 December 2026; the lifecycle and headless
subset is implemented in milestone 18, and BASIC boot and injection in
milestone 19; display, keyboard, SSD media and optional PCM audio plus
the standalone demonstrator are implemented in milestone 20 (see
README-WASM.md for current instructions and test results). Milestone 21
now integrates the original Owlet source as a second client of the same
API. Milestone 22 adds observational memory views and screen export;
milestone 23 adds a sampled BASIC debugger, and milestone 24 adds explicit partial legacy snapshot restore. Exact tracing and full checkpoints remain future work.

## 1. Goal and boundary

One reusable BeebJIT machine, two independent clients:

```text
 Standalone emulator                   Owlet-style BASIC editor
 machine/disc/speed controls           editor, tokeniser, Run, debugger
             |                                    |
             +---------- public JS API -----------+
                                |
       lifecycle / scheduling / BASIC loader / input / presentation
                                |
                   private WASM embedding ABI
                                |
               bbc.c + existing CPU and peripherals
                    interp or experimental wasmjit

 Existing CLI / SDL shell ---------- existing entry point (regressions)
```

The public library should accept machine configuration, bytes and optional
presentation targets, not command-line strings, HTML ids or Owlet objects. It
must work with no canvas, audio or DOM in Node. The emulator owns execution;
the editor owns source text, tokenisation, BASIC diagnostics and sharing.
Neither client initializes a second emulation engine just to run its program.
Keep the old harness and benchmarks until the standalone client has parity.

## 2. What the two repositories already do

| Owlet integration | Local implementation and implications |
| --- | --- |
| `src/machines.js`: B with GXR (default), B without GXR, Master 128 | Model B and Master already implemented; ROM assets present. Expose named profiles. |
| `src/emulator.js`: createBeeb, start/pause, hard reset, finite boot, installBasic, inject RUN | `bbc_create`, `bbc_power_on_reset`, `bbc_run_slice` exist. No reusable JS entry point or safe repeated teardown yet. |
| `src/tokeniser.js`: BASIC II lexer, jsbeeb BASIC IV ROM tokeniser | Accept tokenised **bytes**; retain Owlet tokenisers. Replacing Master tokeniser is independent of replacing live emulation. |
| `src/emulator.js`, `src/sound.js`: canvas, natural keyboard, audio gesture/mute, model switching | SDL window, audio and C main loop are currently coupled. Move presentation/input policy outside core. |
| `src/disc-export.js`, `src/tape-export.js`, `src/memory-range.js`: export/inspect BASIC and screen, banked and shadow RAM | Core memory, ROM and video state accessors are a starting point, not a complete mapped peek API. |
| `src/basic-watch.js`, `src/basic-debugger.js`: registers, BASIC workspace, onWrite/onInterrupt hooks, beam | Needs a later explicit debugger mode; cannot claim parity with ordinary JIT execution. |
| `src/snapshot.js`: legacy remote BeebJIT state and simple loop snapshots | Partial CPU/RAM/CRTC/ULA state, not a full machine save. BeebJIT's BEMSNAP1 state code is also not a proven lossless Master checkpoint. |

Owlet 3.4.0 jsbeeb dependency is pinned in its package.json; the dependency
itself was not installed during the milestone 17 design review; it is now
installed for the milestone 21 implementation and regression tests.

### Local boot observations

Existing `dist/` headless interpreter reached the requested cycle deadline
on all three configurations (Node 22.23.1, accurate fast mode). Requested vs
actual cycles: B 725,000 → 725,003; GXR 725,000 → 725,002; Master
1,600,000 → 1,600,000. Therefore the API must report actual cycles, not
promise an exact instruction-boundary cutoff.

Existing `dist-profile/` executable with `-mode wasmjit -fast -accurate
-opt wasm:profile-screen` gave these visible MODE 7 screen snapshots:

| Configuration | 725,000 cycles | 1,600,000 cycles | 4,000,000 cycles |
| --- | --- | --- | --- |
| B | BBC Computer 32K (no prompt yet) | Acorn DFS, BASIC, > | BASIC prompt |
| B + GXR (bank E) | no printable snapshot text | Acorn DFS, BASIC, > | BASIC prompt |
| Master (MOS 3.20) | not checked for text | Acorn MOS, Acorn 1770 DFS, BASIC, > | BASIC prompt |

The probe is not yet a validation of BASIC workspace readiness or GXR
commands. GXR in the local BeebJIT tree hashes to the same SHA-256 as the
ROM pinned in Owlet's Makefile:
`d434f9288b737907c1937cf72e34bed51c1e07e6e31b422ae7922bc3063e4f5e`.

Reproduce (from beebjit):

```sh
cd dist-profile
node beebjit.js -headless -mode wasmjit -fast -accurate \
  -opt wasm:profile-screen -rom e roms/gxr.rom \
  -cycles 1600000 -expect fffffffe
```

Remove the ROM flag for B, or substitute `-master` for Master. This uses the
existing instrumented executable, not a build of the proposed API.

### Deployment requirement (agreed after milestone 17)

Both clients must work as static files over HTTPS, including GitHub Pages,
without Node.js at runtime, a backend service, custom HTTP security headers,
or SharedArrayBuffer. Use module-relative URLs, keep the WASM/JS/ROM assets
versioned together, and test beneath a repository-style URL prefix using a
plain HTTP server. Node is a build/test environment, not a server runtime
requirement. A local development server is still needed (not file://).

## 3. Machine profiles

Initially support exactly the three shared configurations, without exposing
the large native CLI option matrix.

| Public profile | CPU, ROMs, devices | BASIC |
| --- | --- | --- |
| `B` | 6502, MOS 1.20, BASIC bank C, GXR bank D, DFS 0.9 bank E (8271) | II |
| `B-no-GXR` | Same without GXR, DFS bank D | II |
| `Master` | 65C12, MOS 3.20, ROM banks and sideways RAM as configured by config.c, WD1770 | IV |

Names intentionally match Owlet's saved choice names. Standalone may choose
B-no-GXR as its default; Owlet defaults to B. The library requires an
explicit profile. The Master has its own graphics extensions, not the B
GXR ROM. Model B ROM selection normally aliases into C–F; keep that unless
a future profile explicitly changes the hardware. Store ROM identities
(hashes), hardware, BASIC dialect and capabilities together in profile metadata.

Milestone 18 found that fitting GXR in E and DFS in D gave PAGE &1900,
whereas swapping the banks gives the expected &1C00. The implemented profile
uses the latter ROM service order, verified via the read-only API after boot.
The milestone 17 historical probe above used the earlier ordering.

Owlet's tests expect PAGE &1900 (B), &1C00 (GXR), &0E00 (Master). Those are
reference expectations, not constants to write into memory; verify against
our actual ROMs/DFS selection and CMOS. If they differ, assess ROM parity
before changing profiles. Prefer a booted real ROM's PAGE to either value.
CMOS initialization must be deterministic for the editor; a later standalone
profile may persist user settings with explicit policy.

## 4. Public JS contract (proposed TypeScript notation)

Use ordinary ES modules with a declaration file; no external framework.
Private Emscripten exports are not part of this contract.

```ts
type Profile = "B" | "B-no-GXR" | "Master";
type Backend = "interp" | "wasmjit";
type Pace = "realtime" | "fast" | "turbo-accurate";
type State = "paused" | "running" | "busy" | "faulted" | "disposed";
type Drive = 0 | 1;
type MemoryView =
  | { kind: "program" }
  | { kind: "main" | "shadow" | "andy" | "hazel" }
  | { kind: "sideways"; bank: number };

interface Options {
  profile: Profile;
  backend?: Backend;                  // default interp
  optimizations?: ("regions" | "bridge" | "prefix" | "rom-epoch")[];
  pace?: Pace;                        // default realtime
  assets?: URL | RomProvider;          // relative to package, not page URL
  signal?: AbortSignal;
}
type RomProvider = (name: string) => Promise<Uint8Array>;
interface BasicProgram {
  bytes: Uint8Array;                   // tokenised BBC file, including 0D FF
  dialect: "II" | "IV";
}
interface BasicResult {
  page: number; top: number; himem: number; bootCycles: number;
}
interface RunResult {
  cyclesExecuted: number;
  cycles: number;                     // since the last power-on reset
  reason: "budget" | "stopped";
}
interface Frame {
  sequence: number; cycles: number; width: number; height: number;
  rgba: Uint8ClampedArray;            // row-major, stride = width * 4
}
interface Registers {
  a: number; x: number; y: number; s: number; p: number; pc: number;
}
interface Machine {
  readonly profile: Profile;
  readonly backend: Backend;
  readonly basicDialect: "II" | "IV";
  readonly cyclesPerSecond: 2000000;
  readonly cycles: number;
  readonly state: State;
  readonly pace: Pace;

  start(): Promise<void>;
  pause(): Promise<void>;
  reset(options?: { kind?: "power-on" | "break"; autoboot?: boolean }): Promise<void>;
  bootBasic(options?: { maxCycles?: number; signal?: AbortSignal }): Promise<BasicResult>;
  runCycles(cycles: number, options?: { signal?: AbortSignal }): Promise<RunResult>;
  setPace(pace: Pace): Promise<void>;
  dispose(): Promise<void>;

  runBasic(program: BasicProgram, options?: {
    start?: boolean; maxCycles?: number; signal?: AbortSignal;
  }): Promise<BasicResult>;

  // Inspect current state without I/O effects. Returned bytes are copies.
  peek(address: number, view?: MemoryView): number;
  readMemory(address: number, length: number, view?: MemoryView): Uint8Array;
  writeMemory(address: number, bytes: Uint8Array): Promise<void>;
  registers(): Registers;

  // Logical BBC key names, independently of host key layout.
  keyDown(key: BbcKey): void;
  keyUp(key: BbcKey): void;
  releaseKeys(): void;

  // Initially SSD only; input bytes are copied into the session.
  mountDisc(drive: Drive, image: Uint8Array,
    options?: { name?: string; writeProtected?: boolean }): Promise<void>;
  ejectDisc(drive: Drive): Promise<void>;
  exportDisc(drive: Drive): Promise<Uint8Array>;
  driveStatus(drive: Drive): {mounted: boolean; spinning: boolean;
    name?: string; writeProtected?: boolean};

  // Unsubscribe by calling the returned function. No canvas required.
  onFrame(listener: (frame: Frame) => void): () => void;
  getFrame(): Frame | null;           // latest complete frame, or null
  onAudio(listener: (chunk: {sampleRate: 44100;
    samples: Int16Array}) => void): () => void;
  onState(listener: (state: State) => void): () => void;
  onError(listener: (error: Error) => void): () => void;
}
declare function createEmulator(options: Options): Promise<Machine>;
```

`BbcKey` is a finite library-owned enumeration of physical BBC keys (including
BREAK, SHIFT, CTRL, arrows and f0–f9). Names need not match browser event
codes or C key numbers. Optional Master keypad keys capability-gated.

Separate optional browser helpers: `attachDisplay(machine, canvas, options)`,
`attachKeyboard(machine, element, {layout: "physical" | "natural"})` and
`attachAudio(machine)`; each returns an object with deterministic detach.
Milestone 20 supplies these as `browser.mjs` (audio attachment is asynchronous
from a user gesture).
Audio includes mute, resume-from-user-gesture and status reporting; no audio
permission is needed for create/boot. Crop and scaling belong to display
adapter, not machine options. No globally captured window keys.

**Delivery order:** lifecycle, cycle execution, program RAM, registers,
frame and BASIC are the embedding kernel. Disc, full keyboard layouts, audio
and extended memory views complete the initial client-facing API in stages.
The advanced interface in section 8 is not promised in the first release.

### Contract details

* `createEmulator` returns configured, reset, paused machine at cycle zero,
  not a BASIC prompt. Model/backend changes create a new machine rather
  than mutate hardware. One machine per isolated WASM module initially.
* Control methods serialize in call order; internally cancel the frame pump
  before mutation. No nested calls from event callbacks into C. `pause`
  resolves only after execution has stopped; `runCycles` and host writes
  require paused state, reject if running. `bootBasic` and `runBasic` explicitly
  pause and leave a well-defined state. `reset` leaves paused, retaining
  mounted media; BREAK preserves elapsed counters, power-on resets them.
* State is busy during exclusive transactions; reads/keys while busy reject
  (releaseKeys can clear queued keys), except internal implementation. Other
  reads occur at a slice boundary, including while scheduled running; never
  use stale views into growing WASM memory. Copy incoming byte arrays when
  requested, not when a delayed operation eventually starts.
* Bounded, cooperative execution, not an infinite main loop. Realtime:
  accumulate elapsed time at 2,000 cycles/ms, caps retained from existing
  scheduler, debit actual cycles; no catch-up after pause/tab suspension.
  Fast: wall-clock-budgeted slices, interactive peripheral policy. Accurate
  turbo: as fast as host can run, peripherals follow guest cycles. Explicit
  finite `runCycles` is always deterministic/cycle-clocked, temporarily
  applying and restoring the required policy or rejecting incompatible
  configurations; accurate boot works without audio/performance clock.
  Do not conflate backend (CPU implementation) with pace. Guest shortcuts
  that change speed should be routed through the same policy, not silently
  alter it.
* Cycle limits must be safe positive integers; long runs yield periodically,
  accept cancellation at slice boundaries, and return actual cycles (may
  overshoot by an instruction/timing edge). BASIC RUN is unbounded guest
  execution under the scheduler, not a promise of program completion.
* Reject malformed options, address overflow, unsupported memory views,
  wrong dialect and invalid media before changing machine. Expose recoverable
  errors with stable codes (e.g. INVALID_PROGRAM, BASIC_NOT_READY, BAD_MEDIA,
  BUSY, UNSUPPORTED); native abort/trap faults the instance, not a normal
  input validation path. `dispose` idempotent, cancels queued work/rAF,
  detaches listeners, releases media/audio/JIT resources. No callbacks
  after disposal. No further machine access except state/dispose.
* UI controllers serialize configuration switching and Run requests using
  an operation generation/AbortController (latest choice wins at each yield).
  Do not publish a new machine's frames or start an old run after replacement.
  If build fails, retain the prior valid session. Avoid overlapping a large
  number of candidate modules.

## 5. BASIC fast path: reset, boot, inject, RUN

`runBasic` is deliberately higher level than memory writes, and is in the
shared library so other editors can reuse it. Owlet retains tokenisation,
line numbering and editor state. Owlet's current tokeniser returns a binary
string: convert with a checked charCodeAt operation, not TextEncoder
(which would encode tokens >= &80 as multiple UTF-8 bytes).

1. Validate bytes/dialect/line record layout (CR, line number, length,
   terminator CR FF; no partial records, no truncation); keep legitimate
   non-ASCII token bytes. Perform capacity check after boot.
2. Pause, silence output, release stale keys. Power-on reset resets RAM,
   devices and elapsed cycles while preserving the same profile and media;
   disable any pending autoboot for editor Run. Do not recreate the module
   merely because the user edits the program; retain JIT only where cache
   guards/invalidation prove it safe.
3. Boot with deterministic clocks in bounded chunks; yield to the host if
   required. Require a verified BASIC input-ready signature, not a fixed
   delay. Candidate: per-ROM-profile idle MOS read-line wait (PC/stack
   signature), correct language ROM and valid workspace pointers, empty
   command buffer. Screen text is useful for diagnostics but not a sufficient
   criterion. Discover and test the precise signature against actual ROM
   boot traces; 1.6M cycles is a starting measurement, not a contract.
   Suggested initial timeout 10M cycles; return BASIC_NOT_READY paused if
   unavailable. No guest RAM writes until verification.
4. Read real PAGE, HIMEM and relevant workspace pointers. Ensure the entire
   file and BASIC workspace fit below the usable limit (with ROM-specific
   semantics, no wrap, no overwritten screen/reserved workspace). Port
   the minimal install operation with tests for II/IV: copy at PAGE using
   invalidating host memory helpers, establish TOP and any required workspace
   state with the same semantics as a real LOAD/NEW. Discover exact pointer
   and sentinel conventions from verified ROM behaviour or the installed
   jsbeeb/basic reference before coding; do not guess the workspace offsets.
5. Queue ASCII `RUN\r` in the MOS keyboard buffer atomically. Owlet uses
   buffer page &0300, ring &E0–&FF, write pointer &02E1 (B) / &02E0 (Master).
   Verify the **read pointer** and capacity per ROM as well, reserving one
   slot so full and empty stay distinct. Write bytes before updating the
   tail; reject if insufficient space rather than overwrite unread input.
   This is not physical keyboard event simulation and must not race it.
6. Restore requested interactive pace, publish program-start/ready metadata
   to the caller; start if requested (default true). The guest executes
   ordinary BASIC RUN. No forced jump or direct CPU PC patch. With
   `start: false` the program and queued RUN are installed but not yet
   consumed, ideal for tests. A failed capacity/readiness check leaves a
   paused, reset machine; a second Run must be safe.

**Milestone 19 implementation:** both helpers power-on reset the existing
machine, with a default 10 million guest-cycle budget. `bootBasic` returns
`{page, top, himem, bootCycles}` at the verified empty prompt, paused.
`runBasic` returns the same metadata with the installed TOP, normally
starting the scheduler; `start: false` leaves RUN queued for deterministic
execution or debugger setup. Cycle budgets may overshoot by a final CPU
instruction. Cancellation/disposal checks occur between bounded 10,000-cycle
slices; if reset has begun, cancellation does not roll back the old guest.

The private ABI (version 2) recognises the shipped profile ROMs by CRC32
compatibility fingerprints (not security authentication). Other ROM providers
remain usable for low-level emulation; the BASIC helpers return UNSUPPORTED
without resetting them. The precise readiness signature is documented in
`web_emulator.c`: the recognised MOS foreground input-poll loop, CPU stack
and BASIC call chain, selected BASIC ROM, empty workspace and keyboard ring.
PAGE varies by profile; TOP, LOMEM and variable top all point just after
the CR FF terminator. At least 256 bytes of headroom below actual HIMEM
are reserved conservatively. This is not a guarantee of runtime space
for arbitrary variables or recursion. Invalid framing, nonascending or
out-of-range line numbers and mismatched dialect return INVALID_PROGRAM
before reset. Programs too large for main RAM or booted workspace return
PROGRAM_TOO_LARGE (the latter after reset). Framing checks are not syntax
validation; runtime BASIC errors remain guest errors.

Measure click-to-first-program-instruction, not just HTTP/module load. No
disk or remote API round-trip in Run. At the observed finite boot rates
boot should be inexpensive; do not implement boot snapshots until measured
latency makes them necessary. In particular, Owlet's remote BeebJIT beta
endpoint and imported partial snapshots are not dependencies of local Run.

## 6. Private WASM bridge and actual work required

Add a separate target (e.g. `build_emscripten.sh` with an explicit library
target, output `dist-api/`) and a small C translation unit, e.g.
`web_emulator.c/.h`. Factor profile assembly from CLI defaults instead of
duplicating ROM setup. Build as Emscripten modularized ES module, no entry
point/auto-main, Node + web environments, memory and table growth, same
wasm_jit.js/CPU sources, initially keep necessary FS support. No generated
HTML or test-disc preload in this target. Load .wasm and ROM assets via
module-relative URL or supplied provider; version assets together.
Use own ROM byte buffers, copy and validate them, zero-pad supported
short ROMs as the CLI does, and retain storage for all core-owned pointer
lifetimes (`bbc_create` stores OS and option pointers).

Illustrative private functions (status code + out parameter for failures;
bounded u32 cycle requests, cumulative u64 via hi/lo words or WASM BigInt):

| ABI group | Existing code / change |
| --- | --- |
| version, create, reset, destroy, set pace | bbc_create/reset/destroy, config.c; lifecycle and timer ownership fix required |
| run slice, cycle counter, CPU registers | bbc_run_slice, bbc_get_cycles, state_6502_get_registers; distinguish deadline from actual guest/core exit |
| memory read/write, mapping metadata | bbc_get_mem_read, new observational mapped peek; bbc_set_memory_block/bbc_memory_write for invalidation-aware writes |
| frame descriptor, sequence, copy | render_create_internal_buffer/get_width/get_height/get_buffer; frame callback pending flags |
| key transition, release, BREAK | keyboard_system_key_pressed/released, bbc_focus_lost_callback; new safe explicit break operation |
| mount/eject/export, video metadata, audio pull | media and sound core changes in staged order |

Never export raw pointers/heap arrays to app consumers; internal offsets and
transient views can be regenerated after WASM memory growth. Validate full
ranges before crossing the ABI, including the C uint16_t address conversion.
No generic arbitrary CLI flags in the public API. Keep normal interpreter
default; allow explicit WASM JIT with milestone 16's recommended feature
set as an opt-in client preset (regions + bridge + prefix + rom-epoch),
independent from speed. Preserve accurate differential tests.

### High-priority core issues discovered

* `bbc_run_slice` uses `thread_allocated` and `running` as initialization
  flags, even in single-thread WASM. `bbc_destroy` asserts !running and
  tries to join a native thread if thread_allocated. Separate slice timer
  initialization from native thread ownership, make reset/disposal legal
  between slices, cancel outstanding stop timers and rebase wall-clock
  state across pause. A deadline uses fake exit value FFFFFFFE; do not
  simply clear all true exit conditions. Existing headless CLI intentionally
  exits instead of native teardown.
* `bbc_framebuffer_ready_callback` sends a message even in headless WASM.
  The current browser drains it through the poller; the web channel is a
  bounded byte queue. Replace transport for library sessions with a local
  coalescing frame notification or reliably drain every slice. Preserve
  full-render and clear flags and ordering. For native clients retain
  original callback/ack path. Frame data must survive buffer clears.
* `bbc_memory_write` force-writes raw memory (even ROM) and invalidates the
  CPU range, including the milestone 16 ROM generation. It is NOT an I/O
  bus write and NOT a fully mapped Master write. First public writes only
  main RAM in a paused session. For B, &0000–&7FFF; for Master, require
  that the requested range maps to main RAM or reject the public write. The
  private BASIC installer must use the verified foreground/main RAM mapping
  across the full program range, including above &3000. Resolve physical
  Master main/shadow/HAZEL/ANDY explicitly before enabling other ranges. Do not use raw HEAPU8 modifications or
  simulate device writes with raw memory. Synchronize video as necessary.
  Peek must not acknowledge interrupts/read devices destructively; document
  excluded I/O range &FC00–&FEFF, reject unsupported peeks or implement
  observational device values. Program view must specify foreground
  program mapping (not an arbitrary MOS PC-dependent mapping). Sideways
  inspection must not page banks just to read them.
* The emulated OS/sideways mappings use a global 32-slot map registry in
  os_alloc_posix.c; other global/static state includes logging/JIT JS
  table state. Start with one machine per module factory instance, validate
  independence before promising concurrency. Keep compiled module caching
  separate from machine state (instantiation must be independent).
  wasm_jit_destroy already unregisters generated functions; audit all
  resources, including pointers owned by config and device lifetimes.
  Fresh module per replacement is acceptable initially, not per BASIC Run.
* Core clock-source policy is selected during bbc_create, and
  web_update_fast_mode_control changes system VIA T1 separately for fast
  input. Existing launch-fast and toggle-fast differ. Implement and test
  explicit pace transitions and deterministic finite boot; never quietly
  recreate a running machine to change speed. Preserve existing CLI
  semantics and benchmark flags. Avoid changing JIT hot loops for UI work.

## 7. Presentation, media and sound

**Display:** C-owned framebuffer using existing renderer, not SDL canvas
ownership. Drain/process at end of slice, capture whole rendered frame
before clearing. Produce RGBA bytes by converting native 32-bit ARGB
(little-endian byte layout is BGRA), or equivalent correct GPU upload.
Use actual core width/height, not Owlet's 1024x625 source/crop constants.
Publish latest complete frame, monotonically sequenced; avoid copying if
no subscribers, batch/coalesce frames during turbo. Canvas adapter uses
pixel-correct rendering, aspect ratio and optional crop, no replacement
of client's canvas; support detach/reattach and explicit force-frame
refresh while paused. Displayed area/beam later, not invented from
jsbeeb offsets.

**Keyboard:** separate browser host-to-BBC mapping from physical transitions
and MOS command injection. Natural key layout must handle punctuation,
UK/Mac modifier cases, keypad enter on Model B, repeats and editor focus.
Reuse/adapt existing os_window_web.c FIFO minimum make/break timings
(25/10ms with wall-clock keyboard in interactive fast mode); track held keys,
release on blur, visibility loss, pause/model change/dispose, avoid dropped
modifier chords and repeated taps. Deterministic test input can use explicit
guest-cycle durations; no physical keys change CPU frequency. BREAK and
SHIFT+BREAK have real reset semantics, not a JavaScript reload.

**Discs:** initial SSD mount via validated byte lengths/geometry and
instance-local MEMFS file; no user paths or fetch inside C. Use drive 0/1
(initial sides 0/2, 1/3); mount replaces rather than adds to the current
drive's carousel, eject truly removes. Default write-protected. For a
writable mount use a private mutable file, flush changes before export,
eject/reset/dispose, never overwrite the original selected host file.
`bbc_add_disc` / `disc_drive_add_disc` currently enqueue and only load
on reset; `disc_drive_power_on_reset` reloads discs. Need safe live replace,
controller spindown/abort behavior or an explicit busy rejection, and
preserve writable session bytes across reset. Correct disc destruction
(`disc_drive_destroy` currently plain-frees discs rather than
`disc_destroy`, which closes files and frees metadata/name). Verify no
stale controller pointers. DSD, HFE, tape, multiple mounted discs and
browser persistence are later additions. Disk export in Owlet currently
constructs an SSD separately; it doesn't require a mounted image.

**Audio:** independent of machine lifecycle, off/muted until user gesture.
Existing os_sound_web.c uses SDL mono signed 16-bit queued PCM; it is not
an embedding-safe audio service. First keep sound optional; then route core
PCM to bounded browser buffer/AudioWorklet or a tested equivalent. Do not
create a new AudioContext on every Run. Flush/mute when paused/reset/fast,
resume cleanly in realtime, bound backlog and report unavailable/blocked
state. Sound must not pace CPU via blocking browser calls. Owlet's Sound
wrapper can be adapted rather than recreated at the editor level.

### Milestone 20 implementation notes (ABI version 4, originally 3)

The actual package is `dist-api/` with standalone `index.html`, a
separate `smoke.html`, `emulator.mjs` and DOM-only optional `browser.mjs`.
The standalone UI defaults to Model B without GXR and optimized WASM JIT;
all three profiles, both engines, realtime, interactive fast and accurate turbo
are selectable.
The same library can run without DOM/renderer/audio in Node. Publish the
directory as static files; no server application, worker, SharedArrayBuffer,
cross-origin isolation, or third-party scripts are involved.

* `pace: "fast"` runs the CPU uncapped with wall-clock system VIA T1
  (MOS keyboard scan/repeat and TIME); the CRTC and other devices retain
  guest-cycle timing. The renderer uses native wall-vsync gating while
  fast; the cursor blink mask is driven by a separate visual wall-time
  counter (~50Hz), without altering the actual CRTC count, field parity
  or IRQ. Finite runs, BASIC boot and accurate turbo remain deterministic;
  pause/reset do not accumulate wall-clock debt. Audio is realtime-only.
  CLOCKSP measures host throughput in fast mode, not accurate turbo.
* First frame subscriber enables the cycle-clocked C renderer. A flyback
  captures a complete native framebuffer before clear; the initial partial
  frame after attach/reset is discarded. At consumption, coalesced native
  ARGB is swapped to RGBA once, with opaque alpha. `onFrame` publishes the
  latest completed frame at a JS slice/pump boundary, and `getFrame` returns
  a fresh copy or null. Removing the last subscriber turns rendering off.
  Width/height come from the core, not client constants. Attachment while
  paused waits for subsequent CPU execution; there is no synthetic force-frame.
* `keyDown` / `keyUp` use finite BBC physical labels, independent of browser
  events. Browser adapter handles natural punctuation, physical layout,
  host key aliases, held key state, guest auto-repeat, minimum make/break
  time, focus/visibility release. BREAK uses the real core reset flag.
  Host numpad digits/Enter map to ordinary keys, not distinct Master keypad
  matrix switches. Releasing host-owned keys does not cancel synthetic
  SHIFT for disc autoboot. Hidden browser tabs drop scheduling debt.
* `mountDisc`, `ejectDisc`, and `exportDisc` require a paused machine and
  nonspinning drive; DRIVE_BUSY explicitly rejects unsafe media mutations.
  Supported images are 512–204800 bytes, whole 256-byte sectors, SSD only.
  A short SSD is accepted. The image is copied into private MEMFS; mounting
  replaces the drive rather than appending a carousel. Protected is default.
  Writable image sectors persist across BREAK and power-on. Export copies
  the latest bytes, never mutates the original host file. Out-of-geometry
  writes are ignored; arbitrary flux formats cannot be saved as SSD.
  `reset({autoboot:true})` requires drive 0, power-on resets, holds Shift
  for the existing timer's 3M guest cycles, then releases. BASIC Run never
  requests autoboot. Standalone model changes transfer mounted images if
  safe, reject while a writable drive spins, and offer explicit export.
* Optional sound starts when the user enables audio. The core's SN76489
  synthesis produces 44.1 kHz mono signed PCM into an 8192-sample ring,
  dropping oldest on overflow; no blocking host driver. JS drains bounded
  copies in realtime only, scheduling Web Audio chunks within a short
  latency window. Pause/reset/turbo/mute flush or discard queued output.
  After the first audio attachment the sound chip remains accurately
  clocked even when muted, maintaining phase across subsequent runs; late
  attachment cannot reconstruct audio rendered before that activation.
  The adapter closes its AudioContext on detachment, not on every Run.
  Audio device quality and exact browser-specific latency are not guaranteed.

## 8. Owlet migration and deliberate limitations

Keep an adapter in the Owlet tree between its Emulator wrapper and the
BeebJIT API, not in the engine. Initially support model selection,
tokenisation, Run/re-run, start/pause, screen, time counter and keyboard;
then sound and export. Keep editor/parser/Monaco, routing, source sharing
and existing dialect names unchanged. The adapter translates model flags
and binary strings, attaches display/input/audio, routes errors and
updates Owlet's onProgramStart/onRunningChange callbacks. Use
`runBasic(..., {start: false})` when a client needs to attach/reset its watch
state before the first guest instruction of RUN, then call start. Preserve
`cyclesBefore` display offset in Owlet for legacy links, not in core cycles.
Retain jsbeeb as option/reference until feature parity. A full removal of
jsbeeb also requires independent BASIC IV tokenisation and helper replacements;
it is not required to remove jsbeeb from live machine execution.

Additional capabilities before declaring full Owlet equivalence:

* Extended mapped-memory API, effective bank listing, registers plus
  video state (CRTC, ULA palette/control, IC32 wrap/teletext, shadow).
  Test scrolled screen export, bank aliasing and Master shadow screen
  against Owlet's memory-range and disc-export tests.
* Instruction-sensitive BASIC watch hooks (address, value, PC, cycle at
  write; IRQ event). Current wasmjit bypasses ordinary instruction-by-
  instruction callbacks. Implement opt-in trace/debug mode in the reference
  interpreter first; preserve observable writes/interrupts and never silently
  miss JIT stores. Gate hooks on supported backend or offer an explicit
  safe fallback only after tested backend state handoff. No JS callback in
  normal CPU hot path; buffered events can be considered only if debugger
  semantics are preserved. Test BASIC error handling, variable/line
  tracking and step behavior. Define beam geometry separately.
* Legacy partial snapshot import can use a model-checked explicit adapter
  for RAM, registers, CRTC/ULA and controlled device state setters.
  Do not map I/O writes to bbc_memory_write. True snapshot/restore is a
  separate versioned capability with CPU, memory, bank map, devices,
  timing, disk state, ROM identity and JIT invalidation. No full snapshot
  advertised until round-trip differential tests pass. Do not use
  BEMSNAP1 or Owlet's partial snapshot as an exact boot checkpoint.

## 9. Usage examples (proposed, not yet executable)

Standalone browser, independent of editor:

```js
const emu = await createEmulator({
  profile: "B-no-GXR", backend: "wasmjit",
  optimizations: ["regions", "bridge", "prefix", "rom-epoch"]
});
const display = attachDisplay(emu, canvas);
const keyboard = attachKeyboard(emu, canvas, { layout: "natural" });
await emu.mountDisc(0, new Uint8Array(await file.arrayBuffer()));
await emu.reset({ kind: "power-on", autoboot: true }); // SHIFT held at boot
await emu.start();
// Pause, change speed, swap disc, export writable copy as desired.
// On removal: detach adapters and await emu.dispose().
```

Owlet controller: reuse machine for every Run; rebuild only for machine
selection or backend changes.

```js
const emu = await createEmulator({ profile: "B" });
attachDisplay(emu, canvas);
attachKeyboard(emu, canvas, { layout: "natural" });
const tokenised = tokeniseBasicII(editorText);
const bytes = Uint8Array.from(tokenised, c => c.charCodeAt(0)); // known binary string
const { page, top } = await emu.runBasic({ bytes, dialect: "II" });
// Display BASIC output as it appears; no remote BeebJIT service.
```

Headless test: same API without DOM or SDL, start false leaves RUN queued.

```js
const emu = await createEmulator({ profile: "Master" });
try {
  await emu.runBasic({bytes: basicIVFixture, dialect: "IV"}, {start: false});
  await emu.runCycles(300_000);
  // Compare memory/registers with the interpreter reference.
} finally {
  await emu.dispose();
}
```

## 10. Implementation milestones and acceptance checks

| Milestone | Scope and exit condition |
| --- | --- |
| 17 (this document) | Source audit, ROM and boot probe, agree public contract, preserve existing build. |
| 18 | Modular no-main build and C lifecycle: create/reset/run/pause/destroy and headless memory/register read; test three profiles, two backends, repeated create/destroy/reset, isolated modules, no DOM, proper error and timer/channel cleanup. |
| 19 | Reliable BASIC-ready detection + validated write/install/RUN helper. Headless program fixtures in all three profiles, interpreter/JIT parity, repeated Run resets variables and media/keyboard policy, oversized/malformed data rejected, BASIC II/IV coherence, tests of buffer wrap/full. Measure warm and cold Run latency in Safari. |
| 20 | Browser standalone demonstrator with display, full keyboard bindings, speed/pause/reset and SSD mount/export; optional audio after gesture. Verify realtime vs turbo, clicks and focus, background/resume, MODE 7 and graphics modes, disk read and write protection. |
| 21 | Owlet adapter: run, re-run, config switches, sound, pause/resume and existing source/share flow. Test concurrent selection/Run cancellation; no fallback that secretly runs the program in jsbeeb. Migrate advanced inspection/export/debug/snapshot separately as capabilities are implemented. |
| 22 | Observational memory views, native CRTC screen capture, Owlet Save memory and SCREEN export. Verify model/backend parity, physical Master banks, scroll ordering and real SSD reload. |

Testing strategy:
- Preserve existing test_emscripten.sh and all 44 milestone 16
  differential cases in test_wasm_jit.sh; opt-in combinations unchanged.
- Add Node API integration tests independent of old process-per-run CLI.
  For boot and BASIC execution use both backends and all three profiles;
  check guest output/markers and workspace bytes, not just exit codes.
  Fixtures: PRINT, integer variables, procedures, assembler,
  GXR-only drawing vs no-GXR, Master BASIC IV syntax, large valid and
  oversized programs, stale code after host writes, bank switches, reset
  during disc use, ring-buffer wrap. Compare cycle counters, registers,
  memory, IRQ timing and frame contents when deterministic.
- Repeat >=100 Run/reset cycles and >=20 create/dispose or profile switches,
  check retained allocations/table entries/files/listeners and bounded
  queues, after warmup; linear WASM memory high-water size alone does not
  prove a leak. Include forced memory growth and stale-operation rejection.
- Browser tests across Safari and Chromium: frame correctness (RGB,
  teletext, bitmap), natural/physical keys, audio permission/status,
  no background catchup or stuck input, pause/resume/cancel, error recovery,
  zero activity after disposal. Use the actual client, not just screenshot.
- Compare old harness and new on same machine and workload, same JIT
  flags/clock policy. User's milestone 16 Safari CLOCKSP observation:
  1354 MHz. Treat as historical baseline; establish controlled new
  comparisons, target no material regression (investigate >5% median),
  and keep benchmark instrumentation out of production.

Milestone 20 implementation is now available in the static bundle:
`index.html` is the standalone front end, `smoke.html` is the diagnostics
page, and `browser.mjs` supplies optional host adapters. Both assertion
and release integration suites pass on all six model/backend pairs.
The in-app browser verified keyboard-to-canvas, model and speed
controls, SSD file selection/catalogue, and actual SHIFT autoboot.
Native Safari, browser audio playback/download, background-tab resume
and controlled browser performance comparisons remain independent
verification items. See README-WASM.md for the precise test coverage.

Initial design intentionally avoids Worker/threading and boot snapshots.
Main-thread cooperative scheduling gives the simplest bridge to existing
Owlet synchronous peek/debug needs and can reuse the already-tested
bounded browser slices. A Worker transport can be added later with an
asynchronous inspection/snapshot protocol, rather than exposing WASM
memory or trying to silently change synchronous semantics. Validate
responsiveness before deciding.

Local development ROMs/disk images are already available. A distributed
library should bundle only authorized assets or use caller-supplied ROMs,
and review ROM and disk rights, BeebJIT COPYING and Owlet GPL-3.0-or-later
requirements before public distribution. Do not include test images or
remote service credentials in the reusable package.


## Milestone 22 — implemented inspection API

ABI 5 adds these read-only methods; the program view keeps its existing
semantics and writes remain confined to main RAM.

```js
emu.readMemory(0x3000, 16, {kind: "shadow"}); // Master
emu.readMemory(0x8000, 0x4000, {kind: "bank", bank: 12});
emu.readMemory(0x8000, 16, {kind: "andy"});   // Master
emu.memoryBanks();
emu.bankPagedBy(0x8c);
const video = emu.getVideoState(); // copied CRTC, wrap, ROMSEL, ACCCON, ULA
const {base, bytes} = emu.captureScreen(); // native display-address order
```

Explicit views substitute physical memory in the region named by the view,
and use the foreground program view outside that region. Model B bank
numbers alias C–F as in the hardware; Master main/shadow use ACCCON's X
mapping only to locate the underlying storage, not to change hardware
state. The active sideways bank is observed in place, including data
underlying ANDY. Reads reject device ranges &FC00–&FEFF, do not execute
guest cycles or hardware read callbacks, and return independent copies.
The CRTC screen export uses current programmed R12/R13, IC32 wrapping
and actual video-selected RAM, not the CPU mapping. It is a memory
snapshot at a synchronous slice boundary, not a lossless raster or
whole-machine snapshot. It has no mode/palette metadata in DFS SCREEN.

## Milestone 23 — debugger consumer

Owlet now uses the ABI 5 memory and registers APIs for a non-invasive
BASIC watch. Sampling is opt-in and synchronous at JavaScript slice
boundaries; it does not add callbacks to native instruction or memory
write paths, change the backend, or modify the clock. The consumer
can observe current BASIC II/IV workspace, source location and MOS VDU
values using read-only accesses. Samples are not an event log: handled
errors, transient writes, precise statement tracking and raster/beam
geometry require additional opt-in instrumentation. The reference
debugger remains available explicitly for those features.

## Milestone 24 — partial legacy snapshot import (ABI 6)

Legacy Owlet/BBCMicrobot JSON contains `RAM` (base64 32768 bytes),
`CPU6502` ({PC,A,X,Y,S,F}), `CRTC` (16–18 byte values),
`ULAcontrol` and `ULApalette` (16 legacy colour values).
The reusable API validates this shape and uses the saved MOS language ROM
number, ROM type table and extended FILEV to infer a supported Model B
ROM layout. This is not verification of the original ROM contents,
because they are absent from the old format.

```js
import {createEmulator, legacySnapshotInfo} from "./emulator.mjs";
const {profile, romLayout} = legacySnapshotInfo(savedState);
const emu = await createEmulator({profile, romLayout, backend:"wasmjit"});
await emu.restoreLegacySnapshot(savedState, {start:false});
// RAM, CPU registers and programmed display state now reflect the snapshot.
await emu.start();
```

`romLayout` defaults to `standard`; the other supported configurations
are `legacy-owlet` (BASIC F, DFS E, optional GXR D) and
`legacy-native` (BASIC C, DFS D, GXR E). Regular machine profiles and
their ordinary boot/Run behavior are unchanged. A restore rejects a
mismatched layout, malformed data, unknown configurations, custom ROMs
or mounted discs before modifying the machine. Boot is cancellable and
provides clean peripheral defaults; the apply operation is synchronous
and invalidates translated code through the normal RAM-write path.
No guest RUN command is injected. CRTC writes go through actual device
setters so derived timing is updated. The saved writable registers,
control and palette are restored, ROMSEL inferred from MOS &F4,
and IC32 screen wrap from MOS MODE at &355. The palette is now also
exposed in `getVideoState().palette` as a detached raw ULA nibble array.

No claim of exact cycle/raster/peripheral restoration: CPU flags B/U
are not saved in this format, read-only light-pen registers, VIA and
other device state, sound, disc state, ROM bytes and wall/guest timing
phase are absent. Snapshot import covers the known MOS 1.20/BASIC II/
DFS 0.90 combinations, not Master, arbitrary ROM images, BEMSNAP1,
or automatic looping. Owlet reports partial restore and keeps the
source available for an explicit fresh Run; normal pause/resume does
not rebuild the restored layout. No server or new runtime hosting
requirement is introduced.
