import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createEmulator } from "./dist-api/emulator.mjs";
import createModule from "./dist-api/beebjit.mjs";

const profiles = ["B", "B-no-GXR", "Master"];
const opts = ["regions","bridge","prefix","rom-epoch"];
const code = expected => e => e.code === expected;
const word = (m,a) => m.peek(a) | m.peek(a+1)<<8;
function line(n,...parts) {
    const body = parts.flatMap(p => typeof p === "string" ? [...Buffer.from(p,"latin1")] : [p]);
    assert(body.length <= 251);
    return [13,n>>8,n&255,body.length+4,...body];
}
const file = (...lines) => Uint8Array.of(...lines.flat(),13,255);
const fixture = value => file(
    line(10,"A%="+value),
    line(20,0xf2,"store"),
    line(30,0xf1,'"API BASIC OK"'),
    line(40,0xe0),
    line(50,0xdd,0xf2,"store"),
    line(60,"?&3000=A%"),
    line(70,0xe1)
);
const graphics = file(line(10,0xeb,"2"),line(20,0xec,"640,512"),line(30,0xf0,"149,840,512"),line(40,"?&2000=42"));
const fits = file(line(1,"?&7000=61"),...Array.from({length:75},(_,i)=>line(i+2,0xf4,"X".repeat(250))));
const assembler = file(line(10,"P%=&2200:[LDA #42:STA &3000:RTS:]:",0xd6,"&2200"));
const timeString = file(line(10,"?&3000=",0xa9,"(",0x91,"$)"));
const large = file(...Array.from({length:118},(_,i)=>line(i+1,0xf4,"X".repeat(250))));
const snapshot = m => ({cycles:m.cycles,regs:m.registers(),ram:m.readMemory(0,0x8000)});
for(const profile of profiles) {
    const machines = await Promise.all(["interp","wasmjit"].map(backend=>createEmulator({profile,backend,optimizations:backend==="wasmjit"?opts:[]})));
    try {
        const boots = await Promise.all(machines.map(m=>m.bootBasic()));
        assert.deepEqual(...boots);
        const boot=boots[0];
        assert.equal(boot.page,{"B":0x1c00,"B-no-GXR":0x1900,"Master":0xe00}[profile]);
        assert.equal(boot.top,boot.page+2);
        assert.equal(boot.himem,0x7c00);
        assert(boot.bootCycles<2000000);
        const latency=[];
        for(const value of [42,73,19]){
            for(const m of machines){
                const bytes=fixture(value);
                const data={bytes,dialect:m.basicDialect};
                const began=performance.now();
                const request=m.runBasic(data,{start:false});
                bytes.fill(0); // input must be copied before first await
                const result=await request;
                const installMs=performance.now()-began;
                assert.deepEqual(result,{...boot,top:boot.page+fixture(value).length});
                assert.equal(m.state,"paused");
                assert.deepEqual(m.readMemory(boot.page,fixture(value).length),fixture(value));
                for(const ptr of [0,2,0x12]) assert.equal(word(m,ptr),result.top);
                const rd=m.peek(profile==="Master"?0x2d7:0x2d8);
                const wr=m.peek(profile==="Master"?0x2e0:0x2e1);
                assert.equal((wr-rd)&31,4);
                assert.equal(String.fromCharCode(...Array.from({length:4},(_,i)=>m.peek(0x3e0+((rd+i)&31)))),"RUN\r");
                assert.notEqual(m.peek(0x3000),value);
                await m.runCycles(300000);
                assert.equal(m.peek(0x3000),value);
                assert(Buffer.from(m.readMemory(0x7c00,0x400)).includes("API BASIC OK"));
                latency.push(`${m.backend} ${installMs.toFixed(1)}ms`);
            }
            assert.deepEqual(snapshot(machines[0]),snapshot(machines[1]));
        }
        for(const m of machines){
            const old=snapshot(m);
            for(const bytes of [Uint8Array.of(),Uint8Array.of(13,255,0),Uint8Array.of(13,0,1,3,13,255),
                file(line(20,"X"),line(10,"Y")),file(line(10,13)),Uint8Array.of(13,0,1,8,0,13,255)])
                await assert.rejects(m.runBasic({bytes,dialect:m.basicDialect}),code("INVALID_PROGRAM"));
            await assert.rejects(m.runBasic({bytes:fixture(1),dialect:m.basicDialect==="II"?"IV":"II"}),code("INVALID_PROGRAM"));
            assert.deepEqual(snapshot(m),old);
            await assert.rejects(m.runBasic({bytes:large,dialect:m.basicDialect}),code("PROGRAM_TOO_LARGE"));
            assert.equal(m.state,"paused");
            assert.deepEqual(m.readMemory(boot.page,2),Uint8Array.of(13,255));
            assert.equal(word(m,0x12),boot.page+2);
            await assert.rejects(m.bootBasic({maxCycles:1}),code("BASIC_NOT_READY"));
            assert.equal(m.state,"paused");
            const ac=new AbortController();ac.abort();
            const before=snapshot(m);
            await assert.rejects(m.bootBasic({signal:ac.signal}),code("ABORTED"));
            assert.deepEqual(snapshot(m),before);
            await m.runBasic({bytes:fits,dialect:m.basicDialect},{start:false});
            assert.deepEqual(m.readMemory(boot.page,fits.length),fits);
            await m.runCycles(1000000);
            assert.equal(m.peek(0x7000),61);
            await m.runBasic({bytes:assembler,dialect:m.basicDialect},{start:false});
            await m.runCycles(300000);
            assert.equal(m.peek(0x3000),42);
            assert.deepEqual(m.readMemory(0x2200,6),Uint8Array.of(0xa9,42,0x8d,0,0x30,0x60));
            await m.runBasic({bytes:timeString,dialect:m.basicDialect},{start:false});
            await m.runCycles(300000);
            if(profile==="Master") assert.equal(m.peek(0x3000),24);
            else assert(Buffer.from(m.readMemory(0x7c00,0x400)).includes("Missing )"));
            for(let i=0;i<20;i++){
                await m.runBasic({bytes:fixture(100+i),dialect:m.basicDialect},{start:false});
                await m.runCycles(300000);
                assert.equal(m.peek(0x3000),100+i);
            }
            await m.runBasic({bytes:file(line(10,"?&3000=A%")),dialect:m.basicDialect},{start:false});
            await m.runCycles(300000);
            assert.equal(m.peek(0x3000),0,"previous run's A% must not survive");
            await m.runBasic({bytes:graphics,dialect:m.basicDialect},{start:false});
            await m.runCycles(4000000);
            assert.equal(m.peek(0x2000),42);
            const pixels=m.readMemory(0x3000,0x5000).filter(x=>x!==0).length;
            assert.equal(pixels,{"B":226,"B-no-GXR":10,"Master":222}[profile]);
        }
        assert.deepEqual(snapshot(machines[0]),snapshot(machines[1]));
        // Default starts; a following Run cancels the old pump and resets.
        const m=machines[1];
        await m.runBasic({bytes:fixture(5),dialect:m.basicDialect});
        assert.equal(m.state,"running");
        await m.runBasic({bytes:fixture(6),dialect:m.basicDialect},{start:false});
        assert.equal(m.state,"paused");
        await m.runCycles(300000);
        assert.equal(m.peek(0x3000),6);
        console.log(`PASS ${profile}: PAGE=&${boot.page.toString(16)}, ${boot.bootCycles} boot cycles, actual BASIC/PROC/PRINT, assembler, TIME$, re-run/variable reset, graphics, invalid input, parity; ${latency.join(", ")}`);
    } finally {await Promise.all(machines.map(m=>m.dispose()));}
}

