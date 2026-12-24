# beebjit WebAssembly development

## Baseline

This checkout was cloned from the local Emscripten branch at `08f608d` (Get
fullscreen working), based on cached upstream master `2e2b6c6`. The original
checkout is unchanged. The public fork is tommy9/beebjit-wasm; the upstream
repository is scarybeasts/beebjit. The history of the port was cleaned for
release, so earlier fork-specific commit IDs below are historical references. The supplied GitHub ZIP `beebjit-master.zip` identifies revision
`80ed51d4a865bc48700af5a817f100fd989896d7` (12 December 2026). The upstream
changes relative to `2e2b6c6` have been merged into this working tree and tested.
The ZIP is not a Git repository, so the working tree still records the local
Emscripten branch as its Git base rather than a new upstream merge commit.
The original port's pre-merge edits are backed up under `.cache/pre-upstream-backup/`.
The overlapping C files were normalized with clang-format to reconcile the old
port's formatting-only changes. Native builds have not yet been revalidated.

The WebAssembly build defaults to the existing C 6502/65C12 interpreter. The
native JIT and inturbo backends are not WebAssembly-compatible. An experimental
separate `wasmjit` backend now performs real dynamic compilation of a subset
of guest instructions; see below. The existing browser shell is retained as an
emulator test harness; the BASIC editor is a separate future project.

## Build and run

Prerequisites: Emscripten (tested with 4.0.20 and its SDL2 port), a shell, and
Node.js for headless tests. The build automatically sources the SDK under
`$HOME/Downloads/emsdk` if `emcc` is not on PATH. Set `EMSDK_DIR` if installed
elsewhere. Compiler cache writes go to `.cache/` unless `EM_CACHE` is supplied;
the first build seeds the cache from the SDK when available (about 790 MB on
this machine). The script does not modify the SDK or the original checkout.

```sh
./build_emscripten.sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory dist
```

Navigate to <http://127.0.0.1:8000/beebjit.html> in a browser. The output is in
`dist/`: HTML, JavaScript, WASM and the existing ROM/test-disk package. Historical generated root files have been removed from source control. The package is for local development, not a public deployment;
check ROM and disk-image distribution rights before publishing.

## Browser fast mode and performance

Launch-time `-fast` and the HTML checkbox now both use the BBC core's fast flag
and scheduler. The checkbox starts in the requested state and updates when the
core changes mode. Physical keys no longer throttle the CPU. Browser events are drained into a
FIFO, with brief minimum make/break durations so even short taps survive BBC
keyboard scanning. Host OS repeats are ignored in favour of guest repeats.
The interactive fast-mode checkbox keeps system VIA Timer 1 (MOS keyboard
scanning, autorepeat and TIME) on wall-clock time unless `-accurate` was
explicitly requested. Toggling back restores the original timer clock.
Startup `-fast` retains beebjit's native default of inaccurate, wall-clock
peripherals unless `-accurate` is also given; toggling from normal mode affects
only system VIA Timer 1, not other peripherals. These modes are not equivalent
benchmarks. With `-accurate`, guest keyboard repeat will accelerate with
emulated time.

The browser build adds a content hash to JS/WASM/data asset URLs. Refresh the
page after compiling; Python's static HTTP server does not auto-reload tabs.

Benchmark URL and manual BBC BASIC command:

```
http://localhost:8000/beebjit.html?-0&test/perf/clocksp.ssd&-autoboot&-fast&-log&perf:speed
CH."CLOCKSP"
```

Baseline on the pre-upstream-merge, fast-mode-fixed interpreter (20 Dec 2026):
CLOCKSP combined average **716.02 MHz**, user prior observation **687.17 MHz**.
The promoted upstream snapshot (`80ed51d4`, browser build `a8a2c9e5ec111623`)
measured **638.57 MHz** combined average on a clean second run in the same
in-app browser, with roughly 590–650 MHz core-logged throughput and around
50 FPS. This is about 11% below the earlier 716.02 MHz observation; the cause
has not been isolated, and single runs are not controlled benchmarks.
CLOCKSP's reported combined figure is a separate second pass through the eight
benchmarks (not an arithmetic mean of the first eight lines); wait for it to
finish without changing the speed setting.
The core log showed about 650–710 MHz depending on workload, and about 50 FPS
in the startup `-fast` mode. Before the scheduler fix the `-fast` argument alone
left the browser scheduler at 2 MHz; compare future runs using the same fixed
build, browser, workload, accuracy flags and actual core cycles per wall second.

Browser smoke tests on the promoted upstream snapshot: BASIC prompt, startup
fast checkbox, disk loading of CLOCKSP, and exact `ABC` output for 10 ms,
50 ms and 100 ms key presses after toggling fast mode. All five headless tests
passed again (CPU test 158,411 cycles, timing test 155,457 cycles, and Master
regression 1,386 cycles before the success register).

Keyboard regression (browser build `6bccbd7f5d1f71de`): after enabling fast
mode with the checkbox, all 26 alphabet characters and `AABBCCDDEEFF` were
entered correctly using 12 ms key holds. Launch-time `-fast` also entered
`THEQUICKBROWNFOXJUMPSOVERTHELAZYDOG` correctly. A 1.5 second key hold produced
roughly 13–14 characters in both normal and fast mode, with fast-mode core logs
remaining above 600 MHz. All five headless regression checks passed. These
browser checks exercise sequential input, not all overlapping physical key
combinations or games.

## Headless verification

```sh
./test_emscripten.sh
```

This builds upstream's generated test ROMs using a host C compiler (`CC` can
be overridden), packages them in a separate `dist-test/` build and runs both
standard ROM cycle-budget tests and the CPU/memory, timing and Master ROM
regressions. The regression ROMs must return `0x434241`; a cycle-limit stop
returns `0xFFFFFFFE`. In WASM, the test-map crash register now exits with an
error instead of writing to a valid linear-memory address. This prevents false
positive test successes. ROM writes are now explicitly checked in the Model B
memory callback, rather than relying on native virtual-memory remapping.

To run just the normal build in Node:

```sh
(cd dist && node beebjit.js -headless -mode interp -fast -accurate -cycles 2000000 -expect fffffffe)
```

For a fast and repeatable CPU-only throughput baseline, run:

```sh
./benchmark_emscripten.sh
```

This generates upstream's performance ROM with 16 NOPs per iteration and
2^24 iterations, runs it three times in accurate interpreter mode, and reports
actual emulated cycles / elapsed host milliseconds (MHz). Startup, ROM loading,
and setup are excluded from the timed region. This is a synthetic workload,
not a replacement for CLOCKSP or real BBC software profiling.
Baseline (Node 22.23.1, accurate interpreter, 20 Dec 2026): all three runs
completed 621,024,541 emulated cycles with result `0x434241`, at 291.75,
283.03 and 291.56 MHz respectively (median 291.56 MHz).

WASM headless execution is currently single-use and requires a finite cycle
budget. It reports cycles, program counter, result, elapsed milliseconds and MHz. The process exits rather
than attempting native CPU-thread cleanup. Headless frame capture is not yet
supported. The normal browser and Node headless builds share the same core.

## Experimental WebAssembly JIT (milestone 2)

Enable it explicitly with `-mode wasmjit` (URL flags separated by ampersands).
The production/default mode is still `interp`, and `-fast` is independent of
the CPU driver.

```
http://localhost:8000/beebjit.html?-fast&-mode&wasmjit&-log&perf:speed
```

For an in-browser demonstration at the BASIC prompt, enter these as separate
lines:

```basic
P%=2304:[LDX #0:.L INX:BNE L:RTS]
CALL 2304
FOR I%=1 TO 100000:CALL 2304:NEXT
```

The assembler listing should show the routine at &900. In the performance log
`c1/s` is the rate of successful block compilations and `c2/s` is the rate of
guest cycles executed in generated code. The initial CALL should produce at
least one compilation and nonzero generated-code cycles. The repeated-CALL
demo produced 127,677,380 generated guest cycles in one logging interval on the
milestone-one browser-tested build (`6f9242ac97dba632`).

### Architecture and safeguards

- `wasm_jit.c` uses a directly indexed hotness table and bounded cache
  (nine visits including the compiling visit, at most 4,096 live modules and
  8,192 successful compilations over a session). Snapshots are compared in
  unaligned-safe 64-bit chunks before each entry. This covers self-modifying
  code, bank switches and state changes. Rejected addresses are currently
  left to the interpreter for the rest of the session.
- `wasm_jit.js` emits real WebAssembly binary modules, instantiates them
  against the emulator's linear memory and installs them in Emscripten's
  function table. Generated functions are invoked directly via Wasm
  `call_indirect`, not via a JavaScript function on every block dispatch.
  No JavaScript source generation or eval is used.
- A scratch ABI carries A/X/Y/P/PC/S, read/write bases, and the interpreter's
  live callback thresholds. Consecutive compiled blocks share that scratch
  state and can chain without unpacking flags into the interpreter.
  Self-backedge loops can execute many iterations within one compiled call.
- All blocks leave strictly positive timer countdown. Guards return a valid
  executed prefix before decimal ADC/SBC, callback-required reads/writes
  (including Master shadow memory), or a store targeting the current block's
  code region. Every subsequent block validates its own code snapshot.
  The C interpreter owns timer/interrupt edges, debugger/replay callbacks,
  I/O and all unsupported instructions.
- Scope: 139 common NMOS/CMOS opcodes, including immediate, zero-page,
  zero-page-indexed, absolute, absolute-indexed and indexed-indirect forms
  of loads/stores, logic, comparisons, binary ADC/SBC, BIT, register shifts
  and selected memory RMW, branches, JMP/JSR/RTS and stack/register
  operations. Indexed reads count page crossings; writes include their
  fixed penalty; zero-page pointer and 16-bit address wrap are preserved.
  Code starts in &0200–&FBFF, now including BASIC/other banked ROM and MOS.
  Decimal arithmetic, PLP/RTI/BRK, interrupt-flag changes, indirect JMP,
  CPU-specific/undocumented opcodes, and absolute-indexed RMW fall back.
  This is still a separate bootstrap compiler, not yet a port of the native
  JIT's full micro-op optimizer. Default interpreter remains a separate
  specialization with no JIT instruction checks.

### Verification

```sh
./test_wasm_jit.sh
```

All 280,485 register/flag/branch/memory/stack code-generator checks passed
using real emitted Wasm modules, including exhaustive 256 x 256 x 2 binary ADC/SBC operands
and carry inputs for each opcode, addressing-mode wraps, MMIO/decimal
guards, shifts/rotates, and write-overlap bailouts. All 15 integration comparisons also passed. The suite compares cycles, exit result, terminal registers and a digest of visible
64 KiB memory in accurate interpreter and experimental JIT modes. Includes
normal Model B/Master ROMs (2 million and 20 million cycle budgets),
upstream CPU/memory, timing and Master regression
ROMs, self-modifying code, switched sideways ROMs at the same address and
multiple loop deadline stops. This time compiled coverage includes 75,818
cycles in the upstream CPU ROM and 558,186/903,070 cycles during Model B/Master
two-million-cycle boot tests; the very short Master regression remains
interpreter-only.

The hot NOP benchmark ran 621,024,541 emulated cycles in both modes with
identical final PC, registers, memory digest and success result. Latest
same-build Node 22.23.1 measurements (`-fast -accurate`, Dec 20 2026):

| Mode | Throughput | Generated guest cycles |
|---|---:|---:|
| Interpreter | 284.00 MHz | 0 |
| Experimental WASM JIT | 5,264.81 MHz | 616,975,489 |

This is around 18.5x for this highly favourable synthetic workload, not a
claim of general BBC speedup. Prior milestone's same-build measurements:
292.61 MHz interpreter and 4,549.63 MHz JIT.

Browser CLOCKSP now generates code from BASIC ROM. An intermediate build
(`fdd934094af838ae`, before block chaining and stack operations) completed
with **612.67 MHz** combined average. The delivered browser build
(`3e8396670a0ba492`) adds direct cached dispatch, stack calls/returns and
chunked snapshot comparison, and completed CLOCKSP with **734.80 MHz**
combined average:

| CLOCKSP test | Intermediate JIT | Delivered JIT |
|---|---:|---:|
| Real REPEAT loop | 518.98 MHz | 605.61 MHz |
| Integer REPEAT loop | 509.59 MHz | 619.17 MHz |
| Real FOR loop | 648.92 MHz | 764.17 MHz |
| Integer FOR loop | 706.34 MHz | 864.07 MHz |
| Trig/Log test | 661.53 MHz | 734.25 MHz |
| String manipulation | 685.67 MHz | 770.65 MHz |
| Procedure call | 505.97 MHz | 624.51 MHz |
| GOSUB call | 587.85 MHz | 710.33 MHz |
| Combined (separate pass) | 612.67 MHz | **734.80 MHz** |

The prior interpreter baseline was 638.57 MHz and the user's prior
observation 687.17 MHz. These are historical single runs, not a controlled
same-build interpreter/JIT comparison. Idle BASIC prompt remains slower in
JIT mode (~510 MHz vs ~640 MHz interpreter); keep the interpreter default
until general performance and compatibility are validated. The expanded
JIT is now useful for testing real software with the opt-in URL:

```
http://localhost:8000/beebjit.html?-0&test/perf/clocksp.ssd&-autoboot&-fast&-mode&wasmjit&-log&perf:speed
```


## Experimental WASM JIT: milestone 3 (trace and state optimisation)

Build `db76e87d1da5501d` uses the same `-mode&wasmjit` URL. No
changes to keyboard pacing, default interpreter, or supported opcode list.

- Keep the fall-through path of conditional branches in the same compiled
  region, with exact taken-path exits and conservative timer budgets.
- Store N/Z lazily and materialize status only when required; preserve
  independent N/Z for BIT. Only load and store needed/changed guest registers.
- Specialize direct memory access for standard callback thresholds, while
  retaining indexed MMIO guards and RAM code-overlap checks. Master
  contextual shadow mappings fall back to the interpreter.
- Raise the ROM hot threshold from 8 to 48 to reduce cold compilation of
  short-lived boot paths. RAM retains the original threshold.

All 280,489 emitted-code tests and 16 accurate interpreter/JIT differential
comparisons pass, including new trace exits, BIT/PHP and specialized MMIO
guards, and a deterministic replay of typing `CH."CLOCKSP"` at boot. The
test build embeds the capture (generated by
`make_wasm_jit_benchmark_replay.py`); repeat the 100-million-cycle run with:

