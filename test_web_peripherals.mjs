import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";
import {createEmulator} from "./dist-api/emulator.mjs";
import createModule from "./dist-api/beebjit.mjs";
import {mapBrowserKey} from "./web-browser.mjs";
const opts=["regions","bridge","prefix","rom-epoch"];
const profiles=["B","B-no-GXR","Master"];
const code=expected=>error=>error.code===expected;
const line=(n,...parts)=>{
    const body=parts.flatMap(p=>typeof p==="string"?[...Buffer.from(p,"latin1")]:[p]);
    return [13,n>>8,n&255,body.length+4,...body];
};
const file=(...lines)=>Uint8Array.of(...lines.flat(),13,255);
const snapshot=m=>({cycles:m.cycles,regs:m.registers(),ram:m.readMemory(0,0x8000)});
const textScreen=m=>Buffer.from(m.readMemory(0x7c00,1024)).toString("latin1");
const keys=async(m,...keys)=>{
    for(const chord of keys){
        const held=Array.isArray(chord)?chord:[chord];
        for(const k of held)m.keyDown(k);
        await m.runCycles(50000);
        for(const k of [...held].reverse())m.keyUp(k);
        await m.runCycles(70000);
    }
};
function blankSSD(boot=false) {
    const bytes=new Uint8Array(204800);
    bytes.set(Buffer.from("BEEBTEST"),0);
    bytes[262]=3;bytes[263]=32;
    if(boot){
        const command=Buffer.from("?&3000=77\r");
        bytes.set(Buffer.from("!BOOT  $"),8);
        bytes[261]=8;bytes[262]=0x33; // 800 sectors, *EXEC startup
        bytes[268]=command.length;bytes[271]=2;
        bytes.set(command,512);
    }
    return bytes;
}
const save=file(line(10,"?&3000=42"),line(20,255,'"SAVE DATA 3000 3001"'));
const load=file(line(10,255,'"LOAD DATA 3100"'));
const gfx=file(line(10,0xeb,"2"),line(20,0xe6,"0,1"),line(30,0xec,"128,128"),
    line(40,0xdf,"1024,768"),line(50,0xf1,'"RED"'));
const testSound=file(line(10,0xd4,"1,-15,100,200"),line(20,0xf5,":",0xfd,0xa3));