// Raw ABI checks: queue wrap, full/invalid/nonempty ring and malformed data
// must never mutate program bytes or workspace; verify actual RUN after wrap.
const mod=await createModule();
let ptr=mod._malloc(17*0x4000), buf=mod._malloc(512);
const write=(a,bytes)=>{mod.HEAPU8.set(bytes,buf);assert.equal(mod._web_write(a,bytes.length,buf),0);};
const read=(a,n)=>{assert.equal(mod._web_read(a,n,buf),0);return mod.HEAPU8.slice(buf,buf+n);};
for(let profile=0;profile<3;profile++){
    const pack=new Uint8Array(17*0x4000);
    for(let bank=0;bank<17;bank++){
        const name=mod._web_rom_name(profile,bank);
        if(name)pack.set(await readFile(new URL("./dist-api/"+mod.UTF8ToString(name),import.meta.url)),bank*0x4000);
    }
    mod.HEAPU8.set(pack,ptr);assert.equal(mod._web_create(profile,1,15,ptr,pack.length),0);
    try {
        for(let i=0;i<1000&&!mod._web_basic_ready();i++) assert.equal(mod._web_run(10000),0);
        assert.equal(mod._web_basic_ready(),1);
        const page=read(0x18,1)[0]<<8, rd=profile===2?0x2d7:0x2d8, wr=profile===2?0x2e0:0x2e1;
        const program=fixture(88);
        for(const [r,w,status] of [[0xe0,0xff,-4],[0xe0,0xe1,-1],[0x10,0x10,-4]]){
            write(rd,[r]);write(wr,[w]);
            const saved=[read(page,program.length),read(0,0x19),read(0x3e0,32)];
            mod.HEAPU8.set(program,buf);
            assert.equal(mod._web_basic_install(buf,program.length),status);
            assert.deepEqual([read(page,program.length),read(0,0x19),read(0x3e0,32)],saved);
            assert.deepEqual(read(wr,1),Uint8Array.of(w));
        }
        write(rd,[0xfe]);write(wr,[0xfe]);
        mod.HEAPU8.set([13,255,0],buf);
        assert.equal(mod._web_basic_install(buf,3),-2);
        mod.HEAPU8.set(program,buf);
        assert.equal(mod._web_basic_install(buf,program.length),0);
        assert.deepEqual(read(0x3fe,2),Uint8Array.of(82,85));
        assert.deepEqual(read(0x3e0,2),Uint8Array.of(78,13));
        assert.equal(read(wr,1)[0],0xe2);
        assert.equal(mod._web_run(300000),0);
        assert.equal(read(0x3000,1)[0],88);
    } finally {mod._web_destroy();}
}
mod._free(ptr);mod._free(buf);
console.log("PASS raw ABI atomic rejection and wrapped RUN, all profiles");

const custom=await createEmulator({profile:"B-no-GXR",assets:async name=>{
    const bytes=await readFile(new URL("./dist-api/"+name,import.meta.url));
    if(name==="roms/basic.rom")bytes[0]^=1;
    return bytes;
}});
try{
    await assert.rejects(custom.bootBasic(),code("UNSUPPORTED"));
    assert.equal(custom.cycles,0);
} finally {await custom.dispose();}

const cancellation=await createEmulator({profile:"Master",backend:"wasmjit",optimizations:opts});
try{
    const ac=new AbortController();
    const unsubscribe=cancellation.onState(state=>{if(state==="busy") ac.abort();});
    await assert.rejects(cancellation.bootBasic({signal:ac.signal}),code("ABORTED"));
    unsubscribe();
    const boot=await cancellation.bootBasic();
    assert.equal(boot.page,0xe00);
    cancellation.onState(state=>{if(state==="busy") void cancellation.dispose();});
    await assert.rejects(cancellation.bootBasic(),code("ABORTED"));
    await cancellation.dispose();
    assert.equal(cancellation.state,"disposed");
} finally {await cancellation.dispose();}
console.log("PASS unsupported ROM, cancellation and disposal");