```sh
WASM_TEST_ROMS=1 ./build_emscripten.sh
cd dist-test
node beebjit.js -headless -mode wasmjit -fast -accurate -0 test/perf/clocksp.ssd -autoboot -replay clocksp.cap -cycles 100000000 -expect fffffffe
```

Both JIT and interpreter end at PC &9980 with identical register state
and visible-memory digest C361290F. The previous JIT compiled 1,523 modules
and executed 71,158,161 compiled guest cycles; this one compiles 1,912
modules and executes 85,638,151 compiled guest cycles. Cold Node runs
(including synchronous compilation) are slower: about 167–172 MHz versus
about 190 MHz for milestone 2. This is separate from the browser CLOCKSP
steady workload. Reducing compilation latency remains an important goal.

Browser CLOCKSP individual tests (MHz, compared with milestone 2's
historical single run, not a controlled multi-run comparison):

| CLOCKSP test | Milestone 2 | Milestone 3 |
|---|---:|---:|
| Real REPEAT loop | 605.61 | 845.36 |
| Integer REPEAT loop | 619.17 | 853.57 |
| Real FOR loop | 764.17 | 1,051.33 |
| Integer FOR loop | 864.07 | 1,358.77 |
| Trig/Log test | 734.25 | 1,028.40 |
| String manipulation | 770.65 | 1,051.30 |
| Procedure call | 624.51 | 943.72 |
| GOSUB call | 710.33 | 1,404.05 |
| Combined (separate pass) | 734.80 | **1,116.09** |

The combined result is 51.9% faster than the previous JIT browser run,
and 62.4% above the user’s original 687.17 MHz observation. The browser
console also showed steady BASIC hot regions above 1,000 MHz. Idle BASIC
prompt still runs slower (approximately 465 MHz JIT in this run).

## Experimental WASM JIT: milestone 4 (linked forward control flow)

Build `fc7094090a43c988` keeps the same browser URL and opcode coverage,
and does not change keyboard handling or the default interpreter.

- A taken forward branch to an instruction boundary in the same trace
  becomes a structured Wasm branch, rather than committing CPU state and
  dispatching again. Nested labels support multiple overlapping destinations.
  Cycle credit accounts for skipped instructions and taken/page-cross branch
  penalties; dynamic indexed penalties only apply to executed instructions.
  Branches outside the trace still use guarded dispatch.
- Keep lazy N/Z flags in the shared scratch ABI between compiled blocks.
  Materialize P when pushing it or returning to the interpreter.
- Separate cold compilation/invalidation from the hot cached dispatch path.
  Cached entries bypass the redundant hotness counter check, but **all**
  cached entries still compare their instruction snapshots. Self-modifying
  RAM, sideways ROM changes, callbacks and timer limits retain their guards.
- Cache immutable opcode decoding tables; append byte fragments without
  temporary flattened arrays, use local.tee for transfers and register
  increments, and omit unnecessary fixed-address calculation.

The test suite now runs 282,502 emitted-code cases in each flag ABI
(565,004 executions total), including randomized forward control-flow
graphs, nested branch exits, skipped MMIO, page crossings, linked-loop
deadline exits, and an unmaterialized flag handoff between two separately
generated modules. All 16 full emulator interpreter/JIT comparisons pass.
The 100-million-cycle CLOCKSP replay has identical final state and
memory digest C361290F; 86,407,764 cycles execute in compiled code
(86.4%, up from 85.6%) using 1,907 compiled modules (previously 1,912).

Browser CLOCKSP individual results, in MHz (historical single run comparison):

| CLOCKSP test | Milestone 3 | Milestone 4 |
|---|---:|---:|
| Real REPEAT loop | 845.36 | 953.48 |
| Integer REPEAT loop | 853.57 | 948.41 |
| Real FOR loop | 1,051.33 | 1,082.45 |
| Integer FOR loop | 1,358.77 | 1,435.48 |
| Trig/Log test | 1,028.40 | 1,124.18 |
| String manipulation | 1,051.30 | 1,192.62 |
| Procedure call | 943.72 | 1,076.20 |
| GOSUB call | 1,404.05 | 1,510.06 |
| Combined (separate pass) | 1,116.09 | **1,216.45** |

Combined gain: 9.0% over milestone 3 and 77.0% above the user's
original 687.17 MHz measurement. Idle BASIC remains slower than the
interpreter (about 474 MHz in the new browser run).

Five alternating cold-start Node runs of the 100-million-cycle replay
(accurate mode, includes synchronous compilation) produced medians of
142.51 MHz for milestone 3 and 153.47 MHz for milestone 4 (+7.7%).
The measured ranges were 141.18–146.98 and 143.85–155.09 MHz respectively.
This is an improvement in end-to-end cold replay, not an isolated measure
of compiler latency. Repeat the comparison with:

```sh
./benchmark_wasm_jit_replay.sh .cache/milestone3/dist-test dist-test
```

The previous source and build are retained locally in
`.cache/milestone3`. Normal browser usage and the experimental opt-in
remain unchanged. No arbitrary cross-module branches were introduced:
non-local control flow still uses the validated C dispatcher.

## Experimental WASM JIT: milestone 5 (native optimizer reuse)

Build `4b584829cbf9546b` integrates a first architecture-independent
slice of Chris Evans' native optimizer. Same experimental browser URL,
opcode coverage and keyboard behavior as milestone 4.

### Native compiler architecture

The native pipeline in `jit_compiler.c` decodes into
`jit_opcode_details` and `asm_uop`, runs pre-rewrite optimization,
adds countdown accounting, performs backend-specific rewrites, runs
post-rewrite optimization and emits native instructions.

| Native pass | WASM integration / assessment |
|---|---|
| Known register, carry and decimal values | Shared original analysis in `jit_optimizer_values.h`; native calls it as before, WASM uses it through `wasm_jit_values.c`. |
| Replace uops with constants, ADD/SUB, known index | WASM consumes shared facts to specialize register reads/updates, carry inputs, indexed addressing and binary-mode guards. |
| Repeated addressing loads | Adapted native `eliminate_mode_loads`: cache the zero-page pointer behind repeated (zp),Y accesses; invalidate at linked branch joins, BASE clobbers and potential pointer writes. |
| NZ and C/V saving elimination; redundant loads | Native uses host flag/register reconstruction; WASM already uses lazy NZ and persistent scratch state. Further dead-write elimination requires liveness at all guard/branch exits. |
| Opcode merging and delay-loop collapsing | Promising next passes, but need precise timer-budget behavior, code invalidation and fallback state. |
| Native machine-code rewrite/emission, metadata and fixups | Backend-specific; cannot directly emit Wasm. Need an explicit uop-to-Wasm lowering and control-flow/timer contract. |

The shared known-value analysis is the native algorithm factored into
a small header, **not** a JS reimplementation. The WASM adapter reads
the existing CPU metadata tables and precomputes a fact record per
instruction address. It conservatively resets all facts at potential
forward-branch targets to avoid using a value from a skipped instruction.
A successful generated ADC/SBC also establishes binary mode for the
next instruction unless a branch join makes that fact unknown.

WASM's byte-snapshot, callback, self-write, timer, and non-local dispatch
mechanisms are unchanged. It does not yet use the entire native uop
decoder/rewriter; in particular, native optimization assumes instruction
fixups can reconstruct state on exits, while our current WASM ABI must
commit exact state at all guarded exits.

### Verification

A separate import-free test Wasm module compiles the real shared C
analysis and feeds its facts to the JS code generator. This allows the
same exhaustive and randomized emitted-code tests to run in three
configurations: packed flags, lazy chained flags, and lazy chained
flags plus native optimizer facts. Counts: 282,509, 282,509 and
282,515, respectively (847,533 total checks). Includes explicit tests
for facts invalidated at joins, decimal bailout, branch carry, page
crossings, indirect base alias writes and entry into an otherwise
redundant indirect-base load. All 16 accurate emulator differential
checks pass. Both modes still end the 100-million-cycle CLOCKSP replay
at &9980 with memory digest C361290F. JIT executes 86,417,635 guest
cycles in generated code (1,907 compiled modules).

The native source refactor passes strict Clang syntax/warning checks;
the full native-machine-code regression suite has not been run in this
milestone.

Browser CLOCKSP individual tests (MHz, historical single runs):

| CLOCKSP test | Milestone 4 | Milestone 5 |
|---|---:|---:|
| Real REPEAT loop | 953.48 | 1,009.85 |
| Integer REPEAT loop | 948.41 | 1,004.20 |
| Real FOR loop | 1,082.45 | 1,127.75 |
| Integer FOR loop | 1,435.48 | 1,495.79 |
| Trig/Log test | 1,124.18 | 1,184.16 |
| String manipulation | 1,192.62 | 1,245.71 |
| Procedure call | 1,076.20 | 1,098.22 |
| GOSUB call | 1,510.06 | 1,601.42 |
| Combined (separate pass) | 1,216.45 | **1,265.57** |

This is +4.0% over milestone 4 and +84.2% over the user's original
687.17 MHz observation. Idle BASIC is still slower than the interpreter
(approximately 490 MHz in the new browser run).

Five alternating cold-start Node CLOCKSP replay runs (including
compilation) showed median 170.19 MHz for milestone 4 and 176.11 MHz
for milestone 5 (+3.5%). Ranges 169.33–171.60 and 169.75–178.10 MHz.
These are same-session measurements; absolute results from earlier
sessions are not directly comparable. Repeat with:

```sh
./benchmark_wasm_jit_replay.sh .cache/milestone4/dist-test dist-test
```

The previous source and browser/test distributions are saved in
`.cache/milestone4`.

## Experimental WASM JIT: milestone 6 (merged instructions and collapsed loops)

Build `c3f95c2e7febf090` adapts the native
`jit_optimizer_merge_opcodes`, `jit_optimizer_collapse_delay_loops`
and `jit_optimizer_collapse_indefinite_loops` patterns to the WASM backend.

- Merge up to seven consecutive identical INX/INY/DEX/DEY or accumulator
  ASL/LSR/ROL/ROR instructions. Keep exact 6502 cycle cost and final
  N/Z/C; rotate through the nine-bit C:A pair. An incoming forward
  branch target splits the run, and the full original instruction byte
  range remains in the cache snapshot.
- Collapse NOP-padded DEX/DEY; BNE self-loops as the native optimizer
  does. Also support the symmetric INX/INY case. Compute the number of
  complete iterations that can run before the next deadline, including
  the 256-iteration zero-register wrap and final shorter BNE cost.
- Collapse read-only LDA/CMP polling loops followed by BCC/BEQ/BNE
  back to the entry, when the first iteration establishes a fixed
  point. Only immediate, zero-page and direct absolute reads below
  &FC00 on the standard memory map are accepted. Do not collapse
  interrupt-flag changes, MMIO, writes, dynamic operands or a CMP
  followed by LDA (which may require a second iteration to stabilize).

The WASM backend retains its own conservative timer contract:
for a taken iteration costing C cycles, at most
floor((remaining - 1) / C) complete iterations run. The reference
interpreter handles partial iterations at timer/IRQ edges. All code
snapshots, guard exits and self-write checks stay in place.

Tests: 377,767 cases each for packed and chained flags, 377,773 with
the native facts enabled (1,133,307 total). Includes every 8-bit input,
both carries, merged runs longer than seven, every counter value with
short/long deadlines and crossing/non-crossing branches, internal
branch targets, and unstable polling patterns. All **21** full emulator
differential comparisons pass. New `wasmjit_loops.rom` tests a warmed
collapsed RAM loop, patches DEX to INX, interrupts the loop with a real
VIA IRQ, and waits in a read-only poll whose memory changes in the IRQ
handler. Both modes finish after 56,884 guest cycles at &1072 with
identical registers and memory digest 09DE14DC. The JIT executes
55,308 guest cycles in generated code. Four additional deadline stops
(5,000, 52,000, 55,000 and 56,500 cycles) match exactly. The CLOCKSP replay continues to
match the interpreter exactly (digest C361290F).

CLOCKSP (MHz) same-session individual browser runs:

| Test | Milestone 5 rerun | Milestone 6 |
|---|---:|---:|
| Real REPEAT loop | 987.95 | 976.19 |
| Integer REPEAT loop | 975.51 | 967.61 |
| Real FOR loop | 1,094.01 | 1,091.68 |
| Integer FOR loop | 1,435.48 | 1,459.01 |
| Trig/Log test | 1,127.86 | 1,122.34 |
| String manipulation | 1,198.51 | 1,214.52 |
| Procedure call | 1,070.47 | 1,077.64 |
| GOSUB call | 1,559.79 | 1,541.09 |
| Combined (separate pass) | 1,225.78 | **1,228.72** |

Combined +0.24% (effectively unchanged). The previous historical
1,265.57 MHz score was higher than both same-session runs. Do not
interpret the historical difference as a measured regression.

Five alternating end-to-end Node test runs of the hot NOP/counter
ROM (621,024,541 cycles, identical terminal state) gave median
5,543.19 MHz previously versus 6,117.69 MHz now (+10.4%).
Five alternating cold CLOCKSP replay runs gave median 147.74 versus
147.40 MHz (-0.23%, effectively unchanged).

Isolated generated-Wasm pattern timings, five-run medians, identical
result and cycle count (excludes the emulator, dispatch, timers and
compilation; **not** a prediction of real-world emulator speed):

| Pattern | Previous | New | Speedup |
|---|---:|---:|---:|
| 7x ROL A (1M calls) | 28.11 ms | 27.21 ms | 1.03x |
| 256x counter delay (100k calls) | 20.76 ms | 2.84 ms | 7.30x |
| RAM poll (100k calls) | 42.24 ms | 2.80 ms | 15.09x |

The merged ROL module shrank from 440 to 193 bytes (56.1%). Run:

```sh
node benchmark_wasm_jit_patterns.js .cache/milestone5/wasm_jit.js wasm_jit.js
./benchmark_wasm_jit_replay.sh .cache/milestone5/dist-test dist-test
```

No new opcode coverage or keyboard/UI changes. Keep the interpreter
default and use the same experimental WASM JIT URL. The previous
sources and builds are preserved in `.cache/milestone5`.

## Experimental WASM JIT: milestone 7 (non-local hot regions)

