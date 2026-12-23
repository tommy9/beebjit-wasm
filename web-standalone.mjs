import { createEmulator } from "./emulator.mjs?build=__BEEBJIT_API_BUILD__";
import { attachDisplay, attachKeyboard, attachAudio } from "./browser.mjs?build=__BEEBJIT_API_BUILD__";

const $=id=>document.getElementById(id);
const screen=$("screen");
const drives=[...document.querySelectorAll(".drive")];
const config=["profile","backend","pace","layout"].map($);
const controls=["run","break","reset","autoboot"].map($);
const keys=[...document.querySelectorAll("[data-key]")];
const optimizations=["regions","bridge","prefix","rom-epoch"];
const labels={"B":"BBC Model B + GXR","B-no-GXR":"BBC Model B","Master":"BBC Master 128"};
let machine=null, display=null, keyboard=null, stateOff=null, errorOff=null, audio=null, busy=false, disposed=false;
const mounted=[null,null];
function message(text="",error=false) {
    $("message").textContent=text;
    $("message").classList.toggle("error",error);
}
function report(error) {message(error.message || String(error),true);}
function refresh() {
    if(disposed)return;
    const state=machine?.state ?? "loading";
    const usable=machine && !["faulted","disposed","busy"].includes(state) && !busy;
    $("state").textContent=busy?"Working":state[0].toUpperCase()+state.slice(1);
    $("led").classList.toggle("on",state==="running"&&!busy);
    $("led").classList.toggle("error",state==="faulted");
    $("run").textContent=state==="running"?"Pause":"Resume";
    controls.forEach(b=>b.disabled=!usable);
    keys.forEach(b=>b.disabled=!usable||state!=="running");
    // Configuration remains available after a fault so the user can replace the machine.
    config.forEach(e=>e.disabled=busy);
    $("pace").disabled=!usable;
    $("sound").disabled=!usable;
    $("sound").textContent=audio?"Mute":"Enable";
    $("layout").disabled=!usable;
    if(machine&&["running","paused"].includes(state)) {
        const cycles=machine.cycles;
        $("counter").textContent=`${(cycles/2000000).toFixed(2)} s · ${cycles.toLocaleString("en-GB")} cycles`;
        drives.forEach((el,i)=>{
            const status=machine.driveStatus(i);
            el.querySelector(".drive-light").classList.toggle("on",status.spinning);
            el.querySelector(".disc-name").textContent=status.mounted
                ? status.name + (status.writeProtected?" · protected":" · writable")
                : "No disc mounted";
            for(const b of el.querySelectorAll("[data-action]")){
                b.disabled=!usable || (b.dataset.action==="blank" ? status.mounted : !status.mounted);
                if(b.dataset.action==="eject")b.textContent=status.mounted&&!status.writeProtected?"Save & eject":"Eject";
            }
            el.querySelector("input[type=checkbox]").disabled=!usable;
            el.querySelector(".file").disabled=!usable;
        });
        $("autoboot").disabled=!usable||!machine.driveStatus(0).mounted;
    } else {
        drives.forEach(el=>el.querySelectorAll("button,input").forEach(b=>b.disabled=true));
    }
}
function focusScreen(){screen.focus({preventScroll:true});}
screen.addEventListener("focus",()=>{$("focus-tip").textContent="Keyboard connected · F12 = BREAK · End = COPY";});
screen.addEventListener("blur",()=>{$("focus-tip").textContent="Click the screen to type";});
screen.addEventListener("pointerdown",focusScreen);
function detach(){
    if(audio){void audio.detach().catch(report);audio=null;}
    keyboard?.detach();display?.detach();stateOff?.();errorOff?.();
    keyboard=display=stateOff=errorOff=null;
}
async function exclusive(fn) {
    if(busy||disposed)return;
    busy=true;message();refresh();
    try{await fn();}
    catch(e){report(e);}
    finally{busy=false;refresh();}
}
async function rebuild(){
    await exclusive(async()=>{
        const profile=$("profile").value,backend=$("backend").value,pace=$("pace").value;
        const old=machine;
        const lostMedia=old?.state==="faulted"&&mounted.some(d=>d&&!d.writeProtected);
        // Do not silently discard a writable disk when switching hardware.
        const nextMedia=[null,null];
        const wasRunning=old?.state==="running";
        if(old && ["running","paused"].includes(old.state)){
            await old.pause();
            try {
                for(let i=0;i<2;i++){
                    const status=old.driveStatus(i);
                    if(status.mounted) {
                        nextMedia[i]={
                            bytes: status.writeProtected ? mounted[i].bytes : await old.exportDisc(i),
                            name:status.name,writeProtected:status.writeProtected
                        };
                    }
                }
            } catch(e) {
                if(wasRunning)await old.start();
                if(old){$("profile").value=old.profile;$("backend").value=old.backend;}
                throw e;
            }
        }
        let next;
        try{
            next=await createEmulator({profile,backend,pace,optimizations:backend==="wasmjit"?optimizations:[]});
            for(let i=0;i<2;i++)if(nextMedia[i])await next.mountDisc(i,nextMedia[i].bytes,nextMedia[i]);
            if(disposed){await next.dispose();return;}
        }catch(e){
            await next?.dispose();
            if(wasRunning&&old?.state==="paused")await old.start();
            if(old){$("profile").value=old.profile;$("backend").value=old.backend;}
            throw e;
        }
        detach();
        machine=next;
        mounted.splice(0,2,...nextMedia);
        $("machine-label").textContent=labels[profile];
        const ctx=screen.getContext("2d",{alpha:false});
        ctx.fillStyle="#000";ctx.fillRect(0,0,screen.width,screen.height);
        display=attachDisplay(next,screen);
        keyboard=attachKeyboard(next,screen,{layout:$("layout").value});
        stateOff=next.onState(refresh);errorOff=next.onError(report);
        await old?.dispose();
        await next.start();
        if(lostMedia)message("The previous machine faulted; unexported writable disc changes could not be recovered.",true);
    });
}
for (const id of ["profile","backend"]) $(id).addEventListener("change",rebuild);
$("pace").addEventListener("change",()=>exclusive(async()=>{
    audio?.flush();await machine.setPace($("pace").value);
}));
if(window.AudioContext||window.webkitAudioContext)$("sound-row").hidden=false;
$("sound").addEventListener("click",()=>exclusive(async()=>{
    if(audio){await audio.detach();audio=null;}
    else audio=await attachAudio(machine);
}));
$("layout").addEventListener("change",()=>keyboard?.setLayout($("layout").value));
$("run").addEventListener("click",()=>exclusive(async()=>{
    if(machine.state==="running")await machine.pause();
    else{await machine.start();focusScreen();}
}));
for(const [id,options] of [["break",{kind:"break"}],["reset",{kind:"power-on"}],["autoboot",{kind:"power-on",autoboot:true}]])
    $(id).addEventListener("click",()=>exclusive(async()=>{
        await machine.reset(options);await machine.start();focusScreen();
    }));
