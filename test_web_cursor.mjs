// Verify actual rendered cursor pixels, not a separate overlay or timer.
// The static Model B BASIC prompt has two images, differing by the
// hardware cursor underline. Clock the CPU rapidly while the visual
// cursor retains the 6845's 16 fields per phase at wall-clock 50Hz.
import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";
import {createEmulator} from "./dist-api/emulator.mjs";
const m=await createEmulator({
    profile:"B-no-GXR",backend:"wasmjit",pace:"fast",
    optimizations:["regions","bridge","prefix","rom-epoch"]
});
const bright=frame=>{
    let count=0;
    for(let i=0;i<frame.rgba.length;i+=4)if(frame.rgba[i]>200)count++;
    return count;
};
let origin=0, observed=[];
const off=m.onFrame(frame=>{
    if(origin)observed.push({ms:performance.now()-origin,cycles:frame.cycles,pixels:bright(frame)});
});
try{
    await m.bootBasic();
    await m.runCycles(200000);
    // Explicit finite runs are accurate even if Fast is selected.
    const accurate=[];
    for(let i=0;i<35;i++){
        await m.runCycles(40000);
        const frame=m.getFrame();
        accurate.push(bright(frame));
    }
    const phases=[...new Set(accurate)].sort((a,b)=>a-b);
    assert.equal(phases.length,2,"accurate CRTC cursor has two visible phases");
    assert.equal(phases[1]-phases[0],32,"native underline pixel count");
    origin=performance.now();
    await m.start();
    await delay(1900);
    await m.pause();
    origin=0;
    observed=observed.filter(f=>f.ms>=100);
    assert(observed.length>20,"fast display produces multiple native frames");
    assert(observed.at(-1).cycles-observed[0].cycles>10000000,"CPU substantially accelerated");
    assert.deepEqual([...new Set(observed.map(f=>f.pixels))].sort((a,b)=>a-b),phases,
        "fast has the same cursor-on/off pixels as accurate display");
    const changes=[];
    for(let i=1;i<observed.length;i++){
        if(observed[i].pixels!==observed[i-1].pixels)changes.push(observed[i].ms);
    }
    assert(changes.length>=4&&changes.length<=7,`expected 3.1 transitions/s, got ${changes.length}`);
    const intervals=changes.slice(1).map((t,i)=>Math.round(t-changes[i]));
    assert(intervals.every(t=>t>=200&&t<=480),`blink intervals ${intervals}ms`);
    console.log(`PASS actual cursor pixels in accurate and fast modes; blink intervals ${intervals.join(", ")}ms`);
}finally{off();await m.dispose();}