Browser build `b06ae6ba9c3d2d23` extends the experimental WASM JIT
across direct JSR, absolute JMP, predicted taken conditional branches
and matching RTS continuations. The ordinary interpreter is unchanged.
The ordinary `-mode&wasmjit` URL keeps the established single-block
JIT. Add `-opt&wasm:regions` to experiment with the region compiler.

- Two tiers: compile ordinary blocks as before, then consider a larger
  region after 256 cached dispatches to a ROM entry. Follow hot direct
  destinations (at least 48 dispatch observations), and predict a taken
  conditional branch only when its target is hot and the fallthrough is
  not. Bound the region to 32 instructions, 64 bytes, four source spans
  and two nested calls. Do not follow arbitrary indirect jumps or RAM.
- One generated Wasm function keeps guest register locals and lazy
  flags across the constituent blocks. Each source span retains real
  addresses and its own conservative native value facts. JSR always
  writes the real stack; RTS reads it and exits at the actual address
  if the predicted return is wrong.
- Every source byte is checked before any guest work. A ROM bank switch
  invalidates the affected region, even if the original caller bytes are
  unchanged. Smaller baseline blocks remain cached for tight deadlines
  or stale regions. Existing instruction-level callbacks and guards,
  page penalties and interrupt-deadline rules are retained. Contextual
  Master memory mappings remain in the interpreter.
- Headless logs now include `WASM regions: compiled=... guest_cycles=...`
  (the region cycles are a subset of total JIT guest cycles).

Tests: 377,779 code-generator cases in each of the two generic and
chained-flag runs; 377,785 in the native-facts run (1,133,343 total).
New region cases include edited return addresses, nested calls, exact
budgets, decimal and MMIO exits, taken/non-taken and page-crossing branches
and mutations to either source span. The cross-ROM fixture
`wasmjit_region_os.rom` repeatedly warms a MOS caller while switching
its callee between two sideways ROM banks. Interpreter and JIT finish
after 110,667 cycles at &C054, with digest C0005B0C. Six regions were
compiled and 54,079 cycles executed in them.

The 100-million-cycle CLOCKSP replay still matches digest C361290F.
Generated-code coverage rises from 86,417,635 to 87,311,427 cycles
(86.4% to 87.3%); 50,498,093 of those cycles execute in 417 hot regions.
Compiled modules rise from 1,907 to 2,353 including region upgrades.
This is a correctness/coverage milestone, not yet an overall speed win.
Five alternating 100-million-cycle cold replays gave median 154.31 MHz
(previous) and 126.71 MHz (regions), -17.89%; this is why the region
compiler is separately opt-in. Three alternating cold replay runs with
regions disabled gave medians 155.44 MHz (old build) and 162.14 MHz
(new build); both generated exactly 86,417,635 cycles in 1,907 blocks.
This small sample does not establish a speed increase, but verifies
that the region compilation overhead is avoided when disabled.

CLOCKSP individual browser runs (MHz):

| Test | Milestone 6 rerun | Milestone 7 |
|---|---:|---:|
| Real REPEAT loop | 976.19 | 929.70 |
| Integer REPEAT loop | 971.54 | 1,066.96 |
| Real FOR loop | 1,110.62 | 1,160.99 |
| Integer FOR loop | 1,483.33 | 1,459.01 |
| Trig/Log test | 1,158.24 | 939.89 |
| String manipulation | 1,226.81 | 1,051.30 |
| Procedure call | 1,095.23 | 1,135.40 |
| GOSUB call | 1,573.42 | 1,533.21 |
| Combined (separate pass) | 1,258.33 | 1,225.25 |

Combined -2.63%; procedure calls +3.67%. These are single runs of
the region-enabled implementation before making it a separate option, and
some candidate subtests overlapped test compilation, so they are not
controlled speed estimates. The previous historical combined score was
1,228.72 MHz. Next reduce region-entry validation/dispatch and compile
cost, improve path selection and propagate safe facts across segments.

Additional real workloads: `pi.ssd` replay selects `CH."PI2100"`, mode 7
and 1,000 digits; `Mandlebrot_Tricon_BurningShip.ssd` replay selects
`CH."MANDLE"`. Both are bounded 100-million-cycle comparisons, not
whole-program elapsed-time benchmarks. The pi run reaches machine-code
PC &239A, with identical digest 1EC5172E; the fractal run matches digest
D471B6D5. The rocket disk contains several separate programs and has
no autoboot command; a timed run can be selected later. Original disk
images are untouched. The test-build replay generator accepts command
lines and a single GET response prefixed with @.

Run all 24 expanded differential comparisons with `./test_wasm_jit.sh`.
Use `WASM_BENCH_REGIONS=1 ./benchmark_wasm_jit_replay.sh .cache/milestone6/dist-test dist-test`
to compare cold replays. The previous sources
and browser/test builds are preserved under `.cache/milestone6`.

## Experimental WASM JIT: milestone 8 (region compiler optimisation)

Browser build `5edbe0955dab9706`. Still opt-in using
`-mode&wasmjit&-opt&wasm:regions`; ordinary WASM JIT behaviour remains
single-block. The old build and sources are archived in `.cache/milestone7`.

- Successful region dispatch validates its own source bytes, not the
  additional overlapping baseline snapshot. The ordinary block retains
  independent validation when it is actually used, including on stale
  region or insufficient timer budget. The region has a cheap upfront
  budget rejection before touching snapshots and loads the read base once.
  Wider exact i64 comparisons check eight contiguous bytes at a time, and
  short tails use exact 32/16/8-bit loads. No bytes can be omitted.
- Native constant/flag analysis now consumes the flattened guarded path
  in one call, instead of resetting at each source span and calling C
  repeatedly from JS. Facts flow across JSR, JMP, guarded RTS and taken
  branches (including their correct carry state). Unexpected branches,
  returns and callback/decimal guards exit at their real PC and cycles.
- JSR still writes both real 6502 stack bytes, using one final S update.
  For an inlined RTS whose corresponding frame is proven intact, elide
  the redundant stack-byte loads and update S directly. Conservatively
  discard the proof after stack manipulation or a potentially overlapping
  write, then read and check the real RTS destination as before.
  The proof is restricted to the region's actual guarded path; it does not
  survive an interrupt, an external call or a side exit.
- Hotness threshold is 8,192 cached dispatches by default (formerly 256).
  To experiment, add `-opt&wasm:region-hot=2048` (range 256–65,535).
  The threshold sweep compared 256, 2,048, 8,192 and 32,768; 8,192
  balanced short-run compile cost and longer-run coverage. Region
  execution remains ROM-only and bounded (32 instructions, 64 bytes,
  four spans and two nested calls).
- Headless `WASM region profile` reports upgrade attempts, stale
  invalidations and cumulative baseline/region compilation time
  (baseline time measures the JS emitter/instantiation, excluding its
  C fact analysis; region time includes path planning and fact analysis).

All 24 emulator differential comparisons pass, plus the baseline policy
check. 378,061 code-generation cases in each generic/chained mode and
378,067 with native facts (1,134,189 total): added all 256 stack pointer
positions, cross-segment carry/decimal/register facts, high-offset branch
mask, all bytes in long i64 source spans, and stack-pointer edits.
The cross-ROM fixture (using 256-visit threshold) reports six regions
and two stale invalidations; both modes still finish after 110,667 cycles
with digest C0005B0C. Compare also CLOCKSP (C361290F), pi (1EC5172E)
and Mandlebrot (D471B6D5), all at 100 million cycles.

The CLOCKSP replay now compiles 65 regions versus 417 before; 24,873,640
guest cycles run in regions and 86,401,530 in generated code overall.
A representative run reports 111 attempts and 18.45 ms region compilation
time. Regions still have a conservative timer budget and byte validation.

Same-session individual browser CLOCKSP runs, in MHz
(new build first, then previous region-enabled build, no concurrent builds):

| Test | Milestone 7 | Milestone 8 | Change |
|---|---:|---:|---:|
| Real REPEAT | 917.22 | 1,053.98 | +14.9% |
| Integer REPEAT | 1,052.86 | 1,096.33 | +4.1% |
| Real FOR | 1,142.85 | 1,312.82 | +14.9% |
| Integer FOR | 1,435.48 | 1,648.14 | +14.8% |
| Trig/Log | 958.21 | 1,060.09 | +10.6% |
| String manipulation | 1,090.70 | 1,134.94 | +4.1% |
| Procedure call | 1,189.06 | 1,407.34 | +18.4% |
| GOSUB call | 1,535.83 | 1,707.77 | +11.2% |
| Combined (separate pass) | 1,225.97 | 1,358.01 | **+10.8%** |

These single browser runs are not a statistical estimate or a guarantee
of performance on another machine. The headless comparisons below
alternate separate process launches.

Three alternating headless runs, median MHz (includes compilation):

| Workload | Comparison | Before | After | Change |
|---|---|---:|---:|---:|
| CLOCKSP 100M cycles | old regions vs new regions | 147.55 | 166.17 | +12.6% |
| CLOCKSP 1B cycles | old regions vs new regions | 360.78 | 372.90 | +3.4% |
| Mandlebrot 1B cycles | new single-block vs new regions | 435.41 | 399.77 | -8.2% |

Both CLOCKSP runs match the previous terminal states; the 1B Mandlebrot
runs share digest 7A64858F at PC &BD73, cycle 1,000,000,005. The fractal
regression shows that longer paths are not always profitable: total
generated cycles fall slightly, from 917,061,094 to 910,250,608, and
extra validation/compilation still costs time. Keep regions opt-in
rather than automatically enabling them for all workloads. Next target
profile-guided path selection and retiring unprofitable regions based
on actual side exits and timer fallback, not hotness alone.

Reproducible alternating benchmarks:
```sh
WASM_BENCH_BASE_REGIONS=1 WASM_BENCH_REGIONS=1 ./benchmark_wasm_jit_replay.sh .cache/milestone7/dist-test dist-test
WASM_BENCH_CYCLES=1000000000 WASM_BENCH_WORKLOAD=mandle WASM_BENCH_REGIONS=1 ./benchmark_wasm_jit_replay.sh dist-test dist-test
```
The replay script can select `clocksp`, `pi` or `mandle` and a guest
cycle count. These are fixed-cycle runs, not complete-program elapsed
times; a longer replay may include time at the BASIC prompt.

## Experimental WASM JIT: milestone 9 (adaptive hot regions)

Browser build `1656af4a2f2c8feb`. The existing
`-mode&wasmjit&-opt&wasm:regions` URL enables the adaptive policy.
The ordinary single-block WASM JIT is unchanged in policy. For A/B
testing, append `-opt&wasm:region-static` to disable feedback and use
the original hotness-based planner (still with cheap timer precheck).

- During the last 128 baseline visits before promotion, observe actual
  successful exit PCs and guest cycles. Require at least 32 successful
  observations and a Boyer-Moore candidate vote margin of 25% before
  compiling. The first nonlocal edge must lead to the observed exit,
  rather than inferring its direction solely from global destination
  hotness. Later edges still use the conservative hotness heuristic.
- Trial the region over 128 visits, skipping calls whose remaining
  timer budget is too small using its compiled maximum cycle bound.
  Retain only if at least one quarter of visits are eligible and the
  eligible attempts average at least 125% of the baseline's observed
  successful guest cycles. Early exits and guard failures lower the
  measured average. `-opt&wasm:region-gain=150` can experiment with a
  stricter cutoff (range 100–400). This is a guest-progress heuristic,
  not a per-region host-time measurement.
- Recheck with a 128-visit window every 8,192 region dispatches. Use
  the existing cache-entry countdown to avoid accessing the sample
  data on ordinary visits. Retire unprofitable regions, keep their
  validated baseline blocks, and allow one delayed retry at four times
  the promotion threshold (capped at 65,535). A changed code snapshot
  resets the policy. The original guards and exact cycle accounting
  still apply to every executed instruction.
- Headless `WASM adaptive` logs counts of successful review windows,
  retired regions, retries scheduled, unstable baseline samples,
  and budget skips in sampled windows (not total skips).
  Static mode and single-block mode have no allocated adaptive profile.

25 differential comparisons and 1,134,198 generated-code checks pass
(378,064 each generic/chained, 378,070 native facts). The new
`wasmjit_adaptive_os.rom` fixture runs a ROM branch in three phases:
taken, not taken, taken again, without changing any instructions.
The MMIO boundary keeps the test caller observable rather than inlining
it into an enclosing loop. Interpreter and adaptive JIT finish after
2,786,115 cycles at &C05A with digest 24E34B18. Three regions compile,
five review windows pass, two regions retire and six retries are
scheduled across the program. The cross-ROM invalidation fixture still
reports two stale regions and matches the interpreter.

In the 100M CLOCKSP replay, region compilations decrease from 65 to 49;
seven regions retire, and 18,400,868 guest cycles execute inside regions.
Mandelbrot compiles 45 rather than 59 regions and retires eight.
All prior terminal states remain identical. The previous milestone's
Mandelbrot slowdown was not reproduced consistently in new runs;
the policy remains experimental and is not enabled in the ordinary
single-block JIT.

One browser CLOCKSP run with the adaptive policy:

| Test | MHz |
|---|---:|
| Real REPEAT | 1,145.25 |
| Integer REPEAT | 1,165.85 |
| Real FOR | 1,410.46 |
| Integer FOR | 1,633.02 |
| Trig/Log | 1,224.19 |
| String manipulation | 1,332.41 |
| Procedure call | 1,548.07 |
| GOSUB call | 1,821.86 |
| Combined | 1,426.10 |

This is higher than milestone 8's historical 1,358.01 MHz, but not
a same-session browser comparison; it does not establish a speedup.

Final alternating headless runs (three per mode, median MHz, all on
the same build except the archived milestone 8 column):

| Workload (1B guest cycles) | Single block | Milestone 8 | Adaptive |
|---|---:|---:|---:|
| CLOCKSP | 323.38 | 405.57 | 394.99 |
| Mandlebrot | 505.57 | 524.56 | 499.64 |

Adaptive is 2.6% below milestone 8 on CLOCKSP and 4.8% below it on
Mandlebrot, though individual run variability is considerable. It is
22.1% above the single-block JIT on CLOCKSP and 1.2% below it on
Mandlebrot. In the 1B Mandlebrot replay, regions compiled fall from
170 to 118, with 42 retired and 388,624,950 cycles executed in regions.
Both modes match the previous final states (CLOCKSP E90FACCD;
Mandlebrot 7A64858F). The mechanism is verified, but these results
do not establish a further overall speed win. More guest cycles per
dispatch is only a proxy for host execution cost.