for(const b of keys)b.addEventListener("click",()=>exclusive(async()=>{
    const key=b.dataset.key;focusScreen();
    machine.keyDown(key);
    await new Promise(r=>setTimeout(r,35));
    if(machine.state==="running")machine.keyUp(key);
}));
async function withPaused(action){
    const resume=machine.state==="running";
    if(resume)await machine.pause();
    try{await action();}
    finally{if(resume&&machine.state==="paused")await machine.start();}
}
function download(bytes,name){
    const url=URL.createObjectURL(new Blob([bytes],{type:"application/octet-stream"}));
    const a=document.createElement("a");a.href=url;a.download=name;
    document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
drives.forEach((el,drive)=>{
    const file=el.querySelector(".file");
    const protect=el.querySelector("input[type=checkbox]");
    async function mountFile(selected) {
        if(!selected)return;
        await exclusive(async()=>{
            if(!/\.ssd$/i.test(selected.name))throw new Error("Choose a .ssd image");
            if(selected.size<512||selected.size>204800||selected.size%256)throw new Error("Invalid SSD size (512–204800 bytes, whole sectors)");
            if(mounted[drive]&&!mounted[drive].writeProtected)
                throw new Error("Export and eject the existing writable disc before replacing it.");
            const bytes=new Uint8Array(await selected.arrayBuffer());
            const metadata={name:selected.name,writeProtected:protect.checked};
            await withPaused(()=>machine.mountDisc(drive,bytes,metadata));
            mounted[drive]={bytes,...metadata};
            message(`Mounted ${selected.name} in drive ${drive}.`);
        });
    }
    file.addEventListener("change",()=>{
        const selected=file.files?.[0];file.value="";void mountFile(selected);
    });
    el.addEventListener("dragover",e=>{
        if(e.dataTransfer?.types.includes("Files")){e.preventDefault();el.classList.add("drag-over");}
    });
    el.addEventListener("dragleave",()=>el.classList.remove("drag-over"));
    el.addEventListener("drop",e=>{
        e.preventDefault();el.classList.remove("drag-over");
        void mountFile(e.dataTransfer?.files[0]);
    });
    el.querySelector('[data-action="blank"]').addEventListener("click",()=>exclusive(async()=>{
        if(mounted[drive])throw new Error("Eject the mounted disc first.");
        // Empty 80-track, single-sided DFS catalogue (800 sectors).
        const bytes=new Uint8Array(204800);
        bytes.set(new TextEncoder().encode("UNTITLED"),0);
        bytes[262]=3;bytes[263]=32;
        const metadata={name:`blank-${drive}.ssd`,writeProtected:false};
        await withPaused(()=>machine.mountDisc(drive,bytes,metadata));
        mounted[drive]={bytes,...metadata};
        message(`Created a writable empty SSD in drive ${drive}.`);
    }));

    el.querySelector('[data-action="export"]').addEventListener("click",()=>exclusive(async()=>{
        await withPaused(async()=>{
            const bytes=await machine.exportDisc(drive);
            download(bytes,mounted[drive].name);
            message(`Exported ${bytes.length.toLocaleString("en-GB")} bytes from drive ${drive}.`);
        });
    }));
    el.querySelector('[data-action="eject"]').addEventListener("click",()=>exclusive(async()=>{
        if(mounted[drive]&&!mounted[drive].writeProtected){
            // Preserve the latest writable session bytes before removing the media.
            await withPaused(async()=>{
                download(await machine.exportDisc(drive),mounted[drive].name);
                await machine.ejectDisc(drive);
            });
        }else await withPaused(()=>machine.ejectDisc(drive));
        mounted[drive]=null;message(`Ejected drive ${drive}.`);
    }));
});
const timer=setInterval(refresh,250);
window.addEventListener("pagehide",()=>{
    disposed=true;clearInterval(timer);detach();void machine?.dispose();
},{once:true});
window.addEventListener("pageshow",e=>{if(e.persisted)location.reload();});
refresh();
await rebuild();

// Local performance harness only: the normal UI has no benchmark hooks.
if (window.parent !== window && new URLSearchParams(location.search).has("perf-test")) {
    window.__beebjitPerf = {
        get machine() { return machine; },
        async run(workload) {
            $("pace").value = "fast";
            await machine.setPace("fast");
            await machine.runBasic({bytes:Uint8Array.from(workload.bytes),dialect:"II"});
            refresh();
        },
        async dispose() {
            disposed=true;
            clearInterval(timer);
            detach();
            await machine?.dispose();
        }
    };
}
