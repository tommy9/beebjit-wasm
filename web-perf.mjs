import {createEmulator} from "../emulator/emulator.mjs";
import {attachDisplay} from "../emulator/browser.mjs";
const $=id=>document.getElementById(id);
const configs=["API headless","API rendered","Standalone","Owlet","Owlet + Debug"];
const options={profile:"B-no-GXR",backend:"wasmjit",pace:"fast",optimizations:["regions","bridge","prefix","rom-epoch"]};
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const median=a=>{
    if(!a.length)return null;
    const s=[...a].sort((a,b)=>a-b),i=Math.floor(s.length/2);
    return s.length%2?s[i]:(s[i-1]+s[i])/2;
};
function percentile(a,p) {
    if(!a.length)return null;
    const s=[...a].sort((a,b)=>a-b);
    return s[Math.ceil(p*s.length)-1];
}
const nice=n=>n===null?"—":Number(n).toFixed(1);
const readWord=(m,a)=>new DataView(m.readMemory(a,4).buffer).getUint32(0,true);
let controller, results;
const assertVisible=()=>{
    if(controller.signal.aborted)throw Error("Test stopped");
    if(document.hidden)throw Error("Tab was hidden; repeat the test in foreground");
};
async function until(test,limit=15000) {
    const start=performance.now();
    do {
        assertVisible();
        if(test())return;
        await delay(20);
    }while(performance.now()-start<limit);
    throw Error("Timed out waiting for the guest");
}
function addRow(table,values) {
    const row=$(table).tBodies[0].insertRow();
    for(const value of values)row.insertCell().textContent=value;
}
function update() {
    for(const table of ["summary","clock","keys"])$(table).tBodies[0].replaceChildren();
    for(const name of configs) {
        let a=results.graphics.filter(r=>r.client===name);
        const m=k=>nice(median(a.map(r=>r[k]).filter(v=>v!==null)));
        if(a.length)addRow("summary",[name,m("mhz"),m("fps"),m("rafP95"),m("rafMax"),m("runMs")]);
        a=results.clock.filter(r=>r.client===name);
        if(a.length)addRow("clock",[name,m("score"),m("mhz"),m("elapsed"),m("rafP95")]);
        a=results.keys.filter(r=>r.client===name);
        if(a.length)addRow("keys",[name,a.every(r=>r.exact)?"6/6":"FAIL",m("latency"),m("maxLatency")]);
    }
    $("raw").textContent=JSON.stringify(results,null,2);
    $("save").disabled=false;
}
async function openClient(name) {
    const stage=$("stage");
    if(name.startsWith("API")) {
        const machine=await createEmulator(options);
        let view;
        try {
            if(name==="API rendered") {
                const canvas=document.createElement("canvas");
                stage.append(canvas);view=attachDisplay(machine,canvas);
            }
            return {
                machine,rendered:!!view,
                run:async workload=>machine.runBasic({bytes:Uint8Array.from(workload.bytes),dialect:"II"}),
                close:async()=>{view?.detach();await machine.dispose();stage.replaceChildren();}
            };
        } catch(error) {view?.detach();await machine.dispose();throw error;}
    }
    const frame=document.createElement("iframe");
    frame.title=name;
    frame.src=(name==="Standalone"?"../emulator/":"../owlet/")+"?perf-test=1";
    stage.append(frame);
    try {
        await until(()=>frame.contentWindow?.__beebjitPerf?.machine,45000);
        const hook=frame.contentWindow.__beebjitPerf;
        if(name==="Owlet + Debug")hook.debug(true);
        return {
            get machine(){return hook.machine;},rendered:true,
            run:workload=>hook.run(workload),
            close:async()=>{try{await hook.dispose();}finally{frame.remove();}}
        };
    } catch(error) {frame.remove();throw error;}
}
function verify(machine,workload) {
    if(machine.profile!==options.profile || machine.backend!==options.backend || machine.pace!=="fast")
        throw Error("Client configuration mismatch");
    const page=machine.peek(0x18)<<8;
    const installed=machine.readMemory(page,workload.bytes.length);
    if(installed.some((b,i)=>b!==workload.bytes[i]))
        throw Error("Client tokenisation differs from the shared benchmark");
}
function observe(client) {
    let frames=0,last=performance.now(),raf,gaps=[];
    const off=client.rendered?client.machine.onFrame(()=>frames++):()=>{};
    const sample=()=>{
        const now=performance.now();gaps.push(now-last);last=now;
        raf=requestAnimationFrame(sample);
    };
    raf=requestAnimationFrame(sample);
    let snapshot;
    return ()=>{if(!snapshot){cancelAnimationFrame(raf);off();snapshot={frames,rafP95:percentile(gaps,.95),rafMax:gaps.length?Math.max(...gaps):null};}return snapshot;};
}
async function graphics(client,workload) {
    const launch=performance.now();
    await client.run(workload);
    await until(()=>readWord(client.machine,0x468)>0);
    const runMs=performance.now()-launch;
    verify(client.machine,workload);
    await delay(750);assertVisible();
    const m=client.machine, read=observe(client);
    const time=performance.now(),start=m.cycles;
    try {
        await delay(2000);assertVisible();
        const elapsed=performance.now()-time,cycles=m.cycles-start;
        const o=read();
        if(m.state!=="running")throw Error("Graphics workload stopped");
        return {mhz:cycles/elapsed/1000,fps:client.rendered?o.frames*1000/elapsed:null,runMs,rafP95:o.rafP95,rafMax:o.rafMax,cycles,elapsedMs:elapsed};
    } finally {read();await m.pause();}
}
async function clock(client,workload) {
    await client.run(workload);
    verify(client.machine,workload);
    const m=client.machine,read=observe(client),start=m.cycles,t=performance.now();
    try {
        await until(()=>readWord(m,0x468)===12345678,300000);
        const score=readWord(m,0x42c)/100;
        if(!Number.isFinite(score)||score<=0)throw Error("Invalid CLOCKSP score");
        const elapsed=performance.now()-t,cycles=m.cycles-start,o=read();
        return {score,mhz:cycles/elapsed/1000,elapsed:elapsed/1000,rafP95:o.rafP95,rafMax:o.rafMax,cycles};
    } finally {read();await m.pause();}
}
async function keys(client,workload) {
    await client.run(workload);
    verify(client.machine,workload);
    const m=client.machine,times=[];
    await delay(250);
    for(const [i,key] of [..."AABBCC"].entries()) {
        assertVisible();
        const begin=performance.now();
        m.keyDown(key);
        try {
            await until(()=>readWord(m,0x408)>=i+1,1000);
            times.push(performance.now()-begin);
            if(readWord(m,0x404)!==key.charCodeAt(0))throw Error("Wrong key value");
            await delay(30);
        }finally {m.keyUp(key);}
        await delay(45);
        if(readWord(m,0x408)!==i+1)throw Error("Key repeated");
    }
    await m.pause();
    return {exact:true,latency:median(times),maxLatency:Math.max(...times),times};
}
$("run").onclick=async()=>{
    $("run").disabled=true;$("stop").disabled=false;$("save").disabled=true;
    controller=new AbortController();
    const repetitions=+$("reps").value,suite=$("suite").value;
    results={date:new Date().toISOString(),browser:navigator.userAgent,configuration:options,repetitions,suite,graphics:[],clock:[],keys:[]};
    for(const table of ["summary","clock","keys"])$(table).tBodies[0].replaceChildren();
    try {
        const workloads=await fetch("workloads.json").then(r=>r.json());
        if(suite==="all"||suite==="graphics")for(let rep=0;rep<repetitions;rep++) {
            const order=rep%2?[...configs].reverse():configs;
            for(const name of order) {
                assertVisible();
                $("status").textContent=`Sample ${rep+1}/${repetitions}: ${name} — graphics`;
                const client=await openClient(name);
                try{
                    results.graphics.push({client:name,rep:rep+1,...await graphics(client,workloads.graphics)});update();
                    if(name==="Standalone"||name==="Owlet") {
                        if(rep===0) {
                            $("status").textContent=`${name} — keyboard probe`;
                            results.keys.push({client:name,...await keys(client,workloads.keys)});update();
                        }
                    }
                } finally {await client.close();}
                await delay(250);
            }
        }
        if(suite!=="graphics")for(const name of ["Standalone","Owlet"]) {
            $("status").textContent=`${name} — CLOCKSP (one run)`;
            const client=await openClient(name);
            try{results.clock.push({client:name,rep:1,...await clock(client,suite==="full"?workloads.clock:workloads.combined)});update();}
            finally{await client.close();}
            await delay(250);
        }
        $("status").textContent="Complete";
    }catch(error){$("status").textContent=error.message;console.error(error);}
    finally{$("run").disabled=false;$("stop").disabled=true;}
};
$("stop").onclick=()=>controller?.abort();
$("save").onclick=()=>{
    const url=URL.createObjectURL(new Blob([JSON.stringify(results,null,2)],{type:"application/json"}));
    const a=document.createElement("a");a.href=url;a.download="beebjit-performance.json";a.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
};