for(const profile of profiles){
    const machines=await Promise.all(["interp","wasmjit"].map(backend=>createEmulator({profile,backend,optimizations:backend==="wasmjit"?opts:[]})));
    try{
        const images=[];
        for(const m of machines){
            let frames=0,lastSequence=0;
            const off=m.onFrame(frame=>{
                assert(frame.sequence>lastSequence);lastSequence=frame.sequence;frames++;
                assert.equal(frame.rgba.length,frame.width*frame.height*4);
            });
            assert.equal(m.getFrame(),null);
            await m.bootBasic();
            await m.runCycles(200000);
            const f=m.getFrame();
            assert(f&&f.width>=640&&f.height>=512);
            assert(f.rgba.some((v,i)=>i%4!==3&&v===255),"visible text pixels");
            assert(f.rgba.every((v,i)=>i%4!==3||v===255));
            f.rgba.fill(0);assert(m.getFrame().rgba.some(v=>v===255),"frame is a copy");
            await keys(m,"P","R","I","N","T","Space","4","2","Return");
            assert(textScreen(m).includes("PRINT 42"));
            assert(textScreen(m).includes("42"));
            await keys(m,["Shift","/"],["Shift","6"],"3","0","0","0",["Shift","-"],"7","7","Return");
            assert.equal(m.peek(0x3000),77);
            m.keyDown("A");m.releaseKeys();
            await m.runCycles(100000);
            assert(!textScreen(m).endsWith("A"));
            await assert.rejects(m.mountDisc(2,blankSSD()),code("INVALID_ARGUMENT"));
            await assert.rejects(m.mountDisc(0,new Uint8Array(511)),code("BAD_MEDIA"));
            const input=blankSSD();
            const mounting=m.mountDisc(0,input,{name:"test.ssd",writeProtected:false});
            input.fill(99);await mounting;
            assert.deepEqual(await m.exportDisc(0),blankSSD());
            await m.mountDisc(1,blankSSD(),{writeProtected:true});
            assert.equal(m.driveStatus(1).writeProtected,true);
            await m.runBasic({bytes:save,dialect:m.basicDialect},{start:false});
            await m.runCycles(6000000);
            assert.equal(m.driveStatus(0).spinning,true);
            await assert.rejects(m.exportDisc(0),code("DRIVE_BUSY"));
            await assert.rejects(m.mountDisc(0,blankSSD()),code("DRIVE_BUSY"));
            await assert.rejects(m.ejectDisc(0),code("DRIVE_BUSY"));
            await m.reset(); // abort controller, flush, retain disk data
            const saved=await m.exportDisc(0);
            assert.equal(saved[261],8);assert.equal(saved[512],42);
            await m.runBasic({bytes:load,dialect:m.basicDialect},{start:false});
            await m.runCycles(6000000);
            assert.equal(m.peek(0x3100),42);
            await m.reset({kind:"break"});
            assert.deepEqual(await m.exportDisc(0),saved);
            // Actual second-drive access, not just a mounted status.
            await m.mountDisc(1,blankSSD(),{writeProtected:false});
            const save1=file(line(10,"?&3000=43"),line(20,255,'"DRIVE 1"'),line(30,255,'"SAVE DATA 3000 3001"'));
            await m.runBasic({bytes:save1,dialect:m.basicDialect},{start:false});
            await m.runCycles(6000000);
            await m.reset();
            assert.equal((await m.exportDisc(1))[512],43);
            assert.deepEqual(await m.exportDisc(0),saved);
            await m.mountDisc(0,blankSSD(),{writeProtected:true});
            await m.runBasic({bytes:save,dialect:m.basicDialect},{start:false});
            await m.runCycles(6000000);
            await m.reset();
            assert.deepEqual(await m.exportDisc(0),blankSSD(),"protected image unchanged");
            await m.ejectDisc(0);await m.ejectDisc(1);
            assert.equal(m.driveStatus(0).mounted,false);
            await assert.rejects(m.exportDisc(0),code("BAD_MEDIA"));
            await m.mountDisc(0,blankSSD(true));
            // A browser usually releases held keys on paused state / blur.
            const releaseOnPause=m.onState(state=>{if(state==="paused")m.releaseKeys();});
            await m.reset({autoboot:true});
            await m.runCycles(8000000);
            releaseOnPause();
            assert.equal(m.peek(0x3000),77,"SHIFT power-on boots !BOOT");
            await m.reset();await m.ejectDisc(0);
            await m.runBasic({bytes:gfx,dialect:m.basicDialect},{start:false});
            await m.runCycles(4000000);
            const image=m.getFrame();
            images.push({cycles:image.cycles,width:image.width,height:image.height,rgba:image.rgba});
            let red=0,blue=0;
            for(let i=0;i<image.rgba.length;i+=4){
                if(image.rgba[i]===255&&image.rgba[i+1]===0&&image.rgba[i+2]===0)red++;
                if(image.rgba[i]===0&&image.rgba[i+1]===0&&image.rgba[i+2]===255)blue++;
            }
            assert(red>100,`expected red pixels, got ${red}`);
            assert.equal(blue,0,"native ARGB red must not become blue");
            assert(frames>10);
            if(profile==="Master"){
                const shadow=file(line(10,0xeb,"130"),line(20,0xe6,"0,1"),line(30,0xec,"128,128"),line(40,0xdf,"1024,768"));
                await m.runBasic({bytes:shadow,dialect:"IV"},{start:false});
                await m.runCycles(4000000);
                const shadowFrame=m.getFrame();
                let pixels=0;
                for(let i=0;i<shadowFrame.rgba.length;i+=4)
                    if(shadowFrame.rgba[i]===255&&!shadowFrame.rgba[i+1]&&!shadowFrame.rgba[i+2])pixels++;
                assert(pixels>100,"shadow-mode graphics appear in the core renderer");
            }
            off();
            assert.equal(m.getFrame(),null);
            const again=m.onFrame(()=>{});
            await m.runCycles(200000);
            assert(m.getFrame().sequence>lastSequence);
            again();
        }
        assert.deepEqual(images[0],images[1],"exact completed RGBA frame and frame cycle parity");
        assert.deepEqual(snapshot(machines[0]),snapshot(machines[1]));
        console.log("PASS",profile,"MODE 7, actual keyboard, SSD writable/protected, load/export, autoboot, RGB, detach, parity");
    }finally{await Promise.all(machines.map(m=>m.dispose()));}
}
for(const [key,codeName,wanted,shift] of [["@","Digit2","@",false],["#","Digit3","3",true],
    ["£","Digit3","_",true],["'","Quote","7",true],["?","Slash","/",true],
    ["=","Equal","-",true],["&","Digit7","6",true],["Enter","NumpadEnter","Return",null]]){
    assert.deepEqual(mapBrowserKey({key,code:codeName}),{key:wanted,shift});
}
assert.deepEqual(mapBrowserKey({key:"=",code:"Equal"},"physical"),{key:"^",shift:null});
assert.equal(mapBrowserKey({key:"c",code:"KeyC",metaKey:true}),null);
console.log("PASS natural/physical UK and Mac symbol mappings");

