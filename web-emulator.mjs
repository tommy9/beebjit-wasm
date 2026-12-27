import createModule from "./beebjit.mjs?build=__BEEBJIT_API_BUILD__";
const BUILD = "__BEEBJIT_API_BUILD__";

const PROFILES = Object.freeze({ B: 0, "B-no-GXR": 1, Master: 2 });
const FEATURES = Object.freeze({ regions: 1, bridge: 2, prefix: 4, "rom-epoch": 8 });
// BBC physical key labels; core-specific numeric codes never leave this module.
const KEYS = Object.freeze(Object.fromEntries([
    ...Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-[];,./\\", c => [c,c.charCodeAt(0)]),
    ["Space",32], ["@",96], ["^",61], [":",39], ["_",154],
    ["Escape",128], ["Delete",129], ["Tab",130], ["Return",131],
    ["Control",132], ["Shift",133], ["CapsLock",135],
    ...Array.from({length:10},(_,i)=>[`F${i}`,136+i]),
    ["ArrowUp",146], ["ArrowDown",147], ["ArrowLeft",148], ["ArrowRight",149],
    ["Break",152], ["Copy",153], ["ShiftLock",155]
]));
const SSD_MAX = 80 * 10 * 256;
function driveNumber(drive) { integer(drive,0,1,"drive"); return drive; }
function mediaStatus(status) {
    if (status === -2) fail("DRIVE_BUSY","Drive is spinning; wait for the motor to stop or reset first");
    if (status === -1) fail("BAD_MEDIA","No valid SSD mounted");
    if (status !== 0) fail("CORE_ERROR",`Disc operation failed (${status})`);
}
const ROM_SIZE = 0x4000;
const ROM_COUNT = 17;
const SLICE = 40000;
const CYCLERATE = 2000000;
const now = () => performance.now();
const yieldHost = () => new Promise(resolve => setTimeout(resolve, 0));

export class EmulatorError extends Error {
    constructor(code, message, cause) {
        super(message, cause === undefined ? undefined : { cause });
        this.name = "EmulatorError";
        this.code = code;
    }
}