For a repeatable static/adaptive A/B run in the same test build:
```sh
WASM_BENCH_BASE_STATIC=1 WASM_BENCH_REGIONS=1 WASM_BENCH_WORKLOAD=mandle WASM_BENCH_CYCLES=1000000000 ./benchmark_wasm_jit_replay.sh dist-test dist-test
```
The script also supports `WASM_BENCH_REGION_GAIN` for the candidate and
`WASM_BENCH_STATIC=1` for a static candidate.

Previous sources and both browser/test builds are in `.cache/milestone8`.

## Milestone 10: register and flag liveness (experimental)

The Wasm emitter now tracks guest A/X/Y/S, lazy N/Z (as a pair), and
independent C/V/D uses and definitions. A backward pass over the actual
emitted chunks computes which results must survive. Forward linked branch
targets contribute their entry liveness at joins. Predicted-region exits,
unlinked branches, guarded returns, instruction-entry guards and final
dispatcher/timer boundaries conservatively require all guest state.
Merged instructions are analysed as one unit; collapsed delay loops
retain their original special-purpose lowering.

Only pure, stack-balanced emitted fragments are eligible for deletion or
replacement: register and N/Z writes, individual status fields, unused
arithmetic/compare calculations, and no-longer-needed operand loads.
Pure instructions with no live outputs also drop their input dependencies.
Memory and stack writes, address checks, page penalties, PC, timer
accounting, source validation, and the real JSR/RTS stack contract are
preserved. Changes crossing a proven call/return are possible; there is
no claim of liveness across separate dispatcher calls or interrupt
boundaries. N and Z remain one lazy value; stack pointer and other
status/control state are conservatively retained.

Enable the experimental pass by appending `-opt&wasm:liveness` to the
usual URL (with or without `-opt&wasm:regions`). The previous URL keeps
liveness disabled; `-opt&wasm:no-liveness` explicitly overrides it.
Headless output includes `WASM liveness: eliminated_effects=... eliminated_bytes=...`
(cumulative emitted fragments/bytes removed across compiled blocks,
not executed instructions).

Validation: 1,136,214 generated-code cases across generic, lazy-flags
and native-facts modes; all 25 integrated interpreter/JIT differential
checks match with adaptive regions and liveness enabled. Added direct
on/off tests for partial C/V elimination, cascading dead values, linked
branch joins, I/O and decimal guards, PHP, and proven call/return stack
semantics. A synthetic overwrite-heavy block shrinks from 255 to 211
bytes (17.3%) but has essentially unchanged isolated throughput.

Five alternating same-build headless runs per mode, 1B guest cycles,
adaptive regions enabled in both modes (median MHz):

| Workload | Liveness off | Liveness on | Removed effects | Removed Wasm bytes |
|---|---:|---:|---:|---:|
| CLOCKSP | 390.28 | 391.07 | 9,538 | 32,907 |
| Mandlebrot | 549.66 | 540.11 | 8,238 | 30,427 |

Both modes retain matching terminal state and memory digests. CLOCKSP
is essentially unchanged and Mandlebrot is 1.7% slower. Modern Wasm
engines may already eliminate these dead local writes; the extra compile
analysis can offset improvements (median baseline compile time rose from
276.6 to 302.2 ms for CLOCKSP and 233.4 to 248.0 ms for Mandlebrot).
Therefore this is opt-in, not a
claimed speedup or a replacement for the established defaults. A fresh
browser CLOCKSP measurement remains to be made.

Reproduce the comparison:
```sh
WASM_BENCH_BASE_REGIONS=1 WASM_BENCH_REGIONS=1 WASM_BENCH_LIVENESS=1 WASM_BENCH_CYCLES=1000000000 ./benchmark_wasm_jit_replay.sh dist-test dist-test
```
Use `WASM_BENCH_WORKLOAD=mandle` for the graphics workload. Milestone
9 sources and builds remain in `.cache/milestone9`.

## Milestone 11: dispatch/state-transfer profiling

Two complementary measurement approaches:

* **Uninstrumented CPU sampling**: Node V8 CPU profiler at 100us requested
  sample interval on the ordinary `dist-test` build. Samples are attributed
  to `wasm_jit_try` (dispatcher and its non-compilation descendants),
  dynamic generated Wasm modules, the interpreter loop, cold
  compilation/invalidation, or other host/emulator work. This is an
  approximate CPU/wall-time distribution, not an instruction-level
  hardware profiler or a benchmark of browser-specific performance.
* **Exact dynamic counters**: a separate `dist-profile` build with
  `WASM_DISPATCH_PROFILE=1`. The profiler counts baseline/region calls,
  successful calls, zero-cycle budget/guard exits, region staleness,
  entry-snapshot comparisons, batch lengths, consecutive successful
  calls, repeated observed exits, gate/stop reasons, hot entries and
  hot rejected PCs. The compiler supplies scratch ABI access masks;
  the profiler counts executed emitted CPU-state load/store operations
  and mapping loads (including zero-cycle baseline calls). These are
  Wasm-level accesses, **not** measured physical cache/memory transfers.
  Region entry budget and staleness checks precede CPU-state loads.
  The counter build's elapsed times must not be used to assess speed.
  All hot-path counters compile out of normal builds.

The C dispatcher already keeps a shared scratch state across calls and
only packs/unpacks CPU flags at interpreter boundaries. Each generated
Wasm function separately loads and stores the registers it uses/changes.
CPU samples cannot separate those individual prologue/epilogue operations
from the generated instruction body, so we cannot yet attribute a measured
percentage of time to state transfers alone.

### Workload phase correction

The 100M-cycle CLOCKSP replay performs all eight timing tests and starts
printing the combined average. At 2B cycles a screen snapshot confirms
it has completed and returned to the BASIC prompt; Pi has also finished
and returned to the prompt. Long single-launch replay results therefore
include predominantly MOS keyboard polling for CLOCKSP and a substantial
idle period for Pi. They should not be mistaken for active computation
throughput. This qualifies earlier milestones' long replay comparisons
(they remain valid for those exact replay workloads).

A new `clocksp_repeat.cap` replay launches CLOCKSP repeatedly with a
103M-tick gap after typing each command. At 1B cycles the mode-7 snapshot
shows completed successive tests and another in progress. The accurate
headless screen shows ~1.98MHz guest TIME-based scores; these are not
the host-throughput MHz figures. Mandelbrot at 2B remains in BASIC
graphics processing, not at the prompt.

### Active-workload results

Single alternating sample per mode, with exact counter runs performed
separately. CPU sample bucket percentages include startup/compilation:

| Replay/mode | Dispatcher | Generated Wasm | Interpreter loop | Compile/invalidate | Other |
|---|---:|---:|---:|---:|---:|
| Repeated CLOCKSP 1B, single | 13.8% | 21.0% | 41.5% | 15.1% | 8.6% |
| Repeated CLOCKSP 1B, regions | 13.2% | 22.3% | 37.9% | 17.5% | 9.1% |
| Mandelbrot 2B, single | 14.7% | 27.6% | 45.3% | 6.4% | 6.0% |
| Mandelbrot 2B, regions | 13.6% | 30.5% | 41.5% | 8.0% | 6.4% |

Dynamic counts (millions, except cycles/successful call):

| Replay/mode | Generated calls incl. zero/stale | Scratch CPU loads + stores | Consecutive successful calls | Baseline snapshot i64 comparisons | Guest cycles/successful call |
|---|---:|---:|---:|---:|---:|---:|
| CLOCKSP repeat single | 37.53 | 391.30 | 22.55 | 144.66 | 27.13 |
| CLOCKSP repeat regions | 27.21 | 295.29 | 13.22 | 86.14 | 39.63 |
| Mandelbrot single | 71.17 | 698.08 | 52.88 | 232.54 | 28.00 |
| Mandelbrot regions | 48.70 | 517.88 | 28.97 | 136.92 | 41.73 |

Regions reduce calls and scratch traffic appreciably, but even with
regions there are 13.2M/29.0M consecutive successful calls in the two
workloads; almost all are ROM-to-ROM. On repeated CLOCKSP, 85.8% of
observed exits match the previous successful exit from the same PC;
Mandelbrot is 71.3%. That is a useful predictor, not proof of a fixed
destination or immutable ROM bank. Repeated CLOCKSP observes 13 stale
region calls, so source and mapping guards remain essential.

The interpreter is an even larger sampled component than the dispatcher.
In regional repeated CLOCKSP and Mandelbrot, respectively, about 49%
and 44% of interpreter-loop entries start at a previously rejected PC.
This is a count of loop entries, not a fraction of time or guest cycles.
Another 5.13M/4.97M baseline calls return zero solely due to the
conservative block cycle budget. Hot interpreted opcodes include JSR
and RTS, consistent with some short blocks being rejected by the
minimum-three-instruction rule; MOS input hot addresses also include
indirect JMP, PHP/SEI, and isolated RTS. Do not bypass interrupt checks
to compile them.

**Recommendation:** focus on guarded direct chaining for hot contiguous
dispatches (especially ROM regions), sharing live state and avoiding
redundant snapshots where proven safe. In parallel, measure whether
more precise short-budget fallback or carefully selected shorter
compilable blocks reduce the interpreter burden. Do not build a second
physical register allocator. If half of the 13–14% dispatcher cost were
removed, a simple Amdahl estimate suggests ~7% overall throughput gain;
this is an illustrative ceiling for that assumption, not a prediction
or measured improvement. CPU-state sync inside generated code may
offer additional headroom, but is not separately timed here.

### Reproduce

```sh
WASM_TEST_ROMS=1 ./build_emscripten.sh
WASM_TEST_ROMS=1 WASM_DISPATCH_PROFILE=1 ./build_emscripten.sh
WASM_PROFILE_WORKLOADS=clocksp-repeat WASM_PROFILE_CYCLES=1000000000 ./profile_wasm_jit.sh
WASM_PROFILE_WORKLOADS=mandle WASM_PROFILE_CYCLES=2000000000 WASM_PROFILE_OUT="$PWD/.cache/dispatch-profile/mandle-2b" ./profile_wasm_jit.sh
```

Use distinct output directories when changing cycle budgets. The report
script verifies sampled and instrumented runs have identical terminal
state, memory digest, compiled counts and guest JIT cycles. It verifies
counter identities and matches terminal state across single/region
modes. Profile files and raw logs are in `.cache/dispatch-profile`
(including `short-100m` and `repeat-1b`). The profile build also has a
headless `-opt wasm:profile-screen` text snapshot. Replay speed
benchmarks can now use `WASM_BENCH_WORKLOAD=clocksp-repeat`, without
instrumentation. Metadata code-generator tests and all 25 differential
checks passed in both normal and profile builds. Normal browser
parameters and behaviour are unchanged; no speed optimisation enabled.

## Milestone 12: guarded direct block chaining (experimental)

Enable with `-opt&wasm:chain` in the browser, or `-opt wasm:chain`
headless. It works with ordinary single-block JIT, and with adaptive
regions (`-opt wasm:regions`). The established default is unchanged.
`wasm:chain-hot=N` controls the sampled consecutive-edge threshold
(default 64, clamped to 16–65535). Uneven deterministic sampling
(4–19 non-pair dispatches between samples) avoids a lookup on every
successful dispatch and avoids a fixed sampling phase.

Rather than importing potentially recycled function-table slots into
generated modules, the compiler retains the actual emitted fragments
only while chaining is enabled. On a sufficiently repeated observed
ROM-to-ROM edge, it fuses two independently compiled fragments into one
Wasm function. A fragment may be a baseline or an accepted/static region.
It retains its original labels, native value facts, PC, instruction
guards and strict cycle check. Both fragments' complete source snapshots
(including discontiguous region spans) are checked before any guest
effect. ROM writes/MMIO remain interpreter fallbacks, so neither source
span can change during the pair. The second fragment executes only after
positive progress, the exact expected successor PC and a sufficiently
large remaining timer budget. Any mismatch, zero-progress or unchained
exit returns to the ordinary dispatcher. The two fragments share Wasm
locals and a single scratch-register load/writeback boundary.

Adaptive region trial/review windows remain in the normal dispatcher.
A pair may run outside these windows and records each fragment's exact
guest cycles, preserving the region's countdown to review. Entry
generation numbers prevent pairing versions retired/recompiled by the
normal cache, and generated source validation catches bank changes even
when a destination entry's generation has not yet changed. Stale pairs
are removed; poor pairs are retired after 128 eligible calls with less
than 75% successful double execution, and reviewed every 8192 eligible
calls. At most two attempts per unchanged source generation; total
pair compilations capped at 256 and subject to the existing function
table caps.

`WASM pairs:` logs physical pair calls, successful double executions,
guest cycles, staleness, retirement, compile time and region involvement.
The instrumented profile build additionally includes pair calls and CPU
scratch operations in the transfer counts; two diagnostic scratch writes
per pair report completed blocks and first-fragment cycles, but are
not guest-register stores.

### Results

Alternating same-build uninstrumented Node/V8 headless runs, median
throughput MHz; CLOCKSP uses the repeated-computation capture, not the
idle-dominated single-launch replay. 5 runs per regions configuration,
3 runs per single-block configuration.

| Replay | Base policy | Chaining off | Chaining on | Change |
|---|---|---:|---:|---:|
| Repeated CLOCKSP 1B | single block | 432.55 | 444.82 | +2.8% |
| Repeated CLOCKSP 1B | regions | 469.36 | 456.85 | -2.7% |
| Mandelbrot 2B | single block | 568.03 | 616.10 | +8.5% |
| Mandelbrot 2B | regions | 635.64 | 643.27 | +1.2% |

Exact dynamic counts from the separate profile build (millions), with
the same terminal states and counter identities:

| Replay/policy | Function calls off → on | Guest CPU loads + stores off → on | Directly fused transitions |
|---|---:|---:|---:|
| CLOCKSP single | 37.53 → 28.57 | 391.30 → 315.15 | 8.96 |
| CLOCKSP regions | 27.21 → 24.64 | 295.29 → 269.78 | 2.57 |
| Mandelbrot single | 71.17 → 50.53 | 698.08 → 536.50 | 20.64 |
| Mandelbrot regions | 48.70 → 38.87 | 517.88 → 428.53 | 9.83 |

These are emitted Wasm accesses, not hardware memory traffic. Raw
instrumented logs are in `.cache/chaining-profile`. Instrumented
build validation also passed all 27 differential checks.

