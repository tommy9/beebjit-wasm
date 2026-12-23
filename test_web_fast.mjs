// Regression: interactive fast clocks MOS time at wall speed, but the CPU
// remains uncapped. Accurate finite execution is independent of the pace.
import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";
import {createEmulator} from "./dist-api/emulator.mjs";
const opts=["regions","bridge","prefix","rom-epoch"];
// 10 REPEAT:!&3000=TIME:UNTIL FALSE
const clockProgram=Uint8Array.of(13,0,10,17,0xf5,58,33,38,51,48,48,48,61,0x91,58,0xfd,0xa3,13,255);
const clock=m=>new DataView(m.readMemory(0x3000,4).buffer).getUint32(0,true);
const screen=m=>Buffer.from(m.readMemory(0x7c00,1024)).toString("latin1");
for(const profile of ["B","B-no-GXR","Master"]){
    for(const backend of ["interp","wasmjit"]){
        const m=await createEmulator({profile,backend,pace:"fast",optimizations:backend==="wasmjit"?opts:[]});
        try{
            let frames=0;
            const off=m.onFrame(()=>frames++);
            await m.bootBasic();
            await m.start();await delay(80);
            // Short repeated physical taps must each produce exactly one character.
            for(const key of "AABBCC"){
                m.keyDown(key);await delay(45);m.keyUp(key);await delay(45);
            }
            assert(screen(m).includes(">AABBCC"),profile+" "+backend+" "+screen(m));
            assert(!screen(m).includes("AAA")&&!screen(m).includes("BBB")&&!screen(m).includes("CCC"));
            const frameCount=frames;
            await m.runBasic({bytes:clockProgram,dialect:m.basicDialect});
            await delay(100);
            const started=performance.now(),startTime=clock(m),startCycles=m.cycles;
            await delay(500);
            const dt=performance.now()-started, ticks=clock(m)-startTime, cycles=m.cycles-startCycles;
            // Tolerances allow scheduling jitter but reject the old 2MHz
            // virtual TIME and the wrapped/missed wall-clock timer ticks.
            assert(ticks>dt*0.065&&ticks<dt*0.135, `TIME ${ticks}cs in ${dt}ms`);
            assert(cycles>dt*3000,`CPU not uncapped: ${cycles} in ${dt}ms`);
            assert(frames>frameCount,"display continues in fast mode");
            await m.pause();
            const pausedAt=clock(m),pausedCycles=m.cycles;
            await delay(100);
            assert.equal(clock(m),pausedAt);assert.equal(m.cycles,pausedCycles);
            await m.runCycles(2000000);
            assert(Math.abs(clock(m)-pausedAt-100)<=2,"finite runs are cycle-clocked even with fast selected");
            await m.start();await delay(250);await m.pause();
            assert(clock(m)-pausedAt<145,"pause did not accumulate stale wall time");
            await m.setPace("turbo-accurate");await m.start();await delay(150);await m.pause();
            assert(m.getFrame(),"display remains available on pace switch");
            off();
            console.log(`PASS ${profile}/${backend}: exact taps, ${ticks}cs in ${dt.toFixed(0)}ms, ${(cycles/dt/1000).toFixed(1)}MHz host, pause/finite run and pace switch`);
        }finally{await m.dispose();}
    }
}