function fail(code, message) { throw new EmulatorError(code, message); }
function aborted(signal) {
    if (signal?.aborted) fail("ABORTED", "Operation cancelled");
}
function integer(n, min, max, label) {
    if (!Number.isSafeInteger(n) || n < min || n > max)
        fail("INVALID_ARGUMENT", `Invalid ${label}: ${n}`);
}
function paceValue(pace) {
    if (pace !== "realtime" && pace !== "fast" && pace !== "turbo-accurate")
        fail("INVALID_ARGUMENT", `Unknown pace: ${pace}`);
    return pace;
}
function range(address, length) {
    integer(address, 0, 0xffff, "address");
    integer(length, 0, 0x10000 - address, "length");
    if (length && address < 0xff00 && address + length > 0xfc00)
        fail("UNSUPPORTED", "Device registers do not support observational reads");
}
function viewNumber(view, profile) {
    if (view === undefined || view?.kind === "program") return 0;
    if (view?.kind === "bank") { integer(view.bank,0,15,"sideways bank"); return 16+view.bank; }
    if (profile === "Master") {
        if (view?.kind === "main") return 1;
        if (view?.kind === "shadow") return 2;
        if (view?.kind === "andy") return 3;
    }
    fail("UNSUPPORTED", "Memory view is not available on this machine");
}
// Validate record framing, not the BASIC language. The editor owns tokenisation.
function basicBytes(program, dialect) {
    if (!program || program.dialect !== dialect || !(program.bytes instanceof Uint8Array))
        fail("INVALID_PROGRAM", `Expected tokenised BASIC ${dialect} bytes`);
    if (program.bytes.length > 0x8000) fail("PROGRAM_TOO_LARGE", "Program exceeds main RAM");
    const bytes = new Uint8Array(program.bytes);
    let previous = -1;
    for (let i = 0; i < bytes.length;) {
        if (bytes[i] !== 13 || i + 2 > bytes.length) break;
        if (bytes[i+1] === 255 && i+2 === bytes.length) return bytes;
        if (i+4 > bytes.length || bytes[i+1] >= 128) break;
        const line = bytes[i+1]*256 + bytes[i+2], size = bytes[i+3];
        if (line <= previous || size < 4 || i+size > bytes.length) break;
        if (bytes.subarray(i+4,i+size).includes(13)) break;
        previous = line; i += size;
    }
    fail("INVALID_PROGRAM", "Invalid BASIC line records or missing final CR FF");
}
// Validate the historical Owlet JSON shape before creating or changing a
// machine. MOS 1.20's ROM type table and extended FILEV identify the
// known bank layouts; snapshots do not include ROM images themselves.
function decodeLegacySnapshot(state) {
    const bad = message => fail("INVALID_SNAPSHOT", message);
    if (!state || typeof state.RAM !== "string" || state.RAM.length !== 43692 ||
        !/^[A-Za-z0-9+/]{43691}=$/.test(state.RAM)) bad("Expected 32 KiB base64 snapshot RAM");
    let ram;
    try { ram = Uint8Array.from(atob(state.RAM), c=>c.charCodeAt(0)); }
    catch { bad("Malformed base64 snapshot RAM"); }
    if (ram.length !== 0x8000) bad("Expected exactly 32 KiB snapshot RAM");
    const cpu = state.CPU6502;
    const byte = n => Number.isInteger(n) && n >= 0 && n <= 255;
    if (!cpu || ![cpu.A,cpu.X,cpu.Y,cpu.S].every(byte) ||
        !Number.isInteger(cpu.PC) || cpu.PC < 0 || cpu.PC > 65535 ||
        typeof cpu.F !== "string" || !/^[NVDIZCBU -]{0,16}$/.test(cpu.F))
        bad("Invalid saved 6502 registers");
    const list = (value, min, max, limit) => Array.isArray(value) &&
        value.length >= min && value.length <= max &&
        Array.from(value).every(n=>byte(n) && n<=limit);
    if (!list(state.CRTC,16,18,255) || !byte(state.ULAcontrol) ||
        !list(state.ULApalette,16,16,15)) bad("Invalid saved CRTC or ULA state");
    const bank = ram[0x28c], type = i=>ram[0x2a1+i];
    const fileVector = ram[0x212] | ram[0x213]<<8;
    const dfs = ram[0xd9f+9*3+2];
    if (![12,15].includes(bank) || type(bank)!==0x60 ||
        fileVector!==0xff1b || ![13,14].includes(dfs) || type(dfs)!==0x82)
        fail("UNSUPPORTED","Snapshot does not have a recognised Model B BASIC/DFS ROM layout");
    const gxr = dfs===13?14:13;
    const hasGxr = type(gxr)===0x82;
    if (Array.from({length:16},(_,i)=>i).some(i=>
        ![bank,dfs,...(hasGxr?[gxr]:[])].includes(i) && type(i)!==0))
        fail("UNSUPPORTED","Snapshot requires additional or unknown ROMs");
    if (bank===15 && dfs!==14) fail("UNSUPPORTED","Unknown Owlet ROM layout");
    if (bank===12 && !hasGxr && dfs!==13) fail("UNSUPPORTED","Unknown Model B ROM layout");
    const profile = hasGxr ? "B" : "B-no-GXR";
    const romLayout = bank===15 ? "legacy-owlet" : hasGxr && dfs===13 ? "legacy-native" : "standard";
    const p = [..."NVDIZC"].reduce((flags,c,i)=>cpu.F.includes(c)?flags|[128,64,8,4,2,1][i]:flags,32);
    const bytes = new Uint8Array(0x8000+7+16+1+16);
    bytes.set(ram);
    bytes.set([cpu.A,cpu.X,cpu.Y,cpu.S,p,cpu.PC&255,cpu.PC>>8],0x8000);
    bytes.set(state.CRTC.slice(0,16),0x8007);
    bytes[0x8017] = state.ULAcontrol;
    bytes.set(state.ULApalette.map(c=>(~c&7)|(c&8)),0x8018);
    return {profile,romLayout,page:ram[0x18]<<8,bytes};
}

export function legacySnapshotInfo(state) {
    const {profile,romLayout,page} = decodeLegacySnapshot(state);
    return {profile,romLayout,page,partial:true};
}