The established region compiler remains preferable on CLOCKSP. With
regions, the incremental benefit from fusing a further pair is small
and can be outweighed by additional discovery, snapshot checks and
dispatch bookkeeping. Accordingly chaining remains opt-in, not a
universal speedup. No fresh browser CLOCKSP measurement yet. Three
alternating checks against the archived milestone 11 regions build
with chaining disabled showed no measured regression (CLOCKSP 465.91
to 470.10 MHz; Mandelbrot 610.92 to 637.90 MHz; individual host runs vary).

All performance runs preserve exact terminal states (repeated CLOCKSP
7F1DDC35, Mandelbrot 2374BC6B). With regions enabled the guest region
work and adaptive review counts are also preserved for these replays.
Code-generator cases cover fused pairs with both liveness modes,
linked and external branches, decimal and indexed I/O guards, stack
wrap/call-return, budget boundaries, second-block loops, and stale
source/destination bytes, including noncontiguous regions. All 25
prior interpreter/JIT differential checks plus the two direct-pair
integration cases pass with chaining enabled: cross-ROM target bank
switching detects stale pairs, and changing path phases retire pairs.
The ordinary browser distribution is rebuilt with chaining disabled by
default. The predecessor is saved in `.cache/milestone11`.

### Reproduce

```sh
WASM_BENCH_RUNS=5 WASM_BENCH_CYCLES=1000000000 WASM_BENCH_WORKLOAD=clocksp-repeat WASM_BENCH_BASE_REGIONS=1 WASM_BENCH_REGIONS=1 WASM_BENCH_CHAIN=1 ./benchmark_wasm_jit_replay.sh dist-test dist-test
```

Omit both region environment variables to compare the single-block JIT.
Use `WASM_BENCH_WORKLOAD=mandle WASM_BENCH_CYCLES=2000000000` for
Mandelbrot. Instrumented count runs can use
`WASM_PROFILE_MODES="single chain regions regions-chain"`.
The profile report validates physical calls, logical blocks, direct
transitions and transfer identities separately.

Next explore cyclic multi-block chains that reuse validation across
repeated backedges, or shorter hot blocks to reduce the remaining
interpreter fallback. Preserve strict timer/IRQ and bank guards; do
not replace the Wasm engine's physical register allocation.

## Milestone 13: bounded cyclic chaining (experimental)

Enable with `-opt&wasm:chain-loop` in the browser or
`-opt wasm:chain-loop` headless. It also enables the existing pair
compiler, and can be combined with `-opt wasm:regions`. It remains
**off by default**. `wasm:cycle-hot=N` tunes the sampled stable-edge
threshold (default 6, minimum 2), independently of pair discovery.

The sampled successor graph identifies closed paths of 2–4 settled ROM
fragments, including noncontiguous regions. A new Wasm function fuses
their emitted bodies directly, verifies the union of source bytes
once per invocation, and holds CPU state in Wasm locals across repeated
backedges. Conflicting snapshots are rejected. No guest RAM code is
eligible; I/O, decimal, stack, side-exit and per-fragment countdown
guards remain intact. Epoch guards prevent use of retired versions,
and the existing pair/single-block dispatcher handles stale code,
insufficient timer budget and other exits.

Laps are capped at 32 and also at the earliest region review window.
Per-fragment completed calls and exact guest-cycle counts preserve
adaptive-region accounting, including when a call exits partway
through a lap. Cyclic graph discovery uses a separate, sparse,
uneven (16–47 dispatch) sampling stream, learning both edges of a
successful fused pair. The compiler limits new cycles to 128
successful compilations / 256 attempts; short trials and periodic
reviews retire cycles that seldom repeat or complete a longer path.

### Performance

Three alternating same-build runs per configuration, uninstrumented
Node/V8, median throughput in MHz. Comparison is against *pair chaining
enabled*, not against the default without chaining.

| Replay | Policy | Pairs | Pairs + cycles | Change |
|---|---|---:|---:|---:|
| Repeated CLOCKSP 1B | single block | 437.60 | 430.82 | -1.5% |
| Repeated CLOCKSP 1B | regions | 452.80 | 436.68 | -3.6% |
| Mandelbrot 2B | single block | 603.42 | 571.56 | -5.3% |
| Mandelbrot 2B | regions | 630.69 | 583.02 | -7.6% |

The separate instrumented build verifies exact dynamic counts (millions,
rounded; loads/stores are guest CPU scratch accesses, not hardware
memory traffic). The reduction is real but insufficient to offset
additional discovery, cycle-entry checks and per-fragment lap accounting.

| Replay / policy | Physical Wasm calls pairs → cycles | CPU loads + stores pairs → cycles | Logical fragments inside cycles |
|---|---:|---:|---:|
| CLOCKSP single | 28.6 → 24.9 | 315.15 → 277.19 | 6.32 |
| CLOCKSP regions | 24.6 → 23.1 | 269.78 → 254.4 | 2.44 |
| Mandelbrot single | 50.5 → 44.9 | 536.50 → 482.74 | 12.41 |
| Mandelbrot regions | 38.9 → 38.3 | 428.53 → 422.0 | 1.86 |

CLOCKSP with regions executed 2.44M logical fragments in 292,225 cyclic
function calls; Mandelbrot single-block executed 12.41M in 2.54M.
A synthetic three-fragment loop reached 96 original fragments per
function call, the 32-lap cap. Measured state digests, guest-cycle
counts and region adaptive reviews remain identical across each
pair/cycle real-workload comparison. The CPU-state and physical vs
logical dispatch counter identities pass. Raw profile logs are in
`.cache/cyclic-profile`. The separate instrumented build was tested before
the final dispatcher specialization; the final uninstrumented results
retain the same cyclic counts and state digests. No fresh browser timing
was taken.

The generator checks 2-, 3- and 4-fragment cycles, side exits,
decimal/I/O guard exits, stack writes, inner block loops, partial
budget and lap limits, stale bytes in late fragments, noncontiguous
regions and conflicting snapshots, across all three code-generation
test modes. The 32 integration differential cases include the 27
existing cases plus a cyclic ROM with actual VIA IRQs, bank switches
and four finite deadlines. The predecessor is archived in
`.cache/milestone12`.

Reproduce the comparison:

```sh
WASM_BENCH_RUNS=3 WASM_BENCH_CYCLES=1000000000 WASM_BENCH_WORKLOAD=clocksp-repeat WASM_BENCH_BASE_REGIONS=1 WASM_BENCH_REGIONS=1 WASM_BENCH_BASE_CHAIN=1 WASM_BENCH_CHAIN=1 WASM_BENCH_CYCLE=1 ./benchmark_wasm_jit_replay.sh dist-test dist-test
```

Omit the two region variables for single-block mode. Use
`WASM_BENCH_WORKLOAD=mandle WASM_BENCH_CYCLES=2000000000` for Mandelbrot.
With a dispatch-profile build, use
`WASM_PROFILE_MODES="chain cycle regions-chain regions-cycle"`.

The ordinary dispatcher is separately specialized at compile time from
the shared implementation, with the original scratch size and without
any per-block cyclic-path checks when the option is off. In alternating
three-run checks against archived milestone 12 with regions enabled and
chaining disabled, CLOCKSP median was 468.08 → 468.08 MHz; Mandelbrot
611.02 → 625.27 MHz. These runs show no measured disabled-mode regression.

The result does **not** justify making cyclic chaining the default.
The next more promising target is the remaining interpreter fallback
and normal dispatch overhead: break down timer-budget, cold-PC and
unsupported-instruction entry/exit reasons and target the most common
short hot paths. Retain exact timing/IRQ behaviour.

## Milestone 14: rejected-ROM dispatch bridges and early timer checks

Suggested experimental configuration: `-mode wasmjit -opt wasm:regions
-opt wasm:bridge` (use ampersands between arguments in the browser).
The bridge is opt-in; the established interpreter and ordinary JIT
selection remain unchanged. The early timer check is unconditional in
newly generated blocks, independent of bridging.

### Diagnosis and alternatives

The previous profile showed many apparently unsupported ROM PCs were
actually ordinary JSR/RTS/JMP instructions rejected by the minimum
three-instruction baseline block size. A direct experiment allowing short
ROM functions increased Mandelbrot's JIT coverage from 91.2% to 97.9%,
but was slower: many tiny Wasm calls and additional compiled modules.
Inlining single-instruction JSR/RTS/JMP in the dispatcher while retaining
short compilation recovered some Mandelbrot throughput, but was still
poor on CLOCKSP. These variants were removed from the live sources;
the exploratory code and logs are in `.cache/milestone14-short-experiments`.

### Implementation

Instead of allocating thousands of tiny modules, when a compiled
dispatch batch would stop at a previously rejected ROM PC, the bridge
decodes the **current** opcode and executes a small set of safe common
instructions directly on the existing scratch state: JSR, RTS, absolute
and indirect JMP, conditional branches, CLC/SEC, CLV, CLD/SED and PHP.
It then resumes the existing dispatcher at the new PC if eligible, or
returns to the reference interpreter. It is not a second general-purpose
interpreter and does not promote genuinely cold PCs or bridge RAM.
No source snapshot is cached for these individual instructions, so bank
switches are naturally respected. The indirect JMP follows the NMOS
page-wrap or CMOS linear high-byte fetch and timing, excluding addresses
in the hardware I/O range. Stack accesses use the existing write
mapping, preserving wraparound. IRQ-sensitive CLI/SEI/PLP/RTI, peripheral
access and other instructions are left to the interpreter. Every bridge
requires more than eight cycles remaining, and rechecks this limit before
another bridge or compiled dispatch. The ordinary hot loop is separately
specialized when the bridge is disabled. Regions, pairs and cyclic
chaining retain their existing guard and accounting policies.

Separately, the generated baseline/region entry now checks its
conservative maximum-cycle budget before any guest CPU scratch loads or
stores. Self-loop backedges check the next iteration's budget; the strict
`remaining > maxCycles` contract is unchanged. This avoids state transfers
on every insufficient-budget call, with no change to ordinary exits.

### Performance

Three alternating uninstrumented Node/V8 headless runs per comparison,
median MHz. All real-workload comparisons preserve the exact terminal
PC, registers, memory digest and adaptive-region totals.

| Replay (adaptive regions) | Milestone 13 | Both improvements + bridge | Change |
|---|---:|---:|---:|
| Repeated CLOCKSP 1B | 469.41 | 478.82 | +2.0% |
| Mandelbrot 2B | 614.29 | 659.11 | +7.3% |

In the earlier same-build bridge-only comparison before the timer
change, CLOCKSP was 465.56 → 477.08 MHz (+2.5%), and Mandelbrot was
626.91 → 669.61 MHz (+6.8%). Adding the early budget check in a separate
comparison with bridging already enabled yielded 463.99 → 486.71 MHz
(+4.9%) and 642.27 → 663.62 MHz (+3.3%), respectively. Host variation
means the effects are not necessarily additive. With bridging switched
off, CLOCKSP measured 468.99 → 475.38 MHz (+1.4%) and Mandelbrot
619.77 → 634.27 MHz (+2.3%) versus milestone 13.
These are not browser CLOCKSP utility readings.

The bridge contributes guest cycles to the JIT dispatch total even
though its individual instructions run in the C dispatcher. The
instrumented build separates physical generated-function calls from
logical bridge transitions and prints a per-opcode bridge histogram.
The revised stop counts distinguish a truly cold PC from a rejected one.

Exact instrumented counts in the final build (millions, rounded):

| Replay | Interpreter instructions off → on | Dispatch batches off → on | Bridged instructions | Bridged guest cycles |
|---|---:|---:|---:|---:|
| Repeated CLOCKSP 1B | 31.15 → 20.00 | 13.53 → 8.85 | 11.15 | 52.16 |
| Mandelbrot 2B | 38.60 → 16.37 | 19.23 → 8.37 | 22.23 | 106.90 |

The number of physical generated Wasm calls remains 27.21M and 48.70M,
respectively. The difference in executed interpreter instructions exactly
equals the number of bridged instructions. JIT/region work plus bridge
cycles, CPU state and dispatch-count identities agree. The early timer
check avoids scratch transfers on 5.13M CLOCKSP and 4.97M Mandelbrot
budget-failure calls (295.29M → 238.76M total guest CPU scratch accesses
on CLOCKSP, 517.88M → 464.88M on Mandelbrot, compared with the archived
pre-change region profile). The profile data are in `.cache/bridge-profile`;
all 38 differential tests also pass in the instrumented build, including
assertions that JSR, RTS, JMP indirect, SEC and BCS were bridged.


### Validation and reproduction

The code-generator tests retain all three modes. The 38 differential
integration cases include the 32 previous cases plus NMOS and CMOS
bridge ROMs with exact stack-wrap behavior, indirect JMP page-wrap
behavior, a status/branch transition, real VIA interrupt delivery, and
four finite cycle deadlines. The instrumented test also requires actual
bridged JSR, RTS, JMP indirect, SEC and BCS opcodes.

```sh
WASM_TEST_BRIDGE=1 WASM_TEST_CHAIN=1 WASM_TEST_CYCLE=1 ./test_wasm_jit.sh
WASM_BENCH_RUNS=3 WASM_BENCH_CYCLES=2000000000 WASM_BENCH_WORKLOAD=mandle WASM_BENCH_BASE_REGIONS=1 WASM_BENCH_REGIONS=1 WASM_BENCH_BRIDGE=1 ./benchmark_wasm_jit_replay.sh .cache/milestone13/dist-test dist-test
```

Use `WASM_BENCH_WORKLOAD=clocksp-repeat WASM_BENCH_CYCLES=1000000000`
for CLOCKSP, or `WASM_BENCH_BASE_BRIDGE=1` to enable bridges in the
baseline too. For instrumented counts use
`WASM_PROFILE_MODES="regions regions-bridge"`. The predecessor is
archived in `.cache/milestone13`.

## Milestone 15: budget-aware ROM prefixes (experimental)

Enable `-opt wasm:prefix` (browser `-opt&wasm:prefix`). Suggested
configuration is `-mode wasmjit -opt wasm:regions -opt wasm:bridge
-opt wasm:prefix`; the prefix optimization remains opt-in.

