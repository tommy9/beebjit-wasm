// Optional DOM adapters. The emulator core has no DOM or canvas dependency.
export function attachDisplay(machine, canvas) {
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("Canvas 2D is unavailable");
    const paint = frame => {
        if (canvas.width !== frame.width || canvas.height !== frame.height) {
            canvas.width = frame.width;
            canvas.height = frame.height;
        }
        ctx.putImageData(new ImageData(frame.rgba, frame.width, frame.height),0,0);
    };
    const unsubscribe = machine.onFrame(paint);
    const current = machine.getFrame();
    if (current) paint(current);
    return { detach: unsubscribe };
}

const specials = Object.freeze({
    Escape:"Escape", Backspace:"Delete", Delete:"Delete", Tab:"Tab",
    Enter:"Return", NumpadEnter:"Return", ControlLeft:"Control", ControlRight:"Control",
    ShiftLeft:"Shift", ShiftRight:"Shift", CapsLock:"CapsLock",
    ArrowUp:"ArrowUp",ArrowDown:"ArrowDown",ArrowLeft:"ArrowLeft",ArrowRight:"ArrowRight",
    End:"Copy", F10:"F0", F12:"Break", PageDown:"ShiftLock",
    ...Object.fromEntries(Array.from({length:9},(_,i)=>[`F${i+1}`,`F${i+1}`]))
});
const physical = Object.freeze({
    Space:"Space",Minus:"-",Equal:"^",Backquote:"@",BracketLeft:"[",BracketRight:"]",
    Backslash:"\\",IntlBackslash:"_",Semicolon:";",Quote:":",Comma:",",Period:".",Slash:"/",
    PageUp:"_",NumpadDecimal:".",NumpadDivide:"/",NumpadSubtract:"-",NumpadAdd:";"
});
// BBC keyboard legends and their Shift combinations. Host glyph, not the
// host physical position, chooses the matrix key for punctuation.
const symbols = new Map([
    ...Array.from("0123456789-^@[]_;:,./\\",c=>[c,[c,false]]),
    [" ",["Space",false]],
    ...Array.from('!"#$%&\'()', (c,i)=>[c,[String(i+1),true]]),
    ["=",["-",true]],["~",["^",true]],["£",["_",true]],
    ["{",["[",true]],["}",["]",true]],["+",[";",true]],["*",[":",true]],
    ["<",[",",true]],[">",[".",true]],["?",["/",true]],["|",["\\",true]]
]);
export function mapBrowserKey(event, layout="natural") {
    if (event.metaKey || event.isComposing) return null;
    const code=event.code;
    if (Object.hasOwn(specials,code)) return { key:specials[code], shift:null };
    if (layout==="natural" && symbols.has(event.key)) {
        const [key,shift]=symbols.get(event.key);
        return {key,shift};
    }
    if (/^Key[A-Z]$/.test(code)) return {key:code.slice(3),shift:null};
    if (/^(Digit|Numpad)[0-9]$/.test(code)) return {key:code.at(-1),shift:null};
    if (Object.hasOwn(physical,code)) return {key:physical[code],shift:null};
    return null;
}