const audio=await createEmulator({profile:"B-no-GXR",backend:"wasmjit",optimizations:opts});
try{
    const chunks=[];
    const off=audio.onAudio(c=>chunks.push(c));
    await audio.runBasic({bytes:testSound,dialect:audio.basicDialect});
    await delay(350);
    await audio.pause();
    assert(chunks.length>3);
    assert(chunks.every(c=>c.sampleRate===44100&&c.samples.length<=8192&&c.samples instanceof Int16Array));
    assert(chunks.some(c=>c.samples.some(x=>Math.abs(x)>200)));
    const count=chunks.length;
    await delay(50);assert.equal(chunks.length,count);
    await audio.setPace("turbo-accurate");await audio.start();await delay(70);await audio.pause();
    assert.equal(chunks.length,count);
    await audio.setPace("realtime");await audio.runBasic({bytes:testSound,dialect:audio.basicDialect});
    await delay(180);await audio.pause();assert(chunks.length>count);
    off();
    console.log("PASS PCM audio real-time samples, pause/turbo mute and re-run");
}finally{await audio.dispose();}

// Same raw module lifecycle: repeat mount, replace, export, display, eject,
// power reset and destruction. Heap bytes must return after warm-up.
const mod=await createModule();
const {readFile}=await import("node:fs/promises");
const pack=new Uint8Array(17*0x4000);
for(let bank=0;bank<17;bank++){
    const name=mod._web_rom_name(1,bank);
    if(name)pack.set(await readFile(new URL("./dist-api/"+mod.UTF8ToString(name),import.meta.url)),bank*0x4000);
}
const p=mod._malloc(pack.length),d=mod._malloc(204800);
mod.HEAPU8.set(pack,p);mod.HEAPU8.set(blankSSD(),d);
let baseline;
try{
    for(let i=0;i<8;i++){
        assert.equal(mod._web_create(1,1,15,p,pack.length),0);
        assert.equal(mod._web_display(1),0);
        for(let j=0;j<3;j++){
            assert.equal(mod._web_mount_ssd(0,d,204800,0),0);
            assert.equal(mod._web_mount_ssd(0,d,204800,1),0);
            assert.equal(mod._web_disc_size(0),204800);
            assert.equal(mod._web_export_ssd(0,d,204800),0);
            assert.equal(mod._web_eject_ssd(0),0);
        }
        assert.equal(mod._web_run(1000000),0);
        mod._web_destroy();
        const bytes=mod._web_allocated_bytes();
        if(i===2)baseline=bytes;
        if(i>2)assert(bytes<=baseline+32768,`heap growth: ${bytes}, baseline ${baseline}`);
    }
}finally{mod._web_destroy();mod._free(p);mod._free(d);}
console.log("PASS repeated disc/display lifecycle, bounded retained allocations");