The full-budget baseline and region compiler retain the existing
maximum-cycle guard. When an already validated ROM baseline fails its
budget check 32 times, compile a separate version of its exact source
span. The new version emits a strict per-instruction deadline check
using the static work through the next instruction plus its worst-case
dynamic page-crossing penalty. Previously executed dynamic penalties
are already deducted. A deadline exit commits the exact next PC,
registers, flags, stack pointer and completed cycles. The prefix variant
disables instruction merging, loop collapse, forward branch links and
dead-result elimination, because every instruction boundary is an
observable exit. A self-backedge stops after a single lap; the normal
dispatcher can continue as appropriate. No generated instruction may
reach or cross the timer deadline. All existing decimal and memory
guards apply; the reference interpreter still handles IRQ-sensitive
and peripheral operations.

Prefix functions are allocated only for ROM in opt-in mode, with at
most 256 compilation attempts and the original active/function-table
limits. The source snapshot and lifecycle are shared with the guarded
baseline; when a bank switch invalidates that entry, its prefix is
cleared too. Adaptive region trials see the original baseline's zero
budget result, not artificially inflated prefix progress. Prefix exits
are not fed to the pair/cycle predictor as if they were full baseline
exits. A warmed prefix can be selected directly when its cached
baseline budget proves the normal function would return zero. The
disabled dispatcher is separately specialized without prefix checks
within the hot loop.

### Results

Three alternating Node/V8 headless runs against archived milestone 14,
both with adaptive regions and ROM bridging enabled; median MHz:

| Replay | Milestone 14 | Budget-aware prefixes | Change |
|---|---:|---:|---:|
| Repeated CLOCKSP 1B | 488.14 | 543.93 | +11.4% |
| Mandelbrot 2B | 677.83 | 740.94 | +9.3% |

Exact dynamic counts from the instrumented final build (millions):

| Replay | Interpreter instructions off → on | Dispatch batches off → on | Physical zero-budget calls off → on | Successful prefixes |
|---|---:|---:|---:|---:|
| CLOCKSP | 20.00 → 14.36 | 8.85 → 4.41 | 5.13 → 0.195 | 0.789 |
| Mandelbrot | 16.37 → 10.75 | 8.37 → 4.05 | 4.97 → 0.075 | 0.859 |

Prefixes execute 17.83M and 18.64M guest cycles respectively. Nearly
all successful prefix calls replace a guaranteed failing full baseline
call directly; a prefix can also avoid subsequent repeated interpreter
entries and budget failures. Exact final PC, registers, memory digest and
total cycles agree with the preceding build. Adaptive-region totals may
differ because earlier prefix exits change subsequent dispatch visits,
not because the region timer or validity checks are relaxed.

The rejection profiler now records the actual last observed three
bytes at each hot rejected PC (logical PCs can be shared by banks).
CLOCKSP's most frequent rejected entry is `&8CD7: BIT &FE80`, a
memory-mapped peripheral access, followed by `BMI` at &8CDA. These
remain interpreter-owned; removing the device/timing boundary would
not be a valid shortcut. The other frequent residual rejected entries
include short SEC/RTS and JSRs reached from the interpreter; these are
not necessarily opportunities for already-active dispatcher bridging.

### Validation

The 75 new emitted-code cases per test mode exercise budgets 1–25,
static and dynamic page-crossing cycles, exact deadline exits, stores,
stack wrapping, branch backedges and decimal guards. The 43 differential
integration checks include a synthetic recurrent VIA timer workload
with repeated ROM bank switches and four finite deadline cuts. In the
instrumented bank test, 4,153 successful prefix calls were observed and
two cached prefix functions were invalidated. The real-workload profile
identities and terminal states pass. Logs are in
`.cache/prefix-final-profile`; the previous build is archived in
`.cache/milestone14`.

```sh
WASM_TEST_PREFIX=1 WASM_TEST_BRIDGE=1 WASM_TEST_CHAIN=1 WASM_TEST_CYCLE=1 ./test_wasm_jit.sh
WASM_BENCH_RUNS=3 WASM_BENCH_CYCLES=2000000000 WASM_BENCH_WORKLOAD=mandle WASM_BENCH_BASE_REGIONS=1 WASM_BENCH_REGIONS=1 WASM_BENCH_BASE_BRIDGE=1 WASM_BENCH_BRIDGE=1 WASM_BENCH_PREFIX=1 ./benchmark_wasm_jit_replay.sh .cache/milestone14/dist-test dist-test
```

Use `WASM_BENCH_WORKLOAD=clocksp-repeat WASM_BENCH_CYCLES=1000000000`
for CLOCKSP; for instrumented counts use
`WASM_PROFILE_MODES="regions-bridge regions-prefix"`.
With prefixes disabled, alternating three-run checks against milestone 14
(with regions and bridging) gave CLOCKSP 488.73 → 488.81 MHz and
Mandelbrot 678.63 → 680.71 MHz: no measured disabled-mode regression.
The localhost server was verified serving the rebuilt HTML; no new
browser utility timing was taken.

## Milestone 16: ROM-generation validation and remaining entry transitions

This is the final time-boxed CPU performance pass before the browser front
end. Preserve the recommended milestone 15 flags:
`-mode wasmjit -opt wasm:regions -opt wasm:bridge -opt wasm:prefix`.
Add `-opt wasm:rom-epoch` (browser `-opt&wasm:rom-epoch`) to trial
immutable ROM generation validation. It is separately opt-in; it is not
assumed faster in every browser.

### Validation contract

Model B has an immutable OS and selected ROM bank while no hardware
callback or timer edge is crossed. A monotonic 32-bit generation in
the memory-access descriptor identifies this view. Real bank selection
changes, forced re-paging (ROM loads, sideways RAM configuration and
reset), and forced host ROM writes change the generation. Saturation
disables the optimization instead of recycling a generation. A writable
sideways bank uses generation zero; Master always retains byte guards.
The generation is read once per callback-free dispatcher batch.

A separate 512 KiB table stores the last validated generation for each
baseline and each multi-span region. The first encounter in a new
generation compares the entire existing snapshot; only a match in the
same nonzero generation permits skipping. Baseline snapshots remain
padded as before, and only those wholly inside the ROM address window
are eligible. Generated regions retain their discontiguous source
guards, with an entry flag to skip them after successful validation.
The same baseline snapshot protects a budget prefix. Recompilation
clears cached validation tags. RAM, sideways RAM, pair and cyclic
fragment guards, dynamic data reads, IRQ/timer exits and I/O checks
retain their previous contracts. This is deliberately conservative:
even a switch between ROM banks invalidates OS validation tags.

### Results

Three alternating Node/V8 headless runs against archived milestone 15;
both use regions, bridging, and budget-aware prefixes. Candidate adds
the ROM-generation flag. Median MHz including compilation:

| Replay | Milestone 15 | Generation validation | Change |
|---|---:|---:|---:|
| Repeated CLOCKSP, 1B cycles | 539.16 | 551.42 | +2.3% |
| Mandelbrot, 2B cycles | 757.61 | 762.72 | +0.7% |

An earlier same-build flag-on/off trial gave +1.4% for both workloads.
There was per-run variation, so these are small measured gains rather
than a guaranteed improvement. Safari performance remains to be tested.

Instrumented counts on identical terminal states and dispatch paths:

| Replay | Baseline snapshot words off → on | Baseline generation hits | Region hits / checks |
|---|---:|---:|---:|
| CLOCKSP | 62,463,419 → 235,613 | 16,761,656 | 6,330,493 / 894 |
| Mandelbrot | 117,960,393 → 5,762 | 31,817,812 | 12,827,566 / 123 |

Snapshot word comparisons decrease by over 99%. The remaining cost is
mostly dispatch, generated execution and interpreter/peripheral
boundaries, explaining why the effect on elapsed time is much smaller
than on validation counts.

### Remaining interpreter entries

The instrumented interpreter records rejected ROM bridge-compatible
opcodes and whether the following actual interpreter loop entry is
already JIT-eligible (no hotness mutations). CLOCKSP had 5.92M
candidate entries, of which 1.88M immediately reached a hot entry;
Mandelbrot had 4.42M and 1.76M respectively. The candidate count is an
upper bound (indirect JMP, for example, can require callbacks).
Entering the existing bridge helper at a rejected interpreter entry
was prototyped, excluding indirect JMP. Three exploratory runs gave
CLOCKSP 535.96 → 528.18 MHz (-1.5%) and Mandelbrot 738.60 → 780.96 MHz
(+5.7%), with considerable variation. Terminal states matched but
there was no full differential validation of this prototype. It was
removed from the active source: an interpreter instruction immediately
preceding a JIT batch already needs only one register-state pack, so
the potential savings are smaller than for bridge operations *inside*
a batch. Its source and logs are archived in
`.cache/m16-entry-experiment`. Device-register reads and IRQ-sensitive
operations remain interpreter-owned.

### Validation and reproduction

44 exact interpreter/JIT differential comparisons cover bank switches,
cross-ROM regions, writable sideways RAM self-modification, prefixes,
cycles, pair paths, IRQs, timer cuts, Master, normal boot and replay
workloads. Code generation tests check trusted/checked region entry
equivalence and late-span invalidation after a trusted call. Profile
assertions verify generation hits and rechecks after a bank change,
and disabled tokens for Master and the writable sideways-RAM test.
Forced host ROM writes invalidate the generation in the common
`bbc_memory_write` API; no dedicated interactive debugger forced-write
test was run. The previous build is archived in `.cache/milestone15`;
instrumented replay logs are in `.cache/epoch-profile`.

```sh
WASM_TEST_EPOCH=1 WASM_TEST_PREFIX=1 WASM_TEST_BRIDGE=1 WASM_TEST_CHAIN=1 WASM_TEST_CYCLE=1 ./test_wasm_jit.sh
WASM_BENCH_RUNS=3 WASM_BENCH_CYCLES=1000000000 WASM_BENCH_WORKLOAD=clocksp-repeat WASM_BENCH_BASE_REGIONS=1 WASM_BENCH_REGIONS=1 WASM_BENCH_BASE_BRIDGE=1 WASM_BENCH_BRIDGE=1 WASM_BENCH_BASE_PREFIX=1 WASM_BENCH_PREFIX=1 WASM_BENCH_EPOCH=1 ./benchmark_wasm_jit_replay.sh .cache/milestone15/dist-test dist-test
```

For Mandelbrot, use `WASM_BENCH_WORKLOAD=mandle` and 2B cycles.
Instrumented runs use `WASM_PROFILE_MODES="regions-prefix regions-epoch"`.

## Milestone 17: reusable emulator API design

See [EMULATOR-API.md](EMULATOR-API.md) for the source review of the local Owlet
editor, proposed shared browser/Node API, ROM boot measurements, embedding
ABI and implementation sequence. This milestone changes documentation only;
the existing CPU backends and browser harness are preserved.

## Milestone 18: modular WASM embedding kernel

The first reusable API subset is implemented, independently of the old
SDL/CLI harness. Build the standalone ES module and run the Node integration
suite from this directory:

```sh
WASM_API=1 ./build_emscripten.sh
node test_web_emulator.mjs
python3 -m http.server 8000 --bind 127.0.0.1 --directory dist-api
```

Open http://127.0.0.1:8000/ for the automatic test page (not the finished
standalone emulator). If that port already hosts the legacy harness, use
another port. With `WASM_API_ASSERTIONS=1` the API build enables C and
Emscripten assertions. The normal build, dist-test and dist-profile remain
independent.

```js
import { createEmulator } from "./emulator.mjs";
const emu = await createEmulator({
    profile: "B",
    backend: "wasmjit",
    optimizations: ["regions", "bridge", "prefix", "rom-epoch"]
});
try {
    await emu.runCycles(1_600_000);
    console.log(emu.registers(), emu.peek(0x18) << 8);
    await emu.reset();
    await emu.start();  // cooperative realtime scheduler
    await emu.pause();
} finally {
    await emu.dispose();
}
```

### Implementation

* Private C embedding ABI in `web_emulator.c`, JS implementation in
  `web-emulator.mjs`, declaration file in `web-emulator.d.ts`.
  New module instances own isolated linear memory/tables. Neither an SDL
  window nor native CPU thread is allocated. Separate embedding-only slice
  lifecycle, deadline cleanup, reset and teardown preserve the old CLI
  path. The allocator now frees owning mappings (not aliases), the CPU
  descriptors and debugger singleton in this target.
* Power-on reset returns cycles to zero, BREAK preserves cycles and RAM.
  CPU runs are bounded and yield to the host, report actual guest cycles,
  and support AbortSignal/cancellation on disposal. Stop state is latched
  until reset. Realtime and accurate turbo use the same cycle-clocked
  peripheral configuration, with separate JS scheduling. Interactive
  wall-clock fast pace was not yet implemented at this milestone (see
  milestone 20 follow-up below). Observational reads refuse hardware register space,
  return copies, and use foreground mapping. Writes are restricted to
  main RAM; Master shadow-paged ranges are rejected. No raw WASM views
  exposed to public callers.
* Profile ROM tables: B uses BASIC C, GXR D, DFS E; B-no-GXR uses BASIC C,
  DFS D; Master uses the existing MOS 3.20 configuration. GXR in E/DFS
  in D yielded PAGE &1900 instead of &1C00; swapping them fixes the
  observed workspace allocation without patching ROM or guest RAM.
* Generated `dist-api/` comprises ES modules, WASM, the required local
  ROM files, type declarations and the automatic static test page. No
  test discs, bundled SDL, remote service, Node runtime or shared memory
  is required in the browser. Build ID versions the module, WASM and
  bundled-ROM fetches. Assets are module-relative; a URL or ROM provider
  may be supplied explicitly. The site is intended for static hosting
  (including GitHub Pages in a repository subdirectory); no special
  HTTP isolation headers required. No public deployment performed.

### Verification

The Node test covers all three profiles with the interpreter and JIT
(all four recommended milestone 16 optimization options), multiple cycle
budgets and exact register/mapped-memory comparisons, memory copy/range
checks, power-on and BREAK reset, isolated module state, pacing,
abort/disposal, invalid assets, and modification of hot executable RAM.
Verified booted PAGE: B + GXR &1C00, B-no-GXR &1900, Master &0E00.
A private-module test proves nonzero generated-code cycles, forces WASM
memory growth, and performs 24 create/destroy iterations and 120 resets
on the same module; live allocator bytes after every teardown equal the
initial 278,536 bytes (pack buffer still allocated). This measures heap
allocations, not browser GC or JIT table high-water size.