function profileId(profile, layout) {
    if (layout==="standard") return PROFILES[profile];
    if (layout==="legacy-owlet" && profile!=="Master") return profile==="B"?3:4;
    if (layout==="legacy-native" && profile==="B") return 5;
    fail("UNSUPPORTED", "ROM layout is not available for this profile");
}
async function defaultRom(name, base, signal, packaged) {
    const url = new URL(name, base);
    if (url.protocol === "file:" && typeof process !== "undefined" && process.versions?.node) {
        const { readFile } = await import("node:fs/promises");
        return readFile(url, { signal });
    }
    if (packaged) url.searchParams.set("build", BUILD);
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${url}`);
    return new Uint8Array(await response.arrayBuffer());
}
function check(status, operation) {
    if (status !== 0) fail("CORE_ERROR", `${operation} failed (${status})`);
}

/** Create a paused machine. The Emscripten factory isolates memory/table/global state. */
export async function createEmulator(options) {
    if (!options || !Object.hasOwn(PROFILES, options.profile))
        fail("INVALID_ARGUMENT", "A supported profile is required");
    const { profile, backend = "interp", signal, assets, romLayout = "standard" } = options;
    const preset = profileId(profile, romLayout);
    if (backend !== "interp" && backend !== "wasmjit")
        fail("INVALID_ARGUMENT", "Unsupported CPU backend");
    const pace = paceValue(options.pace ?? "realtime");
    const opts = options.optimizations ?? [];
    if (!Array.isArray(opts) || opts.some(f => !Object.hasOwn(FEATURES, f)) ||
        (backend === "interp" && opts.length))
        fail("INVALID_ARGUMENT", "Invalid JIT optimizations");
    const features = opts.reduce((v, f) => v | FEATURES[f], 0);
    if (assets !== undefined && !(assets instanceof URL) && typeof assets !== "function")
        fail("INVALID_ARGUMENT", "assets must be a base URL or ROM provider");
    const base = assets instanceof URL ? assets : new URL("./", import.meta.url);
    aborted(signal);
    let mod;
    try {
        const node = typeof process !== "undefined" && !!process.versions?.node;
        mod = await createModule(node ? {} : {
            locateFile(path) {
                const url = new URL(path, import.meta.url);
                url.searchParams.set("build", BUILD);
                return url.href;
            }
        });
        if (mod._web_abi_version() !== 6) fail("CORE_ERROR", "Incompatible WASM ABI");
    } catch (cause) {
        if (cause instanceof EmulatorError) throw cause;
        throw new EmulatorError("CORE_ERROR", "Unable to initialise WASM", cause);
    }
    aborted(signal);
    const pack = new Uint8Array(ROM_SIZE * ROM_COUNT);
    for (let bank = 0; bank < ROM_COUNT; bank++) {
        const ptr = mod._web_rom_name(preset, bank);
        if (!ptr) continue;
        const name = mod.UTF8ToString(ptr);
        let bytes;
        try {
            bytes = typeof assets === "function" ? await assets(name) : await defaultRom(name, base, signal, assets === undefined);
        } catch (cause) {
            aborted(signal);
            throw new EmulatorError("BAD_ROM", `Unable to load ${name}`, cause);
        }
        aborted(signal);
        if (!(bytes instanceof Uint8Array) || (bank === 16 ? bytes.length !== ROM_SIZE :
            ![8192, ROM_SIZE].includes(bytes.length)))
            fail("BAD_ROM", `Invalid ROM size: ${name}`);
        pack.set(bytes, bank * ROM_SIZE);
    }
    const ptr = mod._malloc(pack.length);
    if (!ptr) fail("CORE_ERROR", "ROM allocation failed");
    try {
        mod.HEAPU8.set(pack, ptr);
        check(mod._web_create(preset, Number(backend === "wasmjit"), features, ptr, pack.length), "create");
    } finally {
        mod._free(ptr);
    }
    return new Machine(mod, profile, backend, pace, romLayout);
}

class Machine {
    #mod; #profile; #romLayout; #backend; #pace; #state = "paused"; #closing = false;
    #queue = Promise.resolve(); #disposePromise; #timer = null;
    #stateListeners = new Set(); #errorListeners = new Set();
    #frameListeners = new Set(); #lastFrame = 0; #media = [null,null];
    #audioListeners = new Set(); #capturingAudio = false;
    #lastTime = 0; #debt = 0; #stopped = false;
    #wallTime = 0; #wallRemainder = 0; #fastClock = false;

    constructor(mod, profile, backend, pace, romLayout) {
        this.#mod = mod; this.#profile = profile; this.#romLayout = romLayout; this.#backend = backend; this.#pace = pace;
    }
    get profile() { return this.#profile; }
    get romLayout() { return this.#romLayout; }
    get backend() { return this.#backend; }
    get basicDialect() { return this.#profile === "Master" ? "IV" : "II"; }
    get cyclesPerSecond() { return CYCLERATE; }
    get state() { return this.#state; }
    get pace() { return this.#pace; }
    get cycles() { this.#readable(); return this.#cycles(); }
    #cycles() {
        const n = Number(this.#mod._web_cycles());
        if (!Number.isSafeInteger(n)) fail("CORE_ERROR", "Cycle counter overflow");
        return n;
    }
    #live() {
        if (this.#closing || this.#state === "disposed") fail("DISPOSED", "Machine disposed");
        if (this.#state === "faulted") fail("CORE_ERROR", "Machine faulted");
    }
    #readable() {
        this.#live();
        if (this.#state === "busy") fail("BUSY", "Machine is executing an exclusive operation");
    }
    #publish(listeners, value) {
        // The caller cannot interrupt an in-flight C call. Listener failures
        // are isolated from the machine and its other subscribers.
        for (const listener of [...listeners]) {
            if (!listeners.has(listener)) continue;
            try { listener(value); } catch (e) { console.error(e); }
        }
    }
    #setState(value) {
        if (this.#state !== value) {
            this.#state = value;
            if (value !== "faulted" && value !== "disposed") {
                this.#syncClock();
                this.#syncAudio();
            }
            this.#publish(this.#stateListeners, value);
        }
    }
    #fault(error) {
        this.#cancelPump();
        this.#setState("faulted");
        this.#publish(this.#errorListeners, error);
    }
    #operation(fn) {
        const task = this.#queue.then(() => { this.#live(); return fn(); });
        this.#queue = task.catch(() => {});
        return task;
    }
    #paused() {
        if (this.#state !== "paused") fail("BUSY", "Pause the machine first");
    }
    #core(fn) {
        try { return fn(); } catch (cause) {
            if (cause instanceof EmulatorError) throw cause;
            const error = new EmulatorError("CORE_ERROR", "WASM execution failed", cause);
            this.#fault(error);
            throw error;
        }
    }
    #buffer(length, fn) {
        return this.#core(() => {
            const ptr = this.#mod._malloc(Math.max(length, 1));
            if (!ptr) fail("CORE_ERROR", "Allocation failed");
            try { return fn(ptr); } finally { this.#mod._free(ptr); }
        });
    }
    #slice(cycles) {
        return this.#core(() => {
            const start = this.#cycles();
            const result = this.#mod._web_run(cycles);
            if (result < 0) fail("CORE_ERROR", "Slice failed");
            const actual = this.#cycles() - start;
            if (result === 1) this.#stopped = true;
            if (!actual && !this.#stopped) fail("CORE_ERROR", "Slice made no progress");
            return actual;
        });
    }
    #cancelPump() {
        if (this.#timer !== null) {
            if (this.#timer.raf) cancelAnimationFrame(this.#timer.id);
            else clearTimeout(this.#timer.id);
            this.#timer = null;
        }
        this.#debt = 0;
    }
    #schedule() {
        if (this.#closing || this.#state !== "running") return;
        if (typeof requestAnimationFrame === "function") {
            this.#timer = { raf: true, id: requestAnimationFrame(() => this.#pump()) };
        } else {
            this.#timer = { raf: false, id: setTimeout(() => this.#pump(), 16) };
        }
    }
    #syncClock() {
        const fast = this.#pace === "fast" && this.#state === "running";
        if (fast === this.#fastClock) return;
        this.#core(()=>check(this.#mod._web_set_fast_clock(Number(fast)), "setFastClock"));
        this.#fastClock = fast; this.#wallTime = now(); this.#wallRemainder = 0;
    }
    #advanceClock(time) {
        if (!this.#fastClock) return;
        const elapsed = time - this.#wallTime;
        this.#wallTime = time;
        // Never replay a suspended tab's elapsed time; accumulate fractional
        // microseconds so sub-millisecond slices cannot slow MOS TIME.
        if (elapsed > 100) { this.#wallRemainder = 0; return; }
        // Service at most 2 ms of overdue wall time per CPU slice so a
        // 16-25 ms browser frame gap cannot merge multiple MOS IRQs.
        const us = Math.min(50000, Math.max(0, elapsed * 1000) + this.#wallRemainder);
        const whole = Math.min(2000, Math.floor(us));
        this.#wallRemainder = us - whole;
        if (whole) this.#core(()=>check(this.#mod._web_advance_wall_clock(whole), "advanceWallClock"));
    }
    #pump() {
        this.#timer = null;
        if (this.#closing || this.#state !== "running") return;
        try {
            const time = now(), elapsed = time - this.#lastTime;
            if (typeof document !== "undefined" && document.hidden) {
                this.#lastTime=time;this.#debt=0;this.#wallTime=time;this.#wallRemainder=0;
                this.#schedule();return;
            }
            this.#lastTime = time;
            // Drop debt after a background tab/resume. Do not burst-catch-up.
            if (elapsed > 100 || this.#pace !== "realtime") this.#debt = 0;
            else this.#debt = Math.min(200000, this.#debt + elapsed * 2000);
            // Match the original browser harness's Fast mode work budget.
            const until = time + (this.#pace === "fast" ? 12 : 10);
            while (!this.#stopped && now() < until) {
                this.#advanceClock(now());
                const budget = this.#pace !== "realtime" ? SLICE :
                    Math.min(SLICE, Math.floor(this.#debt));
                if (budget < 1000) break;
                const actual = this.#slice(budget);
                if (this.#pace === "realtime") this.#debt -= actual;
            }
            this.#publishFrame();
            this.#publishAudio();
            if (this.#stopped) { this.#setState("paused"); return; }
            this.#schedule();
        } catch (error) {
            if (this.#state !== "faulted") this.#fault(error);
        }
    }
    start() {
        return this.#operation(() => {
            if (this.#state === "running") return;
            this.#paused();
            if (this.#stopped) fail("STOPPED", "Reset before restarting a stopped CPU");
            this.#lastTime = now(); this.#debt = 0;
            this.#setState("running"); this.#schedule();
        });
    }
    pause() {
        return this.#operation(() => {
            this.#cancelPump();
            this.#core(() => this.#mod._web_release_keys());
            this.#setState("paused");
        });
    }
    setPace(pace) {
        return this.#operation(() => {
            this.#pace = paceValue(pace);
            this.#syncClock();
            this.#syncAudio();
            this.#lastTime = now(); this.#debt = 0;
        });
    }
    reset(options = {}) {
        return this.#operation(() => {
            const kind = options.kind ?? "power-on";
            if (!["power-on", "break"].includes(kind)) fail("INVALID_ARGUMENT", "Unknown reset kind");
            if (options.autoboot && (kind !== "power-on" || !this.#media[0]))
                fail("BAD_MEDIA","Autoboot requires a mounted drive 0 SSD and power-on reset");
            this.#cancelPump();
            this.#setState("busy");
            try {
                this.#core(() => check(options.autoboot ? this.#mod._web_reset_autoboot() : this.#mod._web_reset(Number(kind === "power-on")), "reset"));
                this.#stopped = false;
            } finally {
                if (this.#state !== "faulted") this.#setState("paused");
            }
        });
    }
    async #basicBoot(maxCycles, signal) {
        this.#core(() => check(this.#mod._web_reset(1), "BASIC reset"));
        this.#stopped = false;
        let yieldAt = now() + 10;
        while (true) {
            if (this.#closing) fail("ABORTED", "Machine disposed during BASIC boot");
            aborted(signal);
            if (this.#core(() => this.#mod._web_basic_ready()) === 1) {
                const zp = this.#read(0, 0x19);
                return { page: zp[0x18] << 8, top: zp[0x12] | zp[0x13] << 8,
                    himem: zp[6] | zp[7] << 8, bootCycles: this.#cycles() };
            }
            const left = maxCycles - this.#cycles();
            if (left <= 0 || this.#stopped)
                fail("BASIC_NOT_READY", "BASIC did not reach an empty input prompt within the cycle budget");
            this.#slice(Math.min(left, 10000));
            if (now() >= yieldAt) { await yieldHost(); yieldAt = now() + 10; }
        }
    }
    #basicOperation(data, { maxCycles = 10000000, signal, start = true } = {}) {
        return this.#operation(async () => {
            integer(maxCycles, 1, Number.MAX_SAFE_INTEGER - 16, "BASIC boot cycle budget");
            if (typeof start !== "boolean") fail("INVALID_ARGUMENT", "start must be boolean");
            aborted(signal);
            if (!this.#core(() => this.#mod._web_basic_supported()))
                fail("UNSUPPORTED", "BASIC fast path requires recognised profile ROMs");
            this.#cancelPump();
            this.#setState("busy");
            try {
                // A listener may cancel/dispose when entering busy.
                aborted(signal);
                if (this.#closing) fail("ABORTED", "Machine disposed during BASIC boot");
                const result = await this.#basicBoot(maxCycles, signal);
                aborted(signal);
                if (this.#closing) fail("ABORTED", "Machine disposed during BASIC boot");
                if (data) {
                    const status = this.#buffer(data.length, ptr => {
                        this.#mod.HEAPU8.set(data, ptr);
                        return this.#mod._web_basic_install(ptr, data.length);
                    });
                    if (status === -3) fail("PROGRAM_TOO_LARGE", "Program and workspace do not fit below HIMEM");
                    if (status === -2) fail("INVALID_PROGRAM", "Invalid BASIC line records");
                    if (status !== 0) fail("BASIC_NOT_READY", "BASIC prompt or MOS keyboard buffer not ready");
                    result.top = result.page + data.length;
                }
                if (data && start) {
                    this.#lastTime = now(); this.#debt = 0;
                    this.#setState("running"); this.#schedule();
                }
                return result;
            } finally {
                if (this.#state === "busy" && !this.#closing) this.#setState("paused");
                if (!this.#closing && this.#state !== "faulted") this.#publishFrame();
            }
        });
    }
    bootBasic(options) { return this.#basicOperation(null, options); }
    async runBasic(program, options) {
        const data = basicBytes(program, this.basicDialect);
        return this.#basicOperation(data, options);
    }
    // Restore only what the legacy format actually contains, after a
    // clean boot supplies otherwise missing peripheral state. No RUN.
    async restoreLegacySnapshot(state, {signal, start = true} = {}) {
        const decoded = decodeLegacySnapshot(state);
        if (decoded.profile!==this.#profile || decoded.romLayout!==this.#romLayout)
            fail("UNSUPPORTED","Snapshot ROM layout does not match machine");
        if (typeof start !== "boolean") fail("INVALID_ARGUMENT","Invalid start option");
        return this.#operation(async()=>{
            aborted(signal);
            if (this.#media.some(Boolean)) fail("UNSUPPORTED","Eject media before restoring a legacy snapshot");
            if (!this.#core(()=>this.#mod._web_basic_supported()))
                fail("UNSUPPORTED","Legacy restore requires recognised ROMs");
            this.#cancelPump();
            this.#setState("busy");
            try {
                aborted(signal);
                await this.#basicBoot(10000000,signal);
                aborted(signal);
                if (this.#closing) fail("ABORTED","Machine disposed during legacy restore");
                this.#buffer(decoded.bytes.length,ptr=>{
                    this.#mod.HEAPU8.set(decoded.bytes,ptr);
                    check(this.#mod._web_restore_legacy(ptr,decoded.bytes.length),"legacy restore");
                });
                this.#stopped=false;
                if (start) {
                    this.#lastTime=now(); this.#debt=0;
                    this.#setState("running"); this.#schedule();
                }
                return {page:decoded.page,partial:true};
            } finally {
                if (this.#state==="busy" && !this.#closing) this.#setState("paused");
            }
        });
    }
    runCycles(cycles, { signal } = {}) {
        return this.#operation(async () => {
            this.#paused();
            integer(cycles, 1, Number.MAX_SAFE_INTEGER - this.#cycles() - 16, "cycle count");
            aborted(signal);
            const start = this.#cycles();
            this.#setState("busy");
            try {
                let yieldAt = now() + 10;
                while (!this.#stopped) {
                    if (this.#closing) fail("ABORTED", "Machine disposed during run");
                    aborted(signal);
                    const left = cycles - (this.#cycles() - start);
                    if (left <= 0) break;
                    this.#slice(Math.min(left, SLICE));
                    if (now() >= yieldAt) { await yieldHost(); yieldAt = now() + 10; }
                }
                const end = this.#cycles();
                return { cyclesExecuted: end - start, cycles: end, reason: this.#stopped ? "stopped" : "budget" };
            } finally {
                if (this.#state !== "faulted" && !this.#closing) { this.#setState("paused"); this.#publishFrame(); }
            }
        });
    }
    peek(address, view) { return this.readMemory(address, 1, view)[0]; }
    readMemory(address, length, view) {
        this.#readable(); range(address, length);
        const code = viewNumber(view, this.#profile);
        if (!code) return this.#read(address, length);
        return this.#buffer(length, ptr => {
            check(this.#mod._web_read_view(code, address, length, ptr), "readMemory");
            return this.#mod.HEAPU8.slice(ptr, ptr + length);
        });
    }
    #read(address, length) {
        return this.#buffer(length, ptr => {
            check(this.#mod._web_read(address, length, ptr), "readMemory");
            return this.#mod.HEAPU8.slice(ptr, ptr + length);
        });
    }
    getVideoState() {
        this.#readable();
        return this.#buffer(39, ptr => {
            check(this.#mod._web_video_state(ptr), "video state");
            const bytes = this.#mod.HEAPU8.slice(ptr, ptr+39);
            const crtc=bytes.slice(0,18), wrap=bytes[18]|bytes[19]<<8;
            const romsel=bytes[20],acccon=bytes[21],ulaControl=bytes[22];
            const start=(crtc[12]<<8|crtc[13])&0x3fff;
            const teletext=!!(start&0x2000);
            return {crtc,palette:bytes.slice(23),wrap,romsel,acccon,ulaControl,start,teletext,shadow:this.#profile==="Master"&&!!(acccon&1)};
        });
    }
    memoryBanks() {
        this.#readable();
        const result=[];
        for(let bank=this.#profile==="Master"?0:12;bank<16;bank++){
            const ptr=this.#mod._web_rom_name(profileId(this.#profile,this.#romLayout),bank);
            const rom=ptr?this.#mod.UTF8ToString(ptr):null;
            const kind=rom?"rom":this.#profile==="Master"&&bank>=4&&bank<=7?"ram":"empty";
            result.push({bank,kind,rom});
        }
        return result;
    }
    bankPagedBy(value) {
        this.#readable();integer(value,0,255,"ROMSEL");
        return this.#profile==="Master"?value&15:12+(value&3);
    }
    captureScreen() {
        const state=this.getVideoState();
        const size=state.teletext?0x400:state.wrap;
        if (![0x400,0x2000,0x2800,0x4000,0x5000].includes(size))
            fail("UNSUPPORTED","Screen memory is not configured");
        return this.#buffer(size,ptr=>{
            if(this.#mod._web_screen_read(ptr,size)!==size)fail("CORE_ERROR","Screen capture failed");
            return {base:0x8000-size,bytes:this.#mod.HEAPU8.slice(ptr,ptr+size)};
        });
    }
    writeMemory(address, bytes) {
        if (!(bytes instanceof Uint8Array)) return Promise.reject(new EmulatorError("INVALID_ARGUMENT", "Expected Uint8Array"));
        try { range(address, bytes.length); }
        catch (error) { return Promise.reject(error); }
        if (address + bytes.length > 0x8000)
            return Promise.reject(new EmulatorError("UNSUPPORTED", "Only main RAM may be written"));
        const data = bytes.slice();
        return this.#operation(() => {
            this.#paused();
            range(address, data.length);
            if (address + data.length > 0x8000) fail("UNSUPPORTED", "Only main RAM may be written");
            this.#buffer(data.length, ptr => {
                this.#mod.HEAPU8.set(data, ptr);
                if (this.#mod._web_write(address, data.length, ptr) !== 0)
                    fail("UNSUPPORTED", "Address does not map to main RAM");
            });
        });
    }
    registers() {
        this.#readable();
        return this.#buffer(7, ptr => {
            check(this.#mod._web_registers(ptr), "registers");
            const [a,x,y,s,p,lo,hi] = this.#mod.HEAPU8.slice(ptr, ptr+7);
            return { a,x,y,s,p,pc: lo | hi << 8 };
        });
    }
    keyDown(key) { this.#key(key, true); }
    keyUp(key) { this.#key(key, false); }
    #key(key, down) {
        this.#readable();
        if (!Object.hasOwn(KEYS,key)) fail("INVALID_ARGUMENT",`Unknown BBC key: ${key}`);
        this.#core(() => check(this.#mod._web_key(KEYS[key],Number(down)),"key transition"));
    }
    releaseKeys() {
        this.#live();
        // Safe at any JS slice boundary, including a yielded boot/run.
        this.#core(() => this.#mod._web_release_keys());
    }
    async mountDisc(drive, bytes, {name = "disc.ssd", writeProtected = true} = {}) {
        driveNumber(drive);
        if (!(bytes instanceof Uint8Array) || bytes.length < 512 || bytes.length > SSD_MAX || bytes.length % 256)
            fail("BAD_MEDIA","Expected a sector-aligned SSD image (512–204800 bytes)");
        if (typeof name !== "string" || typeof writeProtected !== "boolean")
            fail("INVALID_ARGUMENT","Invalid disc metadata");
        const data = new Uint8Array(bytes);
        return this.#operation(() => {
            this.#paused();
            this.#buffer(data.length,ptr=>{
                this.#mod.HEAPU8.set(data,ptr);
                mediaStatus(this.#mod._web_mount_ssd(drive,ptr,data.length,Number(writeProtected)));
            });
            this.#media[drive] = {name,writeProtected};
        });
    }
    ejectDisc(drive) {
        return this.#operation(()=>{
            driveNumber(drive); this.#paused();
            this.#core(()=>mediaStatus(this.#mod._web_eject_ssd(drive)));
            this.#media[drive] = null;
        });
    }
    exportDisc(drive) {
        return this.#operation(()=>{
            driveNumber(drive); this.#paused();
            const len = this.#core(()=>this.#mod._web_disc_size(drive));
            if (len < 0) mediaStatus(len);
            return this.#buffer(len,ptr=>{
                mediaStatus(this.#mod._web_export_ssd(drive,ptr,len));
                return this.#mod.HEAPU8.slice(ptr,ptr+len);
            });
        });
    }
    driveStatus(drive) {
        this.#readable(); driveNumber(drive);
        return { mounted: !!this.#media[drive], ...this.#media[drive],
            spinning: this.#core(()=>!!this.#mod._web_drive_spinning(drive)) };
    }
    #frame() {
        return this.#core(()=>{
            const sequence=this.#mod._web_frame_sequence();
            if (!sequence) return null;
            const width=this.#mod._web_frame_width(), height=this.#mod._web_frame_height();
            const ptr=this.#mod._web_frame_data();
            return {sequence,cycles:Number(this.#mod._web_frame_cycles()),width,height,
                rgba:new Uint8ClampedArray(this.#mod.HEAPU8.subarray(ptr,ptr+width*height*4))};
        });
    }
    getFrame() { this.#readable(); return this.#frame(); }
    #publishFrame() {
        if (!this.#frameListeners.size || this.#closing) return;
        const seq=this.#core(()=>this.#mod._web_frame_sequence());
        if (!seq || seq===this.#lastFrame) return;
        const frame=this.#frame();
        this.#lastFrame=seq;
        this.#publish(this.#frameListeners,frame);
    }
    onFrame(listener) {
        this.#readable();
        const first=!this.#frameListeners.size;
        const unsubscribe=this.#subscribe(this.#frameListeners,listener);
        if(first) {
            try {this.#core(()=>check(this.#mod._web_display(1),"enable display"));}
            catch(e) {unsubscribe();throw e;}
        }
        return ()=>{
            unsubscribe();
            if (!this.#frameListeners.size && !this.#closing && this.#state!=="faulted") {
                this.#core(()=>check(this.#mod._web_display(0),"disable display"));
            }
        };
    }
    #syncAudio() {
        const enable=!!(this.#audioListeners.size && this.#state==="running" && this.#pace==="realtime" && !this.#closing);
        if(enable===this.#capturingAudio)return;
        // Set before making the core call so a fault cannot recurse.
        this.#capturingAudio=enable;
        this.#core(()=>check(this.#mod._web_audio_capture(Number(enable)),"audio capture"));
    }
    #publishAudio() {
        if(!this.#capturingAudio || this.#closing)return;
        const samples=this.#buffer(8192*2,ptr=>{
            const count=this.#mod._web_audio_read(ptr,8192);
            return new Int16Array(this.#mod.HEAPU8.slice(ptr,ptr+count*2).buffer);
        });
        if(samples.length)this.#publish(this.#audioListeners,{sampleRate:44100,samples});
    }
    onAudio(listener) {
        this.#readable();
        const unsubscribe=this.#subscribe(this.#audioListeners,listener);
        try{this.#syncAudio();}catch(e){unsubscribe();throw e;}
        return ()=>{
            unsubscribe();
            if(!this.#closing&&this.#state!=="faulted")this.#syncAudio();
        };
    }
    #subscribe(set, listener) {
        this.#live();
        if (typeof listener !== "function") fail("INVALID_ARGUMENT", "Expected listener");
        set.add(listener); return () => set.delete(listener);
    }
    onState(listener) { return this.#subscribe(this.#stateListeners, listener); }
    onError(listener) { return this.#subscribe(this.#errorListeners, listener); }
    dispose() {
        if (this.#disposePromise) return this.#disposePromise;
        this.#closing = true;
        this.#cancelPump();
        this.#disposePromise = this.#queue.then(() => {
            try {
                // A trapped/aborted module is not safe to call into again.
                if (this.#state !== "faulted") this.#mod._web_destroy();
            } finally {
                this.#mod = null;
                this.#setState("disposed");
                this.#stateListeners.clear(); this.#errorListeners.clear(); this.#frameListeners.clear(); this.#audioListeners.clear();
            }
        });
        return this.#disposePromise;
    }
}