export function attachKeyboard(machine, element, {layout="natural"}={}) {
    if (!["natural","physical"].includes(layout)) throw new Error("Unknown keyboard layout");
    let detached=false;
    const held=new Map(), sent=new Set(), timers=new Set(), lastRelease=new Map();
    if (!element.hasAttribute("tabindex")) element.tabIndex=0;

    // Reference-count host aliases, synthesize BBC Shift for natural
    // punctuation, and keep the host key's original mapping until keyup.
    function sync() {
        const entries=[...held.values()].filter(e=>e.active);
        const next=new Set(entries.map(e=>e.key));
        const override=entries.findLast(e=>e.shift!==null);
        if (override) {
            if (override.shift) next.add("Shift"); else next.delete("Shift");
        }
        try {
            for(const key of sent) if(!next.has(key)) {machine.keyUp(key);sent.delete(key);}
            // Shift/Control are applied before the printable key.
            for(const key of ["Shift","Control",...next])
                if(next.has(key)&&!sent.has(key)){machine.keyDown(key);sent.add(key);}
        } catch(e) {
            if (!["BUSY","DISPOSED","CORE_ERROR"].includes(e.code)) throw e;
        }
    }
    function later(fn, ms) {
        const id=setTimeout(()=>{timers.delete(id); if(!detached)fn();},ms);
        timers.add(id);return id;
    }
    function cancel(id){if(id!==undefined){clearTimeout(id);timers.delete(id);}}
    function down(event) {
        const mapped=mapBrowserKey(event,layout);
        if(!mapped || machine.state!=="running") return;
        event.preventDefault();event.stopPropagation();
        const id=event.code;
        const old=held.get(id);
        if(event.repeat || old && !old.released) return;
        const gap=performance.now()-(lastRelease.get(id)??-Infinity);
        const wait=old?25:Math.max(0,25-gap);
        const entry={...mapped,active:wait===0,at:performance.now(),released:false};
        if(wait>0){
            if(old){cancel(old.timer);held.delete(id);sync();}
            held.set(id,entry);
            entry.timer=later(()=>{
                entry.active=true;entry.at=performance.now();sync();
                if(entry.key==="CapsLock")entry.released=true;
                if(entry.released) finish(id,entry);
            },wait);
        }else {held.set(id,entry);sync();if(entry.key==="CapsLock"){entry.released=true;finish(id,entry);}}
    }
    function finish(id,entry) {
        const remove=()=>{if(held.get(id)===entry){held.delete(id);lastRelease.set(id,performance.now());sync();}};
        const wait=35-(performance.now()-entry.at);
        if(wait>0) entry.timer=later(remove,wait);else remove();
    }
    function up(event) {
        const entry=held.get(event.code);
        if(!entry)return;
        event.preventDefault();event.stopPropagation();
        if(entry.released)return;
        entry.released=true;
        if(entry.active)finish(event.code,entry);
    }
    function release() {
        const owned=held.size||sent.size;
        for(const id of timers)clearTimeout(id);
        timers.clear();held.clear();sent.clear();lastRelease.clear();
        if(owned&&!["disposed","faulted"].includes(machine.state)){
            try{machine.releaseKeys();}catch(e){if(e.code!=="DISPOSED")throw e;}
        }
    }
    const visibility=()=>{if(document.hidden)release();};
    const stateOff=machine.onState(state=>{if(state!=="running")release();});
    element.addEventListener("keydown",down);
    element.addEventListener("keyup",up);
    element.addEventListener("blur",release);
    window.addEventListener("blur",release);
    document.addEventListener("visibilitychange",visibility);
    return {
        releaseKeys:release,
        setLayout(value) {
            if(!["natural","physical"].includes(value))throw new Error("Unknown keyboard layout");
            release();layout=value;
        },
        detach(){
            if(detached)return;
            detached=true;release();stateOff();
            element.removeEventListener("keydown",down);element.removeEventListener("keyup",up);
            element.removeEventListener("blur",release);window.removeEventListener("blur",release);
            document.removeEventListener("visibilitychange",visibility);
        }
    };
}

// Call from a user gesture. Schedule bounded mono Web Audio chunks at the
// core's sample rate; no special headers, worklet or blocking sink needed.
export async function attachAudio(machine, {context: sharedContext, resume=true}={}) {
    const AudioContext=window.AudioContext || window.webkitAudioContext;
    if(!sharedContext&&!AudioContext)throw new Error("Web Audio is unavailable");
    const context=sharedContext || new AudioContext();
    const ownsContext=!sharedContext;
    const gain=context.createGain();gain.gain.value=0.55;gain.connect(context.destination);
    let next=0, detached=false;
    const sources=new Set();
    const flush=()=>{
        for(const source of sources){try{source.stop();}catch{}source.disconnect();}
        sources.clear();next=0;
    };
    let unsubscribe, stateOff;
    try{
        if(resume)await context.resume();
        if(context.state!=="running")throw new Error("Browser audio is blocked; try enabling sound again");
        unsubscribe=machine.onAudio(({samples,sampleRate})=>{
            if(detached||context.state!=="running"||document.hidden||machine.pace!=="realtime")return;
            const now=context.currentTime;
            if(next<now)next=now+0.025;
            if(next-now>0.12)return; // Bound latency when the device is slow.
            // Discard stale leading samples after a host scheduling gap.
            const offset=Math.max(0,samples.length-Math.floor(sampleRate*0.06));
            const buffer=context.createBuffer(1,samples.length-offset,sampleRate);
            const channel=buffer.getChannelData(0);
            for(let i=0;i<channel.length;i++)channel[i]=samples[i+offset]/32768;
            const source=context.createBufferSource();source.buffer=buffer;
            source.connect(gain);sources.add(source);
            source.onended=()=>{sources.delete(source);source.disconnect();};
            source.start(next);next+=buffer.duration;
        });
        stateOff=machine.onState(state=>{if(state!=="running")flush();});
    }catch(e){unsubscribe?.();gain.disconnect();if(ownsContext)await context.close();throw e;}
    const visibility=()=>{if(document.hidden)flush();};
    document.addEventListener("visibilitychange",visibility);
    return {
        flush,
        async detach(){
            if(detached)return;
            detached=true;unsubscribe();stateOff();flush();
            document.removeEventListener("visibilitychange",visibility);
            gain.disconnect();
            if(ownsContext)await context.close();
        }
    };
}