The existing 44 interpreter/JIT differential cases and five headless
regressions also pass, including all opt-in flags. No new browser CLOCKSP
benchmark was taken. Both assertion-enabled and release API suites passed in Node. The final
release build (`62b7ab1b29705dc8`) passed all six combinations in the in-app
browser, served by the existing plain Python HTTP server at
http://127.0.0.1:8000/api-test/ (nested path, crossOriginIsolated=false,
no console errors/warnings observed). The subsequent native Safari
verification also passed all six combinations, with identical cycle counts,
PC and PAGE values and crossOriginIsolated=false. Public HTTPS deployment
remains pending.

GXR performance caveat: Owlet issue #243 contains a collaborator's report
of substantial slowdown in native BeebJIT with GXR fitted, even for programs
not relying on its graphics functionality. This has not yet been measured
in our WASM implementation. Keep GXR optional, preserve existing Owlet
share semantics, and use B-no-GXR for baseline performance comparisons.
Do not treat the boot smoke test as a performance benchmark.

### Scope remaining

This is the lifecycle/inspection kernel, not yet the full milestone 17
contract. BASIC prompt detection, program installation/RUN, framebuffer,
audio, keyboard and disc APIs are not implemented in this milestone.
Master extended memory views and debugger/snapshots are later work.
Next implement milestone 19: real ROM readiness detection and validated
BASIC injection, with deterministic guest-program fixtures across all
three profiles.

## Milestone 19: BASIC-ready boot and program injection

The reusable API now supports `bootBasic` and `runBasic` on all three
profiles, with both CPU backends. Owlet continues to own tokenisation;
the standalone emulator and editor can share the same machine API.

```js
const emu = await createEmulator({ profile: "B-no-GXR", backend: "wasmjit",
    optimizations: ["regions", "bridge", "prefix", "rom-epoch"] });
try {
    // 10 ?&3000=42 as a tokenised BBC file (CR, line number, length, body, CR FF).
    const text = "?&3000=42";
    const bytes = Uint8Array.of(13, 0, 10, text.length + 4,
        ...Array.from(text, c => c.charCodeAt(0)), 13, 255);
    const info = await emu.runBasic({ bytes, dialect: "II" }, { start: false });
    await emu.runCycles(300000);
    console.log(info, emu.peek(0x3000)); // 42
} finally {
    await emu.dispose();
}
```

`bootBasic({maxCycles, signal})` resets and boots to BASIC, leaving the machine
paused, and returns PAGE, TOP, HIMEM and boot cycles. `runBasic` validates
and copies tokenised bytes before resetting; it accepts the same options
plus `start` (defaults to true). With start false, ordinary MOS input
consumes the queued RUN only when CPU execution resumes. Both helpers
serialize with lifecycle operations and yield during the bounded boot loop.

The private WASM ABI is now version 2. Real ROM probes verified the
BASIC II/IV workspace and normal MOS input path, rather than a fixed boot
delay or patched PC. Readiness checks CRC32 identities of the supplied
ROMs, the BASIC-to-OSWORD return chain, selected ROM, exact foreground
input-poll instruction boundaries, empty program and valid workspace and
keyboard ring. All guest writes go through invalidating core helpers.
TOP, LOMEM and variable top are set to the first byte after CR FF;
install and queue publication are atomic with respect to CPU slices.
The MOS read/write pointers differ: B &02D8/&02E1; Master &02D7/&02E0.
The ring at &03E0–&03FF reserves one slot and wraps correctly.

Validation rejects mismatched dialect, malformed or unordered records,
oversized files and insufficient workspace. The capacity limit leaves
256 bytes of conservative headroom below live HIMEM; this is not a
guarantee of sufficient runtime variable/stack space. Unknown ROM sets
remain available for raw CPU emulation but are not enabled for direct
BASIC injection. A timeout, capacity failure or cancellation after reset
leaves a paused machine (not a rollback of the previous program). No
snapshot, server endpoint, hidden second emulator or browser storage is
needed. Media and physical keyboard handling are milestone 20 work.

### Verification

```sh
WASM_API=1 WASM_API_ASSERTIONS=1 ./build_emscripten.sh
node test_web_basic.mjs
node test_web_emulator.mjs
WASM_API=1 ./build_emscripten.sh
node test_web_basic.mjs
node test_web_emulator.mjs
```

The BASIC integration test covers interpreter/JIT differential execution
on all three profiles, actual PRINT, integer variables, procedures, inline
6502 assembly and CALL, BASIC IV TIME$ (BASIC II reports its syntax error),
large fitting and oversized files, malformed records, dialect mismatch,
input copying, timeouts, abort/dispose, unsupported ROM identity and 120
additional consecutive Run/reset iterations. The graphics fixture PLOT 149
changes graphics RAM on B+GXR and Master but not on B-no-GXR; snapshots
match between backends. Raw ABI tests check wraparound RUN and full,
invalid or nonempty ring rejection, including unchanged RAM/workspace.
The existing embedding tests pass (including isolation, host patches to
hot code and same-module allocation cleanup). The existing 44 interpreter/JIT
differential checks (all opt-in flags) and five headless regressions
also passed again.

Native Safari verified the release build at
http://127.0.0.1:8000/api-test/ over ordinary static HTTP, no special
headers, crossOriginIsolated=false. All six cases executed two actual
guest programs with distinct result bytes and passed. One smoke sample
(clock resolution approximately 1 ms), measured from runBasic invocation
after module creation through detection of the first guest statement in
10,000-cycle steps, excluding asset download and interactive frame
scheduling:

| Profile | PAGE | Boot cycles (both backends) | Interpreter cold/warm | JIT cold/warm |
| --- | --- | ---: | ---: | ---: |
| B + GXR | &1C00 | 860,097 | 10 / 2 ms | 19 / 8 ms |
| B without GXR | &1900 | 840,094 | 8 / 3 ms | 17 / 6 ms |
| Master | &0E00 | 1,480,254 | 10 / 5 ms | 19 / 14 ms |

These are latency checks, not sustained CPU performance comparisons;
no GXR slowdown conclusion can be drawn. Boot snapshots are not
justified by these observations. Use B without GXR for baseline tests.
The API build remains static-host-compatible, including nested paths;
actual public GitHub Pages deployment was not performed.

Next, milestone 20: browser display/input, standalone controls and SSD
mount/export, then audio and the Owlet adapter in subsequent work.

## Milestone 20: standalone browser emulator and peripheral API

Build and run (Node is only used for tests):

```sh
WASM_API=1 ./build_emscripten.sh
python3 -m http.server 8000 --directory dist-api
```

Open localhost:8000/ for the standalone emulator, or /smoke.html for
the milestone 19 headless BASIC smoke tests. The existing project server
serves the copied release at http://127.0.0.1:8000/emulator/ and the
diagnostics at http://127.0.0.1:8000/api-test/. Deploy `dist-api/` as-is
to a static host, including a nested repository path on GitHub Pages.
No server-side runtime or special isolation headers are required.

### Public API

The private WASM ABI is version 4 (originally 3 in milestone 20). `emulator.mjs` and type declarations
provide `onFrame`, `getFrame`, logical BBC `keyDown` / `keyUp` /
`releaseKeys`, `mountDisc`, `ejectDisc`, `exportDisc`, `driveStatus`,
`reset({autoboot:true})`, and `onAudio`. The optional DOM module
`browser.mjs` and declarations expose display, keyboard and audio adapters:

```js
import {createEmulator} from "./emulator.mjs";
import {attachDisplay, attachKeyboard, attachAudio} from "./browser.mjs";
const emu = await createEmulator({profile:"B-no-GXR",backend:"wasmjit",
  optimizations:["regions","bridge","prefix","rom-epoch"]});
const display = attachDisplay(emu, document.querySelector("canvas"));
const keyboard = attachKeyboard(emu, document.querySelector("canvas"),
  {layout:"natural"});
await emu.start();
// Inside a sound-enable button's user gesture:
// const audio = await attachAudio(emu);
// Explicitly detach adapters (including await audio.detach()) and dispose.
// display.detach(); keyboard.detach(); await emu.dispose();
```

The standalone interface defaults to Model B without GXR, JIT, normal
2 MHz speed, natural keyboard layout, protected disc mounts and muted
audio. It offers both CPU engines and all three models, power reset,
BREAK, SHIFT disc boot, realtime/fast/accurate-turbo switching, function/COPY keys,
two SSD drives, local file picker/drop, blank DFS image creation and
export/eject. Writable discs are isolated session copies. Model switches
transfer media if the drive can be safely read, otherwise preserve the
old machine and report DRIVE_BUSY. Saving and ejecting a writable image
downloads a copy. The source file is never overwritten.

### Implementation and constraints

* Display is the existing video/teletext/bitmap core, using real
  cycle-clocked flyback, not text extraction or guessed CRTC layout.
  The 768x640 renderer snapshots completed native ARGB before buffer
  clear, defers RGB conversion until consumed, and presents RGBA copies
  at JS boundaries. First attachment/reset discards a partial warmup
  frame. No subscribers means headless rendering; removal frees the
  snapshot and stops the active renderer. A paused client can read
  the last completed frame, not force an arbitrary beam snapshot.
* Keyboard maps the actual BBC matrix (including punctuation, f0–f9,
  Copy, Shift Lock, Control, Shift and Break). Natural/physical layout
  selection, host aliases, minimum make/break times and focus/visibility
  cleanup are in the browser adapter. Numeric keypad keys are mapped to
  the main keyboard; distinct Master keypad switches are not supported.
  Synthetic Shift for autoboot has an independent guest timer and is
  not released by browser focus cleanup of host-owned keys.
* Only single-sided DFS SSD, sector-aligned 512–204800 bytes. Drives 0
  and 1 have private mutable/protected MEMFS copies. Safe replacement,
  export and eject require paused, nonspinning drives (wait or reset).
  Both controllers retain writable data across power reset; the core
  now correctly closes disc objects/files on destruction. Fixed a
  WD1770 assertion: a write-protected command may schedule completion
  immediately after its settle timer. Upper-side/out-of-range track
  writes are not representable by SSD and are ignored in this target.
* Audio is optional, gesture-enabled Web Audio, with a nonblocking
  44.1 kHz signed mono PCM core ring of 8192 samples and bounded browser
  scheduling. Capture is realtime-only; pause, turbo, reset and mute
  discard/flush queued output. Once activated the chip remains clocked
  while muted; late attachment does not reconstruct old sound phase.
  No audio context is created per BASIC run. Hidden tabs stop accumulating
  cycle debt; physical keys are released on blur/visibility changes.
* No change to Owlet yet; no public static-host deployment or sustained
  browser CLOCKSP measurement was taken. DSD/HFE/tape, advanced debugger,
  full mapped/shadow memory API and exact snapshots remain future work.

### Regression checks

```sh
WASM_API=1 WASM_API_ASSERTIONS=1 ./build_emscripten.sh
node test_web_peripherals.mjs
node test_web_basic.mjs
node test_web_emulator.mjs
WASM_API=1 ./build_emscripten.sh
node test_web_peripherals.mjs
node test_web_basic.mjs
node test_web_emulator.mjs
```

Both assertion and release suites verify all six model/CPU combinations:
real MODE 7 prompt and keyboard text including shifted punctuation; RGB
graphics output, exact completed frame bytes and capture cycle parity;
Master shadow-mode rendering; actual DFS save/load on both drives,
write protection, byte-identical export after resets, rejection while
spinning, eject, real SHIFT autoboot via a constructed !BOOT SSD, and
host-key cleanup preserving autoboot. Tests also check frame copy
semantics and detach/reattach, PCM samples in realtime with pause/turbo
mute and repeat Run, natural/physical symbol mapping, repeated same-module
media replacement/display/create/destroy with bounded retained heap,
and all milestone 18/19 regressions. All 44 legacy interpreter/JIT
differential cases with opt-in flags and five headless tests passed again.

The final release was exercised in the ChatGPT in-app browser from the
static bundle at a nested URL (`/emulator/`). The real canvas displayed
the Model B boot prompt, physical keyboard input of `PRINT 42` returned
42, pause/resume and turbo controls worked, and the machine could switch
to Master. A local SSD selected through the native browser file chooser
mounted write-protected and `*CAT` displayed its DFS catalogue. After
fixing host-key cleanup, a constructed !BOOT SSD visibly printed
`BOOT OK` and executed its BASIC assignment using the Boot disc control.
The narrow browser viewport also exercised the responsive single-column
layout. The automated Node tests validate PCM generation and disk writes
and exports; browser audio playback, the download UI and background-tab
resume have not been separately verified end to end. Native Safari was
not accessible to the computer-use tool (no accessible window), so the
milestone still needs independent Safari verification. No static site
was published externally.

### Milestone 20 follow-up: interactive fast mode

The original standalone speed control only offered realtime and
cycle-accurate turbo. In turbo the BBC system VIA T1 runs at guest CPU
speed: a brief host tap can autorepeat many times, and CLOCKSP reports
roughly 2 MHz even while the emulator is much faster. The standalone
now exposes three explicit paces:

* **Normal (2 MHz)**: faithful realtime CPU and peripherals.
* **Fast (real-time keyboard & clock)** / API `pace: "fast"`: uncapped CPU
  with system VIA T1 advancing from host elapsed time, as in the earlier
  harness's interactive fast mode. Other device clocks remain cycle-based;
  display uses the existing wall-time frame gating to avoid rendering
  every accelerated guest frame. Audio stays muted, as with accurate turbo.
* **Turbo (cycle-accurate)** / `pace: "turbo-accurate"`: uncapped CPU with
  all device clocks following guest cycles, including keyboard repeat and
  MOS TIME. This is intentional and not suitable for CLOCKSP wall-time
  measurement or ordinary typing.

The modular scheduler advances the wall-clock T1 at safe slice boundaries,
with bounded 2 ms increments and CPU execution between increments, to keep
MOS IRQ servicing responsive. The API-specific T1 wall-clock update retains
the signed raw timer through underflow instead of wrapping a negative
count through uint16_t. Pause, reset, BASIC boot and finite runCycles use
cycle-clocked T1; switching to/from fast preserves timer state. Returning
to accurate mode restarts continuous rendering with a frame warm-up.

