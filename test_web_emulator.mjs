import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createEmulator } from "./dist-api/emulator.mjs";
import createModule from "./dist-api/beebjit.mjs";

const presets = ["B", "B-no-GXR", "Master"];
const optimizations = ["regions", "bridge", "prefix", "rom-epoch"];
const code = expected => error => error.code === expected;
const snapshot = m => ({
    cycles: m.cycles, registers: m.registers(),
    low: m.readMemory(0, 0xfc00), high: m.readMemory(0xff00, 0x100)
});

for (const profile of presets) {
    const reference = await createEmulator({ profile });
    const jit = await createEmulator({ profile, backend: "wasmjit", optimizations });
    try {
        assert.equal(reference.cycles, 0);
        assert.equal(reference.state, "paused");
        const before = reference.registers();
        assert.deepEqual(jit.registers(), before);
        for (const cycles of [1, 9, 999, 725000, 1600000, 40000]) {
            const a = await reference.runCycles(cycles);
            const b = await jit.runCycles(cycles);
            assert.deepEqual(a, b, profile);
            assert(a.cyclesExecuted >= cycles && a.cyclesExecuted <= cycles + 8);
            assert.deepEqual(snapshot(reference), snapshot(jit), profile);
        }
        const oldByte = jit.peek(0x2100);
        await reference.writeMemory(0x2100, Uint8Array.of(1,2,3));
        assert.equal(jit.peek(0x2100), oldByte); // independent module memory
        const copy = reference.readMemory(0x2100, 3);
        copy[0] = 8;
        assert.equal(reference.peek(0x2100), 1);
        assert.throws(() => reference.peek(0x10000), code("INVALID_ARGUMENT"));
        assert.throws(() => reference.readMemory(0xfbff, 2), code("UNSUPPORTED"));
        if(profile==="Master") assert.equal(reference.readMemory(0x3000, 1, {kind:"shadow"}).length,1);
        else assert.throws(() => reference.readMemory(0x3000, 1, {kind:"shadow"}), code("UNSUPPORTED"));
        await assert.rejects(reference.writeMemory(0x7fff, Uint8Array.of(1,2)), code("UNSUPPORTED"));
        await assert.rejects(reference.runCycles(0), code("INVALID_ARGUMENT"));
        await assert.rejects(reference.runCycles(1.5), code("INVALID_ARGUMENT"));
        const held = reference.cycles;
        await reference.reset({kind: "break"});
        assert.equal(reference.cycles, held);
        assert.equal(reference.peek(0x2100), 1);
        for (const machine of [reference, jit]) {
            await machine.reset();
            assert.equal(machine.cycles, 0);
            assert.deepEqual(machine.registers(), before);
            assert.equal(machine.peek(0x2100), 255);
            await machine.runCycles(1600000);
        }
        assert.deepEqual(snapshot(reference), snapshot(jit), profile);
        assert.equal(reference.peek(0x18), {"B":0x1c,"B-no-GXR":0x19,"Master":0x0e}[profile]);
        console.log(`PASS ${profile}: interpreter/JIT slice parity, isolation, BREAK and power reset, PAGE=&${(reference.peek(0x18)<<8).toString(16)}`);
    } finally {
        await reference.dispose();
        await jit.dispose();
    }
    assert.equal(reference.state, "disposed");
    assert.throws(() => reference.peek(0), code("DISPOSED"));
    await assert.rejects(reference.start(), code("DISPOSED"));
    await reference.dispose();
}

const machine = await createEmulator({profile:"B",backend:"wasmjit",optimizations});
try {
    const states = [];
    const unsubscribe = machine.onState(state => states.push(state));
    await machine.start();
    await delay(75);
    assert.equal(machine.state,"running");
    assert(machine.cycles > 0);
    await assert.rejects(machine.runCycles(100), code("BUSY"));
    await assert.rejects(machine.writeMemory(0x2000, Uint8Array.of(2)), code("BUSY"));
    await machine.pause();
    const cycles = machine.cycles;
    await delay(40);
    assert.equal(machine.cycles, cycles);
    await machine.setPace("turbo-accurate");
    await machine.start();
    await delay(40);
    await machine.pause();
    assert(machine.cycles > cycles);
    assert(states.includes("running") && states.includes("paused"));
    unsubscribe();
    await machine.setPace("fast");
    assert.equal(machine.pace,"fast");

    await machine.reset();
    const controller = new AbortController();
    const running = machine.runCycles(10000000000, {signal:controller.signal});
    setTimeout(() => controller.abort(), 25);
    await assert.rejects(running, code("ABORTED"));
    assert.equal(machine.state, "paused");
    const request = machine.runCycles(10000000000);
    setTimeout(() => void machine.dispose(), 25);
    await assert.rejects(request, code("ABORTED"));
} finally { await machine.dispose(); }
console.log("PASS pacing, pause, cancellation, disposal during execution");