`node test_web_fast.mjs` checks identical repeated physical taps, MOS TIME
against host elapsed time, accelerated CPU progress, display, pause,
finite cycle execution and pace switch for all six profile/backend pairs.
CLOCKSP was also run from the real SSD in the Node API with live fast
pacing: the first two reported scores were 234.28 and 274.71 MHz in the
assertion build (not a controlled Safari performance comparison).
The final release passed the six new pace regressions and all milestone
18–20 API/BASIC/peripheral regressions. The in-app browser's final release
visibly entered exactly `AABBCCDDEEFF` from twelve 15 ms key taps in
Fast mode. User subsequently reported a CLOCKSP combined result of 954 MHz
using WASM JIT and interactive Fast. This is below the earlier 1354 MHz
Safari result, but the old launch-time `-fast` harness clocked additional
peripherals from wall time, whereas the modular Fast policy retains
cycle-clocked CRTC/IRQ timing. No controlled same-settings comparison
has been made.

### Interactive fast cursor timing

The CRTC previously used its accelerated guest field counter for the
cursor's blink mask even in interactive Fast. The API now advances a
separate **visual** cursor field counter at the normal ~50Hz rate using
the same explicit, bounded host-time increments as system VIA T1. The
visual counter is latched at renderer activation; the actual CRTC field
count, field parity, VSYNC IRQ, cursor registers/skew and native pixel
rendering remain unchanged. Normal and accurate turbo still use the
guest field counter. No frontend cursor overlay was added.

`node test_web_cursor.mjs` compares the two actual native cursor-on/off
images with accurate deterministic frames, and checks that fast mode
blinks at roughly the expected 319 ms per phase despite uncapped CPU
execution. Assertion build measured consecutive visual transitions at
336, 307, 332 and 305 ms; release measured 331, 307, 335 and 280 ms.
Both builds passed the fast-mode and peripheral regressions. This change
addresses the CRTC cursor only,
not other guest-driven animations or teletext flash.

## Next steps

The primary CPU optimization phase is complete. Move to a front-end-independent
emulator API and BASIC editor project; keep the existing browser harness for
regressions and the deterministic CPU benchmarks. Remaining longer-term CPU
ideas are not prerequisites:

1. Reuse more native micro-op optimization by defining a backend-neutral
   uop lowering layer with explicit guard/exit liveness and timer contracts.
   Merged operations and delay-loop forms are now implemented; next expand
   into further profile-guided path selection and more complete uop lowering,
   without weakening invalidation or timers.
   Continue measuring compilation cost, snapshots and interpreter fallback.
2. Extend instruction coverage, especially decimal arithmetic and
   interrupt-sensitive/CPU-specific instructions. Continue differential tests.
3. Compare controlled CLOCKSP and real BBC workloads across browsers.
4. Validate merged snapshot native builds, browser sound and disk/tape
   compatibility. The browser shell remains a test harness pending a separate
   frontend-independent emulator API and BASIC editor project.

## Milestone 21 — Owlet integration

The sibling `owlet` project now defaults to the shared modular BeebJIT
WASM JIT, with the same profile and pace semantics as the standalone
emulator. Its UI-independent `BeebjitSession` passes the existing
tokenised BASIC bytes to `runBasic` and owns asynchronous Run,
pause, model selection and disposal. The browser adapter attaches
display, natural keyboard and optionally audio to Owlet's canvas and
existing Sound UX. Repeated Run reuses the current machine; switching
models disposes the previous machine. No remote execution or automatic
jsbeeb fallback is used. The reference engine is opt-in
(`?engine=jsbeeb`).

Build Owlet with Node 24.15+ and `npm ci --ignore-scripts` followed by
`npm run build`, after building `dist-api/`. Its preparation script
stages the modular assets and verifies the GXR ROM hash. Copy
`owlet/dist/` to any static HTTPS host/subdirectory, or the local
`beebjit/dist/owlet/` path. No runtime Node process, worker isolation
headers or backend service are required. A local static server can serve
both `/emulator/` and `/owlet/`.

Acceptance testing: six Node adapter regression cases pass against the
actual WASM JIT, including all three isolated ROM profiles, their actual
boot PAGE values, tokenisation on both BASIC dialects, repeat Run,
pause/resume, stale operation cancellation, invalid input without
fallback and an exported SSD that really autoboots. In the in-app browser
the built Owlet at a nested `/owlet/` path ran edited BASIC on B-no-GXR
and Master, printed 42, and accepted single key taps including Fast mode.
Native Safari and physical audio playback have not been verified in this
milestone. Current limitations are the advanced debugger, live memory
and SCREEN export and legacy snapshot import (source is run instead).
The original reference engine preserves these paths. See Owlet's README.

User Safari verification: Owlet ran CLOCKSP at a reported 886 MHz (Fast,
not a controlled comparison). The supplied ENVELOPE/SOUND program was
silent in Fast as intended, because PCM capture is restricted to Normal.
The Owlet Sound button now reports Sound muted when enabled in either
turbo mode, retaining the user's audio preference when returning to
Normal. The exact program generated 32,808 PCM samples with peak 5,809
in a Normal-mode Node regression; no chunks in Fast. All seven adapter
tests passed and the browser UI status was verified. Physical sound
output on Safari still requires user verification.


## Milestone 22 — memory inspection and screen export

User confirmed native Safari sound is working both in the ordinary editor
and with the optional audio meter. Interactive Fast remains silent.

The shared API ABI 5 extends foreground reads with physical Master
main/shadow/ANDY and sideways-bank views, bank listing and raw observational
CRTC/wrap/paging state. `captureScreen()` returns a detached byte copy in
display order through the renderer's actual memory decoding. Reads never
page ROM or RAM, execute CPU cycles, access hardware devices or change
registers; hardware-register ranges are rejected. Existing writes are
unchanged.

Owlet's Save memory dialog is restored with live BASIC expression
resolution, bank selection, a paused preview and copy. Disc export includes
SCREEN again; source disc/tape catalogue addresses use live PAGE.
Regression `owlet/test/beebjit-inspection.test.mjs` passed all 128
profile/backend/mode/scroll combinations, including Master shadow modes.
It compares native SCREEN bytes with independent Owlet scrolling logic,
catalogue bytes and physical memory; tests Master active sideways RAM and
ANDY overlay plus real SSD autoboot/load. All ten adapter tests, 76
targeted editor tests and previous five web integration suites passed.
The browser verified live PAGE/TOP and D%/P% preview on B-no-GXR and Master,
bank list and safe rejection of I/O. Browser download-event verification
was interrupted by a browser connection loss; byte-level export and
guest reload were verified headlessly. Advanced debugger and snapshots
are still pending. SCREEN captures programmed memory, not palette or
raster effects.

## Milestone 23 — sampled Owlet BASIC debugger

Owlet's Debug button is restored on the WASM JIT. It uses the existing
ABI 5 observational memory, bank and CPU-register APIs, drawing on the
same BASIC II/IV workspace readers and source statement map as the
reference debugger. The sample timer runs at 100 ms intervals only
while Debug is enabled. The selected Normal/Fast/Accurate turbo pace
and backend do not change; no native CPU instrumentation is added.

Live variables, resident integers observed away from their default
values, routine names, sampled statement highlighting, detectable MOS/
keyboard waits, unhandled reported BASIC errors (line only), and numerical
VDU cursor/window/origin positions are available. The panel explicitly
labels its capabilities. Transient states can be missed: exact write
history (including ON ERROR), torn-pointer correction, exact error
statement/source context, visual VDU overlays and paused beam tracing
are not implemented in WASM. The explicit jsbeeb reference engine
retains its original full debugger. No fallback is used. A future
opt-in tracing mode and frame geometry would be needed for parity.

All eleven actual-WASM adapter tests pass, including the new debugger
test on B-no-GXR, B/GXR and Master: variable/routine decoding, keyboard
wait, error line/report, clean rerun and VDU coordinates, as well as
unchanged registers and guest cycles across inspection. All 516 reference watch, statement-map and VDU unit cases also passed. In the in-app
browser the Debug panel displayed the Master program's running line,
resident integers and VDU position values; switching to Fast retained the
Debug panel and JIT; switching Debug off removed the panel. Native Safari has not yet been verified for this feature.

## Milestone 24 — legacy Owlet snapshot restoration

ABI 6 introduces the explicit `legacySnapshotInfo(state)` and
`restoreLegacySnapshot(state, options)` APIs for the historical
Model B partial JSON format. Legacy ROM layouts are selected from
MOS workspace evidence without modifying the ordinary profile layouts.
A clean boot supplies missing peripheral state; RAM (32 KiB), CPU
registers, 16 writable CRTC registers, ULA control and palette are
restored without running the editor source. The palette is also
observable in the shared video state. ROMSEL and the mode's screen-wrap
latch bits are reconstructed; ROM and device identity/timing cannot
be fully recovered from the old format. No full snapshot/checkpoint
or automatic looping is implemented.

Owlet now restores links with mode > 1, shows a partial-restore
status, resumes directly on the WASM JIT, retains the legacy layout
through pause/resume, and returns to the standard layout on Run.
Malformed or unsupported snapshots are reported without silently
running their source or falling back to jsbeeb.

Acceptance: all 15 Owlet WASM adapter cases pass, including 4 new
snapshot cases. Real snapshots produced by Owlet's original jsbeeb
Snapshot.save on B with and without GXR were restored on both the
WASM interpreter and JIT; exact RAM/registers (except unsaved B/U
flags), writable CRTC, ULA palette, and keyboard continuation were
verified. Standard and legacy native BeebJIT ROM layouts, invalid
data/cancellation, pause/resume and fresh Run, and SCREEN bytes
in all eight modes were covered. All five modular core suites
(test_web_emulator, test_web_basic, test_web_peripherals,
test_web_fast, test_web_cursor) passed on ABI 6.

Native Safari verified a local legacy format link generated using
the original Owlet Snapshot.save: the saved screen appeared, Debug
showed A%=42 waiting at GET on line 30, a physical keypress resumed
with A%=43 on line 50, and normal Run reset A%=42 without the
restore status. The temporary test tab was closed. Historical
remote BBCMicrobot links and arbitrary device-dependent snapshots
were not independently verified. Static builds updated in dist-api,
dist/emulator, dist/api-test and dist/owlet.

## Milestone 25 — matched browser performance and responsiveness

A repeatable local benchmark compares the same ROM profile, backend,
Fast scheduler, optimisations and BASIC program across the shared API,
API with display, standalone emulator, Owlet and Owlet with sampled
Debug enabled. No CPU or scheduler changes are made for this milestone.

After building the ABI package, standalone and Owlet as above, run
`node tools/prepare-perf.mjs` in the sibling Owlet checkout. Open
`http://127.0.0.1:8000/perf-test/` on the local static server and press
Run performance tests. Keep the tab visible and close other active
emulators. The harness runs one guest at a time and alternates the
order of graphics samples; each has 750 ms of warm-up and a 2-second
measurement. The user can select 1, 3 or 5 repetitions, stop the test
and save the individual measurements as JSON. The workload selector
can run graphics/keys alone, just the original combined CLOCKSP function
(skipping the lengthy preliminary timings), or the full original CLOCKSP
sequence. The full sequence gets a five-minute timeout.

The fixtures are local-only: a small repeating Mandelbrot renderer, a
six-tap GET probe and CLOCKSP extracted from the local test disc.
CLOCKSP's timed loops are unmodified; the combined result is assigned to
K% and a completion marker to Z% outside the timed loops. Each frontend
runs the selected CLOCKSP variant once, with identical tokenised bytes verified in guest
RAM. The comparison uses BBC B without GXR, WASM JIT, Fast, sound off.
The user-reported 998 MHz Safari CLOCKSP is an independent reference
rather than a controlled comparison (machine, browser load and workload
differ). Guest MHz is measured from the guest cycle counter over host
wall time, not from CLOCKSP's calibrated BASIC score. Display frame
events and requestAnimationFrame intervals are proxies for visible
responsiveness; the keyboard probe measures matrix injection through
GET, not physical DOM key-to-photon latency. Run-to-first-statement
includes loading/tokenising on the actual frontend but excludes initial
page startup. Benchmark-only iframe hooks avoid changing saved source
and machine preference and do not operate in ordinary top-level views.
The benchmark page and local CLOCKSP fixture are not in the deployable
static packages.

### Native Safari measurements (21 December 2026)

Three samples per graphics configuration, median:

| Client | Guest MHz | Frame events/s | RAF p95 (ms) | RAF max (ms) | Run to marker (ms) |
|---|---:|---:|---:|---:|---:|
| API headless | 698.6 | — | 18 | 19 | 34 |
| API rendered | 678.4 | 50.0 | 18 | 18 | 49 |
| Standalone | 677.8 | 50.0 | 17 | 18 | 57 |
| Owlet | 663.5 | 50.0 | 17 | 24 | 54 |
| Owlet + Debug | 663.8 | 49.8 | 18 | 27 | 52 |

The renderer costs about 2.9% of measured throughput; the standalone UI
costs effectively nothing beyond the shared rendered API and Owlet
adds about 2.1% against standalone. Debug overhead is not distinguishable
from variation in these short runs. Both frontends process 6/6 keyboard
taps exactly once; median/maximum observed latency was 27.5/50 ms for
standalone and 21.5/31 ms for Owlet. These windowed samples are not a
guarantee of performance for all BBC programs or machines; other open
applications and tabs were not exhaustively isolated. There is no
evidence here of a frontend bottleneck worth changing the working
scheduler, clock or JIT to address.

Full CLOCKSP (one run per frontend, Safari 27.3):

| Client | CLOCKSP MHz | Guest MHz | Wall seconds | RAF p95 (ms) |
|---|---:|---:|---:|---:|
| Standalone | 908.5 | 906.2 | 101.1 | 17 |
| Owlet | 896.0 | 892.2 | 102.7 | 18 |

The reported difference is 1.4%, consistent with the graphics results.
These are single adaptive runs, not a confidence interval, and cannot
be compared directly with the user's separate 998 MHz result. The
short combined-only fixture and full fixture both completed in an
actual WASM JIT finite-cycle check (1.98 and 1.97 MHz respectively,
as expected with emulated instead of wall-clock time). The combined-only
option was added after the native Safari measurements; the measured
browser runs above were the full suite.

Regression: all 15 Owlet WASM adapter tests and all five core web suites
passed. The fast-mode suite initially missed one Master interpreter tap
during a concurrent fixture check, but passed on an isolated rerun
across all six profile/backend combinations. Both earlier and current
native Safari B-no-GXR frontend probes passed exactly. Cursor pixel
and blink regression passed unchanged. No scheduler or emulation layer
was changed, so do not interpret the intermittent overloaded-host tap
as a newly introduced JIT regression. Investigate separately if it can
be reproduced under normal use.