await assert.rejects(createEmulator({profile:"bogus"}), code("INVALID_ARGUMENT"));
await assert.rejects(createEmulator({profile:"B",backend:"interp",optimizations:["regions"]}), code("INVALID_ARGUMENT"));
await assert.rejects(createEmulator({profile:"B",assets:async () => new Uint8Array(13)}), code("BAD_ROM"));
const ac = new AbortController(); ac.abort();
await assert.rejects(createEmulator({profile:"B",signal:ac.signal}), code("ABORTED"));
console.log("PASS invalid configuration/ROM/cancellation");

// Hot executable RAM patched by the public write path. Use a synthetic
// reset vector into low RAM so neither BASIC nor the CLI can mask a stale
// compiled block.
for (const backend of ["interp", "wasmjit"]) {
    const os = new Uint8Array(0x4000);
    os[0x3ffc] = 0x00; os[0x3ffd] = 0x20;
    const m = await createEmulator({
        profile: "B-no-GXR", backend,
        optimizations: backend === "wasmjit" ? optimizations : [],
        assets: name => name === "roms/os12.rom" ? Promise.resolve(os) :
            readFile(new URL("./dist-api/"+name, import.meta.url))
    });
    try {
        await m.writeMemory(0x2000, Uint8Array.of(0xa9,1,0x8d,0,0x22,0x4c,0,0x20));
        await m.runCycles(100000);
        assert.equal(m.peek(0x2200),1);
        await m.writeMemory(0x2001, Uint8Array.of(2));
        await m.runCycles(100000);
        assert.equal(m.peek(0x2200),2);
    } finally { await m.dispose(); }
}
console.log("PASS host patch to hot executable RAM");

// Reuse a single raw module repeatedly: this explicitly exercises C/JIT
// resource cleanup instead of depending on garbage collection of instances.
const mod = await createModule();
const romSize = 0x4000;
const packSize = 17 * romSize;
const ptr = mod._malloc(packSize);
const initial = mod._web_allocated_bytes();
let afterWarmup;
const allocatorSamples = [];
try {
    for (let i = 0; i < 24; i++) {
        const preset = i % 3;
        const pack = new Uint8Array(packSize);
        for (let bank=0; bank<17; bank++) {
            const name=mod._web_rom_name(preset,bank);
            if (name) pack.set(await readFile(new URL("./dist-api/"+mod.UTF8ToString(name),import.meta.url)),bank*romSize);
        }
        mod.HEAPU8.set(pack,ptr);
        assert.equal(mod._web_create(preset,1,15,ptr,packSize),0);
        assert.equal(mod._web_create(preset,1,15,ptr,packSize),-1);
        if (i === 0) {
            const size = mod.HEAPU8.byteLength;
            const big = mod._malloc(size);
            assert(big && mod.HEAPU8.byteLength > size, "force memory growth");
            mod.HEAPU8[big] = 123;
            mod._free(big);
        }
        for (let j=0; j<40; j++) assert.equal(mod._web_run(40000),0);
        assert(mod._web_jit_cycles() > 0n, "JIT must actually execute generated code");
        // Repeated hard resets while keeping the same allocated machine.
        for (let j=0; j<5; j++) {
            assert.equal(mod._web_reset(1),0);
            assert.equal(mod._web_cycles(),0n);
            assert.equal(mod._web_run(40000),0);
        }
        mod._web_destroy();
        mod._web_destroy();
        const used=mod._web_allocated_bytes();
        allocatorSamples.push(used);
        if(i===5) afterWarmup=used;
        if(i>=6) assert(used <= afterWarmup + 32768, `retained allocations: ${used} vs warmup ${afterWarmup}`);
    }
} finally { mod._web_destroy(); mod._free(ptr); }
console.log("PASS 24 same-module create/destroy cycles, 120 resets, actual JIT execution");
console.log("Allocator bytes: initial", initial, "post-warmup", afterWarmup,
    "last", allocatorSamples.at(-1), "peak after dispose", Math.max(...allocatorSamples));
