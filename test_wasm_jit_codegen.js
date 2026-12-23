// Test the actual emitted Wasm binary over deterministic, varied initial
// register/flag states. The integrated C interpreter comparison is separate.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
let lib;
vm.runInNewContext(fs.readFileSync(__dirname+'/wasm_jit.js','utf8'),
                   {addToLibrary: x => { lib = x; }});
const compiler = lib.$beebWasmJit;
const mem = new WebAssembly.Memory({initial:2});
const state = new Uint32Array(mem.buffer, 0, 5);
let tested = 0;
let seed = 0x9E3779B9;
function rand() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 24;
}
// Exercise the actual native optimizer analysis compiled to Wasm, not
// a JavaScript replica. The ordinary test mode still tests the generic emitter.
let analyze=()=>null, analyzeRegion=()=>null;
if(process.env.WASM_NATIVE_FACTS==='1'){
    const native=new WebAssembly.Instance(new WebAssembly.Module(
        fs.readFileSync(__dirname+'/.cache/test-roms/wasm_jit_values.wasm'))).exports;
    native._initialize();native.defs_6502_init();
    const ptr=native.malloc(64),dest=native.malloc(64*5*4);
    analyze=bytes=>{
        assert(bytes.length<=64);
        new Uint8Array(native.memory.buffer,ptr,bytes.length).set(bytes);
        native.wasm_jit_analyze(ptr,bytes.length,dest);
        return new Int32Array(native.memory.buffer,dest,bytes.length*5).slice();
    };
    analyzeRegion=region=>{
        new Uint8Array(native.memory.buffer,ptr,region.bytes.length).set(region.bytes);
        const [lo,hi]=compiler.regionTakenMask(region);
        native.wasm_jit_analyze_region(ptr,region.bytes.length,dest,lo,hi);
        return new Int32Array(native.memory.buffer,dest,region.bytes.length*5).slice();
    };

}
function compile(bytes, pc, fixedMap=false, linkForward=false) {
    const chainFlags=process.env.WASM_CHAIN_FLAGS==='1';
    const block = compiler.compile(Uint8Array.from(bytes),pc,fixedMap,linkForward,chainFlags,analyze(bytes));
    assert(block, 'expected a compilable block');
    assert.equal(WebAssembly.validate(block.module),true);
    const fn = new WebAssembly.Instance(new WebAssembly.Module(block.module),
                                    {m:{m:mem}}).exports.r;
    if(!chainFlags)return fn;
    const lazy=new Uint32Array(mem.buffer,40,1);
    return (ptr,budget)=>{
        lazy[0]=((state[3]&128)<<1)|Number(!(state[3]&2));
        const cycles=fn(ptr,budget);
        state[3]=(state[3]&0x7d)|(lazy[0]>=128?128:0)|((lazy[0]&255)===0?2:0);
        return cycles;
    };
}
const ops = {
    0xea: () => {},
    0xa9: (r,n) => nz(r,0,n), 0xa2: (r,n) => nz(r,1,n),
    0xa0: (r,n) => nz(r,2,n),
    0xaa: r => nz(r,1,r[0]), 0xa8: r => nz(r,2,r[0]),
    0x8a: r => nz(r,0,r[1]), 0x98: r => nz(r,0,r[2]),
    0xe8: r => nz(r,1,r[1]+1), 0xca: r => nz(r,1,r[1]-1),
    0xc8: r => nz(r,2,r[2]+1), 0x88: r => nz(r,2,r[2]-1),
    0x18: r => {r[3] &= ~1;}, 0x38: r => {r[3] |= 1;},
    0xd8: r => {r[3] &= ~8;}, 0xf8: r => {r[3] |= 8;},
    0xb8: r => {r[3] &= ~64;},
    0x09: (r,n) => nz(r,0,r[0]|n), 0x29: (r,n) => nz(r,0,r[0]&n),
    0x49: (r,n) => nz(r,0,r[0]^n),
};
const immediate = new Set([0xa9,0xa2,0xa0,0x09,0x29,0x49]);
function nz(r,idx,v) {
    r[idx] = v & 255;
    r[3] = (r[3] & ~130) | (r[idx] === 0 ? 2 : 0) | (r[idx] & 128);
}
const keys = Object.keys(ops).map(Number);
for (let i=0;i<100;i++) {
    const pc = 0x2000;
    let bytes=[], instructions=[];
    for (let j=0;j<12;j++) {
        const op = keys[(i+j*7)%keys.length], val = rand();
        bytes.push(op);
        if (immediate.has(op)) bytes.push(val);
        instructions.push([op,val]);
    }
    const fn = compile(bytes,pc);
    for (let k=0;k<10;k++) {
        const initial = [rand(),rand(),rand(),rand()&0xcf,pc];
        state.set(initial);
        assert.equal(fn(0,24),0);  // exact timer deadline stays in interpreter
        assert.deepEqual([...state],initial);
        let expected = initial.slice();
        for (const [op,val] of instructions) ops[op](expected,val);
        expected[4] = pc + bytes.length;
        assert.equal(fn(0,25),24);
        assert.deepEqual([...state],expected);
        tested++;
    }
}
const branches = [[0x10,128,0],[0x30,128,1],[0x50,64,0],[0x70,64,1],
                  [0x90,1,0],[0xb0,1,1],[0xd0,2,0],[0xf0,2,1]];
for (const [op,mask,on] of branches) {
    // Three NOPs + a branch crossing a page in the taken direction.
    const pc = 0x20f8, next = pc+5, target = next+8;
    const fn = compile([0xea,0xea,0xea,op,8],pc);
    for (const flag of [0,mask]) {
        state.set([1,2,3,flag,pc]);
        const taken = Number(!!(flag&mask)) === on;
        assert.equal(fn(0,20), taken ? 10 : 8);
        assert.equal(state[4],taken ? target : next);
        assert.equal(state[3],flag);
        tested++;
    }
}
// A real self-loop and a deadline exit in its middle.
const fn = compile([0xca,0xd0,0xfd],0x3000);
state.set([0,10,0,0,0x3000]);
assert.equal(fn(0,16),15);
assert.deepEqual([...state],[0,7,0,0,0x3000]);
assert.equal(fn(0,100),34);
assert.deepEqual([...state],[0,0,0,2,0x3003]);
tested+=2;
// Unsupported or truncated instructions cannot compile a block on their own.
assert.equal(compiler.compile(Uint8Array.from([0xad,0,0]),0x2000),null);
assert.equal(compiler.compile(Uint8Array.from([0xa9]),0x2000),null);
// The generated function sees the same read/write limits as the interpreter.
const abi = new Uint32Array(mem.buffer,0,10);
const guestBase = 0x1000;
const guest = new Uint8Array(mem.buffer,guestBase,65536);
abi.set([guestBase,guestBase,0xfc00,0x8000],5);
const initialPC=0x2000;

// Exhaustive binary ADC/SBC across both carry inputs, with a memory operand.
for(const op of [0x65,0xe5]){
    const f=compile([op,0x42,0xea,0xea],initialPC);
    for(let a=0;a<256;a++) for(let v=0;v<256;v++) for(let carry=0;carry<2;carry++){
        const p=0xc6|carry;
        guest[0x42]=v;
        state.set([a,1,2,p,initialPC]);
        const val=op===0x65?v:255-v, sum=a+val+carry, result=sum&255;
        const expected=(p&0x3c)|(sum>255?1:0)|
            (result===0?2:0)|(result&128)|(((a^sum)&(val^sum)&128)>>1);
        assert.equal(f(0,8),7);
        assert.deepEqual([...state],[result,1,2,expected,initialPC+4]);
        tested++;
    }
    state.set([10,1,2,8,initialPC]); // decimal mode must bail before ADC/SBC
    assert.equal(f(0,100),0);
    assert.deepEqual([...state],[10,1,2,8,initialPC]);
}
// Check all group-one instructions and addressing modes, including 16-bit
// wrap, zero-page pointer wrap, page-cross penalties, and writes.
const group=['ORA','AND','EOR','ADC','STA','LDA','CMP','SBC'];
const modes=['idx','zp','imm','abs','idy','zpx','aby','abx'];
for(let opGroup=0;opGroup<8;opGroup++) for(let m=0;m<8;m++){
    if(opGroup===4&&m===2)continue;
    const name=group[opGroup],mode=modes[m], op=(opGroup<<5)|(m<<2)|1;
    const size=m===3||m===6||m===7?3:2;
    for(const operand of [0,0x21,0xff]){
        const bytes=[op,operand];
        if(size===3)bytes.push(0x40);
        bytes.push(0xea,0xea);
        const f=compile(bytes,initialPC);
        const writing=name==='STA';
        for(let j=0;j<32;j++){
            const a=rand(),x=rand(),y=rand(),p=rand()&0xc7,v=rand();
            let addr=0,base=0,page=0;
            switch(mode){
                case 'idx': {
                    const zp=(operand+x)&255;
                    guest[zp]=0xf2;guest[(zp+1)&255]=0x43;addr=0x43f2;break;
                }
                case 'idy':
                    guest[operand]=0xf2;guest[(operand+1)&255]=0x43;
                    base=0x43f2;addr=(base+y)&65535;page=(base>>8)!==(addr>>8)?1:0;break;
                case 'zp':addr=operand;break;
                case 'zpx':addr=(operand+x)&255;break;
                case 'abs':addr=0x4000|operand;break;
                case 'abx':case 'aby':
                    base=0x4000|operand;addr=(base+(mode==='abx'?x:y))&65535;
                    page=(base>>8)!==(addr>>8)?1:0;break;
                default:break;
            }
            const val=mode==='imm'?operand:v;
            if(mode!=='imm')guest[addr]=v;
            let expected=[a,x,y,p,initialPC+bytes.length];
            const cycles=({idx:6,zp:3,imm:2,abs:4,idy:5,zpx:4,aby:4,abx:4})[mode]+4+
                (writing&&['idy','aby','abx'].includes(mode)?1:page);
            switch(name){
                case 'ORA':nz(expected,0,a|val);break;
                case 'AND':nz(expected,0,a&val);break;
                case 'EOR':nz(expected,0,a^val);break;
                case 'LDA':nz(expected,0,val);break;
                case 'CMP':
                    expected[3]=(p&0x7c)|(a>=val?1:0);
                    expected[3]|=(a===val?2:0)|((a-val)&128);break;
                case 'ADC':case 'SBC':{
                    const b=name==='ADC'?val:255-val,sum=a+b+(p&1),r=sum&255;
                    expected[0]=r;
                    expected[3]=(p&0x3c)|(sum>255?1:0)|(r===0?2:0)|(r&128)|
                        (((a^sum)&(b^sum)&128)>>1);break;
                }
            }
            state.set([a,x,y,p,initialPC]);
            assert.equal(f(0,100),cycles, name+' '+mode);
            assert.deepEqual([...state],expected,name+' '+mode);
            if(mode!=='imm')assert.equal(guest[addr],writing?a:v,name+' '+mode);
            tested++;
        }
    }
}
// A callback-required read or write after a valid prefix returns to exactly
// that guest instruction, preserving completed changes and cycle count.
const readGuard=compile([0xe8,0xad,0x01,0x40,0xea,0xea],initialPC);
abi[7]=0x3000;
state.set([1,2,3,0,initialPC]);
assert.equal(readGuard(0,100),2);
assert.deepEqual([...state],[1,3,3,0,initialPC+1]);
abi[7]=0xfc00;

const writeGuard=compile([0xe8,0x8d,0x01,0x40,0xea,0xea],initialPC);
abi[8]=0x3000;guest[0x4001]=0x77;
state.set([1,2,3,0,initialPC]);
assert.equal(writeGuard(0,100),2);
assert.deepEqual([...state],[1,3,3,0,initialPC+1]);
assert.equal(guest[0x4001],0x77);
abi[8]=0x8000;

// Indexed store into the block's own instructions must fall back, including
// a later iteration of a compiled loop.
const smc=compile([0xe8,0x9d,0xff,0x1f,0xea,0xea],initialPC);
guest[initialPC]=0x77;state.set([1,0,3,0,initialPC]);
assert.equal(smc(0,100),2);
assert.deepEqual([...state],[1,1,3,0,initialPC+1]);
assert.equal(guest[initialPC],0x77);
tested+=5;
// A page-cross penalty in the completed prefix must survive a later guard.
const prefix=compile([0xbd,0xff,0x30,0x69,1,0xea],initialPC);
guest[0x3100]=0x42;state.set([0,1,0,8,initialPC]);
assert.equal(prefix(0,100),5);
assert.deepEqual([...state],[0x42,1,0,8,initialPC+3]);
// 16-bit wrap on indexed reads, and a dynamic address hitting MMIO.
const wrap=compile([0xbd,0xf0,0xff,0xea,0xea],initialPC);
guest[0x10]=0xa5;state.set([0,0x20,0,0,initialPC]);
assert.equal(wrap(0,100),9);
assert.deepEqual([...state],[0xa5,0x20,0,0x80,initialPC+5]);
const io=compile([0xbd,0xf0,0xfd,0xea,0xea],initialPC);
state.set([0,0x40,0,0,initialPC]);
assert.equal(io(0,100),0);
assert.deepEqual([...state],[0,0x40,0,0,initialPC]);
tested+=3;
// Read/modify/write families, all three supported modes and register shifts.
for(const [name,base] of [['ASL',0x00],['ROL',0x20],['LSR',0x40],['ROR',0x60],
                          ['DEC',0xc0],['INC',0xe0]]){
    for(const mode of ['zp','zpx','abs','acc']){
        if(mode==='acc'&&(name==='INC'||name==='DEC'))continue;
        const op=base+({zp:6,zpx:0x16,abs:0x0e,acc:0x0a})[mode];
        const bytes=[op];
        if(mode!=='acc')bytes.push(0xff);
        if(mode==='abs')bytes.push(0x40);
        bytes.push(0xea,0xea);
        const f=compile(bytes,initialPC);
        for(let n=0;n<256;n++) for(let carry=0;carry<2;carry++){
            const a=0x17,x=0x0a,y=0x08,p=0x44|carry;
            const addr=({zp:255,zpx:9,abs:0x40ff,acc:0})[mode];
            guest[addr]=n;
            state.set([mode==='acc'?n:a,x,y,p,initialPC]);
            let v=n,nextP=p;
            switch(name){
                case 'ASL':v=n<<1;nextP=(p&254)|(n>>7);break;
                case 'ROL':v=(n<<1)|carry;nextP=(p&254)|(n>>7);break;
                case 'LSR':v=n>>1;nextP=(p&254)|(n&1);break;
                case 'ROR':v=(n>>1)|(carry<<7);nextP=(p&254)|(n&1);break;
                case 'INC':v=n+1;break;
                case 'DEC':v=n-1;break;
            }
            v&=255;nextP=(nextP&0x7d)|(v&128)|(v===0?2:0);
            assert.equal(f(0,100),({zp:5,zpx:6,abs:6,acc:2})[mode]+4);
            assert.deepEqual([...state],[mode==='acc'?v:a,x,y,nextP,initialPC+bytes.length]);
            if(mode!=='acc')assert.equal(guest[addr],v);
            tested++;
        }
    }
}
// Stack wrapping, JSR/RTS and flag effects.
const call=compile([0xea,0xea,0x20,0x34,0x12],initialPC);
state.set([0x88,2,3,0xc1,initialPC]);abi[9]=0;
assert.equal(call(0,100),10);
assert.deepEqual([...state],[0x88,2,3,0xc1,0x1234]);
assert.equal(abi[9],254);assert.equal(guest[0x100],0x20);assert.equal(guest[0x1ff],4);
const ret=compile([0xea,0xea,0x60],0x1234);
assert.equal(ret(0,100),10);
assert.equal(state[4],0x2005);assert.equal(abi[9],0);
const stack=compile([0x48,0xa9,0,0x68,0xba,0x9a,0x08],initialPC);
state.set([0xfe,2,3,1,initialPC]);abi[9]=0;
assert.equal(stack(0,100),16);
assert.deepEqual([...state],[0xfe,0,3,3,initialPC+7]);
assert.equal(abi[9],255);assert.equal(guest[0x100],0x33);
tested+=3;
// Fall-through traces must commit exactly the prefix on a taken branch.
for (const a of [0,1]) {
    const trace=compile([0xa9,a,0xf0,2,0xa2,0x80,0xea,0xea],initialPC,true);
    state.set([0xff,9,3,1,initialPC]);
    assert.equal(trace(0,100),a===0?5:10);
    assert.deepEqual([...state],a===0?[0,9,3,3,initialPC+6]:
                                     [1,0x80,3,0x81,initialPC+8]);
    tested++;
}
// BIT can set N and Z simultaneously; branches and PHP must see both.
const lazyBit=compile([0x24,0x42,0x10,3,0x08,0xf0,1,0xea],initialPC,true);
guest[0x42]=0xc0;state.set([0,9,3,1,initialPC]);abi[9]=0xff;
assert.equal(lazyBit(0,100),11);
assert.deepEqual([...state],[0,9,3,0xc3,initialPC+8]);
assert.equal(guest[0x1ff],0xf3);assert.equal(abi[9],0xfe);
tested++;
// A dynamic MMIO guard must still bail in a specialized trace.
const fixedGuard=compile([0xa2,0x40,0xbd,0xf0,0xfd,0xea],initialPC,true);
state.set([1,2,3,0x83,initialPC]);
assert.equal(fixedGuard(0,100),2);
assert.deepEqual([...state],[1,0x40,3,1,initialPC+2]);
tested++;
// Forward branches skip local instructions without dispatching. On the
// taken path the skipped prefix is credited, including branch penalties.
const linked=compile([0xa9,0,0xf0,2,0xa2,0x80,0xea,0xea],initialPC,true,true);
state.set([0xff,9,3,1,initialPC]);
assert.equal(linked(0,100),9);
assert.deepEqual([...state],[0,9,3,3,initialPC+8]);
tested++;
// Nested targets: either skip directly to the later target or take a second
// branch to the earlier target. Test all flag combinations.
const nested=compile([0xb0,5,0xf0,1,0xe8,0xc8,0xea,0xea,0xea],initialPC,true,true);
for(const [p,c,x,y] of [[0,14,3,4],[2,13,2,4],[1,7,2,3],[3,7,2,3]]) {
    state.set([1,2,3,p,initialPC]);
    assert.equal(nested(0,100),c);
    assert.deepEqual([...state],[1,x,y,(p&1)?p:0,initialPC+9]);
    tested++;
}
// Skip a guarded MMIO load, and on the non-taken path preserve the
// prefix at the guarded exit with nested labels still open.
const linkedGuard=compile([0xf0,3,0xbd,0xf0,0xfd,0xe8,0xea,0xea],initialPC,true,true);
state.set([1,0x40,0,2,initialPC]);
assert.equal(linkedGuard(0,100),9);
assert.deepEqual([...state],[1,0x41,0,0,initialPC+8]);
state.set([1,0x40,0,0,initialPC]);
assert.equal(linkedGuard(0,100),2);
assert.deepEqual([...state],[1,0x40,0,0,initialPC+2]);
tested+=2;
// Page-crossing branch and indexed page penalty (or skipped penalty).
const linkedCross=compile([0xf0,3,0xbd,0xff,0x30,0xea,0xea],0x20fc,true,true);
guest[0x3100]=0x80;
state.set([0,1,0,2,0x20fc]);
assert.equal(linkedCross(0,100),8);
assert.deepEqual([...state],[0,1,0,2,0x2103]);
state.set([1,1,0,0,0x20fc]);
assert.equal(linkedCross(0,100),11);
assert.deepEqual([...state],[0x80,1,0,0x80,0x2103]);
tested+=2;
// An internal forward branch into a loop, with the loop exiting at a
// budget edge and then later falling through.
const linkedLoop=compile([0xf0,1,0xea,0xca,0xd0,0xfa],initialPC,true,true);
state.set([0,3,0,2,initialPC]);
assert.equal(linkedLoop(0,12),8);
assert.deepEqual([...state],[0,2,0,0,initialPC]);
assert.equal(linkedLoop(0,100),17);
assert.deepEqual([...state],[0,0,0,2,initialPC+6]);
tested+=2;
// Deterministic randomized forward control-flow graphs. Every target is
// an instruction boundary, so a taken branch stays inside the trace.
const flowOps=[0xea,0xe8,0xca,0xc8,0x88,0xaa,0xa8,0x8a,0x98,0x18,0x38,0xb8];
for(let n=0;n<100;n++){
    const pc=0x20f0, bytes=[], graph=[];
    for(let j=0;j<16;j++){
        const isBranch=j<13&&(rand()&3)===0;
        const op=isBranch?branches[rand()%branches.length][0]:flowOps[rand()%flowOps.length];
        graph.push({op,offset:bytes.length,isBranch});
        bytes.push(op);
        if(isBranch)bytes.push(0);
    }
    for(let j=0;j<graph.length;j++){
        const g=graph[j];
        if(g.isBranch){
            g.target=j+2+rand()%(graph.length-j-2);
            bytes[g.offset+1]=graph[g.target].offset-g.offset-2;
        }
    }
    const f=compile(bytes,pc,true,true);
    for(let k=0;k<20;k++){
        const r=[rand(),rand(),rand(),rand()&0xcf,pc],expected=r.slice();
        let j=0,cycles=0;
        while(j<graph.length){
            const g=graph[j];
            if(g.isBranch){
                const [,mask,on]=branches.find(b=>b[0]===g.op);
                if(Number(!!(expected[3]&mask))===on){
                    cycles+=3+(((pc+g.offset+2)>>8)!==((pc+graph[g.target].offset)>>8)?1:0);
                    j=g.target;
                    continue;
                }
            }else ops[g.op](expected);
            cycles+=2;j++;
        }
        expected[4]=pc+bytes.length;
        state.set(r);assert.equal(f(0,100),cycles);
        assert.deepEqual([...state],expected);
        tested++;
    }
}
// Call multiple production-ABI modules without materializing P in
// between. BIT sets independent N and Z; the next block sees those flags
// in its branch and pushes the correctly packed value onto the stack.
const rawCompile=(bytes,pc)=>{
    const block=compiler.compile(Uint8Array.from(bytes),pc,true,true,true,analyze(bytes));
    return new WebAssembly.Instance(new WebAssembly.Module(block.module),
                                    {m:{m:mem}}).exports.r;
};
const lazy=new Uint32Array(mem.buffer,40,1);
const first=rawCompile([0x24,0x42,0xea,0xea],initialPC);
const second=rawCompile([0x10,3,0x08,0xf0,1,0xea,0xea],initialPC+4);
state.set([0,1,2,1,initialPC]);abi[9]=0xff;lazy[0]=1;guest[0x42]=0xc0;
assert.equal(first(0,100),7);
assert.equal(lazy[0],0x100);
assert.equal(second(0,100),10);
assert.equal(guest[0x1ff],0xf3);
assert.equal(state[4],initialPC+11);
assert.equal(lazy[0],0x100);
tested+=2;
// A branch can skip CLD and LDY, so the join must forget both facts.
// Taken path: decimal ADC guard exits after the exact branch prefix.
const join=compile([0xf0,3,0xd8,0xa0,0,0x69,1,0xea,0xea],initialPC,true,true);
state.set([0,1,3,10,initialPC]);
assert.equal(join(0,100),3);
assert.deepEqual([...state],[0,1,3,10,initialPC+5]);
state.set([2,1,3,8,initialPC]);
assert.equal(join(0,100),12);
assert.deepEqual([...state],[3,1,0,0,initialPC+9]);
tested+=2;
// Known Y=0 and Y=1 drive the native page-cross optimizations. Check
// the pointer wrap and exact total cycles as well as guard behavior.
const knownY=compile([0xa0,0,0xb1,0xff,0xc8,0xb1,0xff,0xea],initialPC,true,true);
guest[0xff]=0xff;guest[0]=0x30;guest[0x30ff]=0x12;guest[0x3100]=0x80;
state.set([0,1,42,0,initialPC]);
assert.equal(knownY(0,100),17);
assert.deepEqual([...state],[0x80,1,1,0x80,initialPC+8]);
tested++;
// Known decimal and carry, then an ADC whose successful guard establishes
// binary mode for the following SBC. Rotate must see carry from ADC.
const knownFlags=compile([0xd8,0x18,0x69,1,0x38,0xe9,2,0xea],initialPC,true,true);
state.set([2,1,2,9,initialPC]);
assert.equal(knownFlags(0,100),12);
assert.deepEqual([...state],[1,1,2,1,initialPC+8]);
tested++;
if(process.env.WASM_NATIVE_FACTS==='1'){
    const facts=analyze([0xa2,0xff,0xe8,0xa0,0,0x18,0x90,2,0xa0,0xff,0xea]);
    assert.equal(facts[2*5+1],255);
    assert.equal(facts[3*5+1],0);
    assert.equal(facts[6*5+2],0);
    assert.equal(facts[6*5+3],0);
    assert.equal(facts[8*5+3],1);
    assert.deepEqual([...facts.slice(10*5,11*5)],[-1,-1,-1,-1,-1]);
    tested+=6;
}
// Reuse an indirect base across reads and a known non-aliasing store.
const reuse=compile([0xa0,1,0xb1,0xff,0x85,0x50,0x51,0xff,0xea],initialPC,true,true);
guest[0xff]=0xff;guest[0]=0x30;guest[0x3100]=0x81;
state.set([0,0,0,0,initialPC]);
assert.equal(reuse(0,100),19);
assert.deepEqual([...state],[0,0,1,2,initialPC+9]);assert.equal(guest[0x50],0x81);
tested++;
// An indirect store can itself modify the zero-page base pointer.
const alias=compile([0xa9,0x50,0xa0,0,0x91,0x42,0xb1,0x42,0xea],initialPC,true,true);
guest[0x42]=0x42;guest[0x43]=0;guest[0x50]=0x99;
state.set([0,0,0,0,initialPC]);
assert.equal(alias(0,100),17);
assert.deepEqual([...state],[0x99,0,0,0x80,initialPC+9]);
assert.equal(guest[0x42],0x50);
tested++;
// A branch can enter directly at an otherwise redundant base load.
const ptrJoin=compile([0xf0,2,0xb1,0x42,0x51,0x42,0xea],initialPC,true,true);
guest[0x42]=0x42;guest[0x43]=0;guest[0x44]=0x81;
state.set([0x11,0,2,2,initialPC]);
assert.equal(ptrJoin(0,100),10);
assert.deepEqual([...state],[0x90,0,2,0x80,initialPC+7]);
tested++;
// Exhaustively compare merged accumulator shifts/rotates with repeated
// 6502 instructions, including both carries and runs longer than the cap.
for(const op of [0x0a,0x4a,0x2a,0x6a]){
    for(let n=2;n<=14;n++){
        const f=compile([...Array(n).fill(op),0xea],initialPC,true,true);
        for(let a=0;a<256;a++) for(let carry=0;carry<2;carry++){
            let v=a,p=0x4c|carry;
            for(let j=0;j<n;j++){
                const oldC=p&1;
                if(op===0x0a||op===0x2a){
                    p=(p&254)|(v>>7);v=((v<<1)|(op===0x2a?oldC:0))&255;
                }else{
                    p=(p&254)|(v&1);v=(v>>1)|(op===0x6a?oldC<<7:0);
                }
            }
            p=(p&0x7d)|(v&128)|(v===0?2:0);
            state.set([a,5,6,0x4c|carry,initialPC]);
            assert.equal(f(0,2*n+2),0);
            assert.deepEqual([...state],[a,5,6,0x4c|carry,initialPC]);
            assert.equal(f(0,2*n+3),2*n+2);
            assert.deepEqual([...state],[v,5,6,p,initialPC+n+1]);
            tested++;
        }
    }
}
// Merged index updates wrap at 8 bits and retain the last N/Z.
for(const [op,r,d] of [[0xe8,1,1],[0xca,1,-1],[0xc8,2,1],[0x88,2,-1]]){
    for(let n=2;n<=14;n++){
        const f=compile([...Array(n).fill(op),0xea],initialPC,true,true);
        for(let v=0;v<256;v++){
            const expected=[0,v,v,0x41,initialPC+n+1];
            nz(expected,r,v+n*d);
            state.set([0,v,v,0x41,initialPC]);
            assert.equal(f(0,100),2*n+2);assert.deepEqual([...state],expected);
            tested++;
        }
    }
}
// Never merge across a linked forward-entry boundary.
const mergeJoin=compile([0xf0,1,0xe8,0xe8,0xe8,0xea],initialPC,true,true);
for(const [p,c,x] of [[0,10,3],[2,9,2]]){
    state.set([0,0,0,p,initialPC]);
    assert.equal(mergeJoin(0,100),c);
    assert.deepEqual([...state],[0,x,0,0,initialPC+6]);tested++;
}
// Exhaustively compare collapsed counter loops to the old whole-iteration
// execution contract, across page crossings, zero wrap and deadline edges.
for(const [op,r,d] of [[0xe8,1,1],[0xca,1,-1],[0xc8,2,1],[0x88,2,-1]]){
    for(const nops of [0,2,16]){
        for(const pc of [0x2000,0x20fe]){
            const bytes=[...Array(nops).fill(0xea),op,0xd0,(-nops-3)&255];
            const next=pc+bytes.length, taken=3+((pc>>8)!==(next>>8)?1:0);
            const cost=2*(nops+1)+taken;
            const f=compile(bytes,pc,true,true);
            for(let v=0;v<256;v++){
                for(const budget of [1,cost,cost+1,cost*2,cost*2+1,cost*19+3,cost*255,cost*256+1,0x7fffffff]){
                    const initial=[0,v,v,0xc9,pc],expected=initial.slice();
                    let remaining=budget;
                    while(remaining>cost&&expected[4]===pc){
                        nz(expected,r,expected[r]+d);
                        if(!expected[r]){remaining-=cost-(taken-2);expected[4]=next;}
                        else remaining-=cost;
                    }
                    state.set(initial);
                    assert.equal(f(0,budget),budget-remaining);
                    assert.deepEqual([...state],expected);tested++;
                }
            }
        }
    }
}
// Read-only polling loop: only whole iterations before the timer, and
// a non-taken branch must still use its shorter, exact cost.
const poll=compile([0xa5,0x42,0xd0,0xfc],initialPC,true,true);
for(const v of [0,1,0x80])for(const budget of [5,6,7,12,13,10000,0x7fffffff]){
    guest[0x42]=v;state.set([0xff,7,9,0x41,initialPC]);
    const spent=budget<=6?0:v?Math.floor((budget-1)/6)*6:5;
    assert.equal(poll(0,budget),spent);
    assert.deepEqual([...state],spent?[v,7,9,0x41|(v===0?2:0)|(v&128),v?initialPC:initialPC+4]:
                                   [0xff,7,9,0x41,initialPC]);tested++;
}
const pollCross=compile([0xad,0x42,0x30,0xc9,4,0x90,0xf9],0x20fa,true,true);
guest[0x3042]=3;state.set([0,7,9,0x41,0x20fa]);
assert.equal(pollCross(0,101),100);
assert.deepEqual([...state],[3,7,9,0xc0,0x20fa]);
guest[0x3042]=4;
assert.equal(pollCross(0,101),8);
assert.deepEqual([...state],[4,7,9,0x43,0x2101]);tested+=2;
// A CMP before LDA is not necessarily stable on the initial iteration.
// The second iteration changes carry and must exit instead of collapsing.
const unstable=compile([0xc9,5,0xa9,9,0x90,0xfa],initialPC,true,true);
state.set([1,2,3,0,initialPC]);
assert.equal(unstable(0,100),13);
assert.deepEqual([...state],[9,2,3,1,initialPC+6]);tested++;
// Non-contiguous ROM regions must validate every span and retain the real
// 6502 stack, including callee-edited return addresses and decimal exits.
const hotRegion=new Uint8Array(65536).fill(48);
function regionFunction(pc, spans, hot=hotRegion){
    guest.fill(2,0x8000,0xfc00);
    for(const [addr,bytes] of spans)guest.set(bytes,addr);
    const region=compiler.makeRegion(guest,pc,hot);
    assert(region);
    const facts=analyzeRegion(region);
    const block=compiler.compile(region.bytes,pc,true,false,true,facts,region);
    assert(block?.region);
    const fn=new WebAssembly.Instance(new WebAssembly.Module(block.module),{m:{m:mem}}).exports.r;
    return budget=>{
        lazy[0]=((state[3]&128)<<1)|Number(!(state[3]&2));
        const n=fn(0,budget);
        state[3]=(state[3]&0x7d)|(lazy[0]>=128?128:0)|((lazy[0]&255)===0?2:0);
        return n;
    };
}
const caller=[0xa9,1,0x20,0,0x90,0xe8,0xea];
const rcall=regionFunction(0x8000,[[0x8000,caller],[0x9000,[0x69,1,0x60]]]);
state.set([0,2,3,0,0x8000]);abi[9]=255;
assert.equal(rcall(20),0);assert.deepEqual([...state],[0,2,3,0,0x8000]);assert.equal(abi[9],255);
assert.equal(rcall(21),20);assert.deepEqual([...state],[2,3,3,0,0x8007]);
assert.equal(abi[9],255);assert.equal(guest[0x1ff],0x80);assert.equal(guest[0x1fe],4);tested+=2;
state.set([0,2,3,8,0x8000]);abi[9]=255;
assert.equal(rcall(100),8);assert.deepEqual([...state],[1,2,3,8,0x9000]);assert.equal(abi[9],253);tested++;
for(const addr of [0x8001,0x9001]){
    guest[addr]^=1;state.set([0,2,3,0,0x8000]);abi[9]=255;
    assert.equal(rcall(100),-1);assert.deepEqual([...state],[0,2,3,0,0x8000]);assert.equal(abi[9],255);
    guest[addr]^=1;tested++;
}
const modified=regionFunction(0x8000,[[0x8000,caller],[0x9000,[0xba,0xa9,0x55,0x9d,1,1,0x60]]]);
state.set([0,2,3,0,0x8000]);abi[9]=255;
assert.equal(modified(100),23);assert.deepEqual([...state],[0x55,253,3,0,0x8056]);assert.equal(abi[9],255);tested++;
const branchHot=new Uint8Array(65536);branchHot[0x8060]=48;
const rb=regionFunction(0x8000,[[0x8000,[0xea,0xf0,0x5d]],[0x8060,[0xe8,0xea]]],branchHot);
for(const [p,n,x,pc] of [[0,4,2,0x8003],[2,9,3,0x8062]]){
    state.set([0,2,3,p,0x8000]);assert.equal(rb(100),n);
    assert.deepEqual([...state],[0,x,3,0,pc]);tested++;
}
const rjump=regionFunction(0x8000,[[0x8000,[0xea,0x4c,0,0x90]],[0x9000,[0xe8,0xea]]]);
state.set([0,2,3,0,0x8000]);assert.equal(rjump(100),9);
assert.deepEqual([...state],[0,3,3,0,0x9002]);tested++;
// Nested calls stop expanding at the segment cap but still return correctly.
const nestedRegion=regionFunction(0x8000,[[0x8000,caller],[0x9000,[0xea,0x20,0,0xa0,0xc8,0x60]],
                                      [0xa000,[0xe8,0xea,0x60]]]);
state.set([0,2,3,0,0x8000]);abi[9]=255;
assert.equal(nestedRegion(100),34);assert.deepEqual([...state],[1,3,4,0,0x8005]);assert.equal(abi[9],255);tested++;
const crossingHot=new Uint8Array(65536);crossingHot[0x815b]=48;
const rbCross=regionFunction(0x80f8,[[0x80f8,[0xea,0xf0,0x60]],[0x815b,[0xe8,0xea]]],crossingHot);
state.set([0,2,3,2,0x80f8]);assert.equal(rbCross(100),10);
assert.deepEqual([...state],[0,3,3,0,0x815d]);tested++;
// An indexed read that reaches I/O must stop at the callee instruction.
const guarded=regionFunction(0x8000,[[0x8000,caller],[0x9000,[0xbd,0xff,0xfb,0x60]]]);
state.set([0,1,3,0,0x8000]);abi[9]=255;
assert.equal(guarded(100),8);assert.deepEqual([...state],[1,1,3,0,0x9000]);assert.equal(abi[9],253);tested++;
// Proven-return fast path must still write both real bytes, even at
// every stack wrap position. Carry and decimal facts cross guarded JSRs.
const proven=regionFunction(0x8000,[[0x8000,[0xd8,0x38,0xa2,0x42,0x20,0,0x90,0xa8,0xea]],
                                    [0x9000,[0x8a,0x69,1,0x60]]]);
for(let sp=0;sp<256;sp++){
    state.set([0,2,3,8,0x8000]);abi[9]=sp;
    assert.equal(proven(100),26);assert.deepEqual([...state],[0x44,0x42,0x44,0,0x8009]);
    assert.equal(abi[9],sp);assert.equal(guest[0x100+sp],0x80);
    assert.equal(guest[0x100+((sp-1)&255)],6);tested++;
}
// Predicted taken carry branches must propagate the TAKEN, not fallthrough,
// carry value; non-taken side exit retains the original state and timing.
for(const [op,flag,expected] of [[0x90,0,2],[0xb0,1,3]]){
    const f=regionFunction(0x8000,[[0x8000,[0xa9,1,op,0x5c]],[0x8060,[0x69,1,0xea]]],branchHot);
    state.set([0,2,3,flag,0x8000]);
    assert.equal(f(100),9);assert.deepEqual([...state],[expected,2,3,0,0x8063]);
    state.set([0,2,3,flag^1,0x8000]);
    assert.equal(f(100),4);assert.deepEqual([...state],[1,2,3,flag^1,0x8004]);tested+=2;
}
// Branch prediction mask covers instruction offsets above 31 as well.
const highMaskBytes=[...Array.from({length:17},()=>[0xa9,1]).flat(),0xb0,0x3c];
const highMask=regionFunction(0x8000,[[0x8000,highMaskBytes],[0x8060,[0x69,1,0xea]]],branchHot);
state.set([0,2,3,1,0x8000]);assert.equal(highMask(100),41);
assert.deepEqual([...state],[3,2,3,0,0x8063]);tested++;
// Every byte of a long i64-validated source span (including high-bit
// constants and a short tail) is guarded, not just the first instruction.
const longBytes=[0xa9,0x80,0xea,0xea,0xea,0xea,0xea,0xea,0x4c,0,0x90];
const longRegion=regionFunction(0x8000,[[0x8000,longBytes],[0x9000,[0xe8,0xea,0xea,0xea,0xea,0xea,0xea,0xea,0xea]]]);
for(const [addr,bytes] of [[0x8000,longBytes],[0x9000,Array(9).fill(0)]]){
    for(let i=0;i<bytes.length;i++){
        guest[addr+i]^=1;state.set([0,2,3,0,0x8000]);abi[9]=255;
        assert.equal(longRegion(100),-1);assert.deepEqual([...state],[0,2,3,0,0x8000]);
        assert.equal(longRegion(1),0);assert.equal(abi[9],255);
        guest[addr+i]^=1;tested++;
    }
}
// Stack pointer manipulation, even without an explicit stack-page store,
// invalidates the proof and forces the real RTS to be read.
const changedSp=regionFunction(0x8000,[[0x8000,caller],[0x9000,[0xa2,0x40,0x9a,0xea,0x60]]]);
guest[0x141]=0x34;guest[0x142]=0x92;
state.set([0,2,3,0,0x8000]);abi[9]=255;
assert.equal(changedSp(100),20);assert.deepEqual([...state],[1,0x40,3,0,0x9235]);assert.equal(abi[9],0x42);tested++;
guest.set([0xea,0x4c,0,0x10],0x8000);
assert.equal(compiler.makeRegion(guest,0x8000,hotRegion),null);
guest.set([0xea,0x20,0,0x80],0x8000);
assert.equal(compiler.makeRegion(guest,0x8000,hotRegion),null);
// A measured first exit overrides global destination hotness. A different
// nonlocal destination may only be followed after the first observed edge.
guest.fill(2,0x8000,0xfc00);
guest.set([0xea,0xf0,0x5d,0xea,0x4c,0x00,0x90],0x8000);
guest.set([0xe8,0xea,0xea],0x8060);
guest.set([0xc8,0xea,0xea],0x9000);
assert.equal(compiler.makeRegion(guest,0x8000,hotRegion,0x8060).segments[1].addr,0x8060);
assert.equal(compiler.makeRegion(guest,0x8000,hotRegion,0x9000).segments[1].addr,0x9000);
assert.equal(compiler.makeRegion(guest,0x8000,hotRegion,0x9070),null);
tested+=3;
// Compare optimized and unoptimized emitted code, including actual
// register/flag state, cycles, and all stack/zero-page writes.
function compareLiveness(bytes, pc, region=null, cases=32, mustShrink=true) {
    const facts=region?analyzeRegion(region):analyze(bytes);
    const build=enabled=>compiler.compile(Uint8Array.from(bytes),pc,true,!region,true,facts,region,enabled);
    const a=build(false),b=build(true);
    assert(a&&b);
    assert.equal(a.eliminatedEffects,0);
    if(mustShrink){
        assert(b.eliminatedEffects>0);
        assert(b.module.length<a.module.length);
    }
    const fns=[a,b].map(block=>new WebAssembly.Instance(new WebAssembly.Module(block.module),{m:{m:mem}}).exports.r);
    for(let k=0;k<cases;k++){
        const initial=[rand(),k&1,rand(),rand(),pc],sp=rand();
        const scratch=Uint8Array.from({length:512},rand);
        const results=fns.map(fn=>{
            guest.set(scratch,0);
            state.set(initial);abi[9]=sp;
            lazy[0]=((state[3]&128)<<1)|Number(!(state[3]&2));
            const n=fn(0,k%8===0?4:100);
            state[3]=(state[3]&0x7d)|(lazy[0]>=128?128:0)|((lazy[0]&255)===0?2:0);
            return [n,...state,abi[9],...guest.subarray(0,512)];
        });
        assert.deepEqual(results[1],results[0]);
        tested++;
    }
}
const lpc=0x2000;
compareLiveness([0xa9,0x80,0xa2,0,0xa9,1,0x18,0x38,0xe8,0xea],lpc);
// Cascading dead values: no initial A, C or intermediate rotate/logic
// result is needed once A, N/Z and C have all been overwritten.
compareLiveness([0xa9,0x80,0x38,0x2a,0x2a,0x49,0x55,0xa9,1,0x18,0xa0,2,0xea],lpc);
// Selective C/V writes, dead arithmetic outputs, and the decimal guard.
for(const op of [0x69,0xe9]){
    for(const suffix of [[0x18],[0xb8],[0x18,0xb8],[0xa9,0x80,0x18,0xb8]]){
        compareLiveness([0xa9,0x7f,op,1,...suffix,0xa0,0,0xea],lpc);
    }
}
// The taken path observes A at the join, the not-taken path overwrites it.
compareLiveness([0xa9,0x80,0xb0,2,0xa9,1,0x85,0x42,0xa9,2,0xa2,3,0xea],lpc);
// Guard sees the original A/NZ at an I/O boundary even though a successful
// indexed load replaces them. PHP sees packed lazy flags before overwrite.
compareLiveness([0xa9,0x80,0xbd,0xff,0xfb,0x08,0xa9,1,0xa2,2,0xea],lpc);
compareLiveness([0xa9,0x80,0x38,0x08,0xa9,1,0x18,0xa0,2,0xea],lpc);
// Dead register writes can cross a proven call/return; actual stack writes
// remain observable. Test all stack wrap positions among the existing cases.
guest.fill(2,0x8000,0xfc00);
guest.set([0xa9,1,0x20,0,0x90,0xa9,3,0xa2,0,0xea],0x8000);
guest.set([0xa9,2,0x60],0x9000);
const liveRegion=compiler.makeRegion(guest,0x8000,hotRegion);
assert(liveRegion);
compareLiveness(liveRegion.bytes,0x8000,liveRegion,256);
// Profiling metadata must describe actual scratch ABI loads/stores,
// not guest memory accesses. NOP uses PC; immediate LDA also A and NZ;
// a zp load/store adds only the RD and WR mapping locals.
for(const [bytes,loads,stores,budget] of [
    [[0xea,0xea,0xea],0x40,0x40,6],
    [[0xa9,3,0xea,0xea],0x20044,0x20044,6],
    [[0xa5,0x42,0x85,0x43,0xea],0x20344,0x20044,8]
]){
    const block=compiler.compile(Uint8Array.from(bytes),0x2000,true,true,true);
    assert.equal(block.stateLoads,loads);
    assert.equal(block.stateStores,stores);
    assert.equal(block.maxCycles,budget);
    tested++;
}
// Execute a fused pair against the two independent production fragments,
// preserving the precise boundary before the second function. Compare
// both packed/latent flags and all guest RAM (including real stack bytes).
function comparePair(first,second,pc=0x8000,target=0x9000) {
    first=Uint8Array.from(first); second=Uint8Array.from(second);
    guest.set(first,pc);guest.set(second,target);
    const pairState=new Uint32Array(mem.buffer,0,12);
    for(const liveness of [false,true]){
        const af=analyze(first),bf=analyze(second);
        const a=compiler.compile(first,pc,true,true,true,af,null,liveness);
        const b=compiler.compile(second,target,true,true,true,bf,null,liveness);
        const pair=compiler.compilePair(first,pc,af,second,target,bf,liveness);
        assert(a&&b&&pair);
        assert(WebAssembly.validate(pair.module));
        const fn=block=>new WebAssembly.Instance(new WebAssembly.Module(block.module),{m:{m:mem}}).exports.r;
        const fa=fn(a),fb=fn(b),fp=fn(pair);
        for(let k=0;k<128;k++){
            const initial=[rand(),k&1,rand(),rand(),pc,guestBase,guestBase,0xfc00,0x8000,k*2,0,123];
            initial[10]=((initial[3]&128)<<1)|Number(!(initial[3]&2));
            const budget=k%4===0?pair.bound:k%4===1?pair.bound+1:k%4===2?100:1000;
            const scratch=Uint8Array.from({length:512},rand);
            const run=callback=>{
                guest.set(scratch,0);
                pairState.set(initial);
                const n=callback();
                return {n,state:[...pairState.subarray(0,11)],ram:Buffer.from(guest.subarray(0,0x8000)),count:pairState[11]};
            };
            let expectedCount=0;
            const ref=run(()=>{
                if(budget<=pair.bound)return 0;
                const ca=fa(0,budget);
                if(ca>0)expectedCount=1;
                if(ca>0&&state[4]===target&&budget-ca>Math.max(8,b.maxCycles)){
                    const cb=fb(0,budget-ca);
                    if(cb>0)expectedCount=2;
                    return ca+cb;
                }
                return ca;
            });
            const fused=run(()=>fp(0,budget));
            assert.equal(fused.n,ref.n);
            assert.deepEqual(fused.state,ref.state);
            assert.equal(Buffer.compare(fused.ram,ref.ram),0);
            assert.equal(fused.count,budget<=pair.bound?123:expectedCount);
            tested++;
        }
        // A mismatch anywhere in either snapshot must leave guest CPU
        // and memory untouched, rather than running even the first span.
        for(const [addr,bytes] of [[pc,first],[target,second]]){
            for(let k=0;k<bytes.length;k++){
                guest[addr+k]^=1;
                const before=[...pairState];
                assert.equal(fp(0,1000),-1);
                assert.deepEqual([...pairState],before);
                guest[addr+k]^=1;
                tested++;
            }
        }
    }
}
comparePair([0xa9,1,0xe8,0x4c,0,0x90],[0x69,2,0xea,0xea]);
comparePair([0xa9,1,0xb0,2,0xa9,2,0x4c,0,0x90],[0xaa,0xa9,0x80,0xea]);
comparePair([0xea,0xea,0xd0,6,0x4c,0,0x90],[0xe8,0xc8,0xea]);
comparePair([0xa9,0x7f,0x69,1,0x4c,0,0x90],[0xbd,0xff,0xfb,0xea,0xea]);
comparePair([0xa9,3,0xa2,2,0x20,0,0x90],[0xa9,0x80,0xe8,0x60]);
comparePair([0x48,0xea,0x4c,0,0x90],[0xca,0xd0,0xfd]);
assert.equal(compiler.compilePair(Uint8Array.from([0xea,0xca,0xd0,0xfc]),0x8000,null,
    Uint8Array.from([0xea,0xea,0xea]),0x9000,null),null);
// Compose settled region fragments, not a newly predicted trace, with
// their own discontiguous snapshot guards and independent timer contracts.
guest.fill(2,0x8000,0xfc00);
guest.set([0xa9,1,0x20,0,0x90,0xe8,0x4c,0,0xa0],0x8000);
guest.set([0xa9,2,0x60],0x9000);
guest.set([0xa2,3,0xea,0x4c,0,0xb0],0xa000);
guest.set([0xa0,4,0xea,0xea],0xb000);
const regionA=compiler.makeRegion(guest,0x8000,hotRegion);
assert(regionA);
const regionAblock=compiler.compile(regionA.bytes,0x8000,true,false,true,analyzeRegion(regionA),regionA,false,false,true);
// The region may follow the last JMP too, so pair to its actual exit.
const tstate=new Uint32Array(mem.buffer,0,13);
const instantiate=block=>new WebAssembly.Instance(new WebAssembly.Module(block.module),{m:{m:mem}}).exports.r;
tstate.set([0,0,0,0,0x8000,guestBase,guestBase,0xfc00,0x8000,255,1,0,0]);
const regionRefCycles=instantiate(regionAblock)(0,100);
assert(regionRefCycles>0);
const epochRegion=compiler.compile(regionA.bytes,0x8000,true,false,true,analyzeRegion(regionA),regionA,false,false,true,false,true);
const epochRun=instantiate(epochRegion);
const initialRegionState=[0,0,0,0,0x8000,guestBase,guestBase,0xfc00,0x8000,255,1,0,0];
const expectedRegionState=[...tstate.subarray(0,11)];
for(const trusted of [0,1]){
    tstate.set(initialRegionState);tstate[11]=trusted;
    assert.equal(epochRun(0,100),regionRefCycles);
    assert.deepEqual([...tstate.subarray(0,11)],expectedRegionState);tested++;
}
guest[0x9000]^=1;
tstate.set(initialRegionState);
assert.equal(epochRun(0,100),-1);
assert.deepEqual([...tstate],initialRegionState);tested++;
guest[0x9000]^=1;
tstate.set(expectedRegionState);
const nextPairPC=state[4];
guest.set([0xa9,7,0xe8,0x4c,0,0xc0],nextPairPC);
guest.set([0xa0,9,0xea,0xea],0xc000);
const regionB=compiler.makeRegion(guest,nextPairPC,hotRegion);
assert(regionB);
const regionBblock=compiler.compile(regionB.bytes,nextPairPC,true,false,true,analyzeRegion(regionB),regionB,false,false,true);
const rrPair=compiler.compilePairFragments(regionAblock.fragment,regionBblock.fragment);
assert(rrPair&&WebAssembly.validate(rrPair.module));
const rrf=instantiate(rrPair);
tstate.set([0,0,0,0,0x8000,guestBase,guestBase,0xfc00,0x8000,255,1,0,0]);
const refA=instantiate(regionAblock)(0,100);
assert.equal(state[4],nextPairPC);
const refB=instantiate(regionBblock)(0,100-refA);
const expectedRR=[...tstate.subarray(0,11)];
tstate.set([0,0,0,0,0x8000,guestBase,guestBase,0xfc00,0x8000,255,1,0,0]);
assert.equal(rrf(0,100),refA+refB);
assert.deepEqual([...tstate.subarray(0,11)],expectedRR);
assert.equal(tstate[11],2);assert.equal(tstate[12],refA);tested++;
for(const addr of [0x9000,0xc000]){
    guest[addr]^=1;
    const before=[...tstate];
    assert.equal(rrf(0,100),-1);
    assert.deepEqual([...tstate],before);
    guest[addr]^=1;tested++;
}
// Compare cyclic generated code against independent emitted fragments,
// including both entry facts modes, precise cycle deadlines and lap cap.
function compareCycle(blocks,pcs,variants=128){
    const scratch=new Uint32Array(mem.buffer,0,22);
    const n=blocks.length;
    const fragments=blocks.map(b=>b.fragment);
    const cycle=compiler.compileCycleFragments(fragments);
    assert(cycle&&WebAssembly.validate(cycle.module));
    const fns=blocks.map(instantiate),fc=instantiate(cycle);
    for(let k=0;k<variants;k++){
        const initial=[rand(),k&255,rand(),rand(),pcs[0],guestBase,guestBase,0xfc00,0x8000,k&255,0,0,0,k%33,
                        123,124,125,126,127,128,129,130];
        initial[10]=((initial[3]&128)<<1)|Number(!(initial[3]&2));
        const budget=k%5===0?cycle.bound:k%5===1?cycle.bound+1:k%5===2?100:k%5===3?333:2000;
        const ram=Uint8Array.from({length:512},rand);
        const run=callback=>{
            guest.set(ram,0);scratch.set(initial);
            const used=callback();
            return {used,state:[...scratch.subarray(0,11)],ram:Buffer.from(guest.subarray(0,0x8000)),
                diagnostics:[...scratch.subarray(14,22)]};
        };
        const count=Array(n).fill(0),spent=Array(n).fill(0);
        const ref=run(()=>{
            if(!initial[13]||budget<=cycle.bound)return 0;
            let available=budget;
            outer: for(let lap=0;lap<initial[13]&&available>Math.max(blocks[0].maxCycles,8);lap++){
                for(let i=0;i<n;i++){
                    if(available<=Math.max(blocks[i].maxCycles,8))break outer;
                    const used=fns[i](0,available);
                    if(!used)break outer;
                    count[i]++;spent[i]+=used;available-=used;
                    if(state[4]!==pcs[(i+1)%n])break outer;
                }
            }
            return budget-available;
        });
        const actual=run(()=>fc(0,budget));
        assert.equal(actual.used,ref.used);
        assert.deepEqual(actual.state,ref.state);
        assert.equal(Buffer.compare(actual.ram,ref.ram),0);
        if(initial[13]&&budget>cycle.bound){
            assert.deepEqual(actual.diagnostics.slice(0,n),count);
            assert.deepEqual(actual.diagnostics.slice(4,4+n),spent);
        }else assert.deepEqual(actual.diagnostics,initial.slice(14));
        tested++;
    }
    // Every unique source byte is guarded, including regions' disjoint
    // spans. A stale late fragment is detected before any state changes.
    for(const f of fragments)for(const span of f.spans)for(let j=0;j<span.bytes.length;j++){
        const address=span.pc+j;
        guest[address]^=1;
        scratch[13]=32;
        const before=[...scratch],beforeRam=Buffer.from(guest.subarray(0,0x8000));
        assert.equal(fc(0,10000),-1);
        assert.deepEqual([...scratch],before);
        assert.equal(Buffer.compare(Buffer.from(guest.subarray(0,0x8000)),beforeRam),0);
        guest[address]^=1;
        tested++;
    }
}
function testBaselineCycle(pcs,seqs) {
    for(const liveness of [false,true]){
        const blocks=seqs.map((b,i)=>{
            const bytes=Uint8Array.from(b);guest.set(bytes,pcs[i]);
            return compiler.compile(bytes,pcs[i],true,true,true,analyze(bytes),null,liveness,false,true);
        });
        assert(blocks.every(Boolean));
        compareCycle(blocks,pcs);
    }
}
// Two-/three-/four-fragment loops, flags and stack transitions, side
// exits, decimal and I/O guards, and a fragment with an internal loop.
testBaselineCycle([0x8000,0x9000],[
    [0xe8,0xc8,0x4c,0,0x90],[0xca,0x49,1,0x4c,0,0x80]]);
testBaselineCycle([0x8000,0x9000,0xa000],[
    [0xa9,0x80,0x48,0x4c,0,0x90],[0x68,0xaa,0x4c,0,0xa0],[0x86,0x42,0xe6,0x42,0x4c,0,0x80]]);
testBaselineCycle([0x8000,0x9000,0xa000,0xb000],[
    [0xca,0xea,0xf0,6,0x4c,0,0x90],
    [0x69,1,0xea,0x4c,0,0xa0],
    [0xbd,0xff,0xfb,0xea,0x4c,0,0xb0],
    [0x18,0xe8,0x4c,0,0x80]]);
testBaselineCycle([0x8000,0x9000,0x9003],[
    [0xa2,7,0xea,0x4c,0,0x90],[0xca,0xd0,0xfd],[0xe8,0xea,0x4c,0,0x80]]);
// Two regions each follow a separate noncontiguous span.
guest.fill(2,0x8000,0xfc00);
guest.set([0xe8,0xea,0x4c,0,0x90],0x8000);
guest.set([0xc8,0xea,0x4c,0,0xa0],0x9000);
guest.set([0xca,0xea,0x4c,0,0xb0],0xa000);
guest.set([0x49,1,0xea,0x4c,0,0x80],0xb000);
const cyclicHotA=new Uint8Array(65536);cyclicHotA[0x9000]=48;
const cyclicHotB=new Uint8Array(65536);cyclicHotB[0xb000]=48;
const crA=compiler.makeRegion(guest,0x8000,cyclicHotA);
const crB=compiler.makeRegion(guest,0xa000,cyclicHotB);
assert(crA&&crB);
const crBlocks=[crA,crB].map((r,i)=>compiler.compile(r.bytes,[0x8000,0xa000][i],true,false,true,analyzeRegion(r),r,true,false,true));
compareCycle(crBlocks,[0x8000,0xa000]);
const cfA=crBlocks[0].fragment,cfB=crBlocks[1].fragment;
assert.equal(compiler.compileCycleFragments([cfA,{...cfB,spans:[...cfB.spans,{pc:0x8000,bytes:[0]}]}]),null);
// Budget-aware standalone prefixes, checked against small independent
// instruction sequences. Exact-deadline instructions must not execute.
function prefixRun(bytes,budget,initial,setup,expect){
    const pc=0x9000,scratch=new Uint32Array(mem.buffer,0,11);
    const block=compiler.compile(Uint8Array.from(bytes),pc,true,false,true,
        analyze(bytes),null,false,false,false,true);
    assert(block&&WebAssembly.validate(block.module));
    scratch.set([initial[0],initial[1],initial[2],initial[3],pc,guestBase,guestBase,
        0xfc00,0x8000,initial[4],((initial[3]&128)<<1)|Number(!(initial[3]&2))]);
    setup();
    const used=instantiate(block)(0,budget);
    const p=(scratch[3]&0x7d)|(scratch[10]>=128?128:0)|((scratch[10]&255)===0?2:0);
    expect(used,[scratch[0],scratch[1],scratch[2],p,scratch[4],scratch[9]]);
    assert(used<budget);
    tested++;
}
for(let budget=1;budget<=25;budget++){
    // LDA #$80 (2), STA $42 (3), INX (2), PHP (3), LDA $20FF,X (5).
    const costs=[2,3,2,3,5],pcs=[2,4,5,6,9];
    prefixRun([0xa9,0x80,0x85,0x42,0xe8,0x08,0xbd,0xff,0x20],budget,
        [0x12,0,0,1,0],()=>{guest[0x42]=0x33;guest[0x100]=0x44;guest[0x2100]=0x55;},
        (used,actual)=>{
            let spent=0,n=0;
            while(n<costs.length&&spent+costs[n]<budget)spent+=costs[n++];
            assert.equal(used,spent);
            assert.deepEqual(actual,[n===5?0x55:n>=1?0x80:0x12,n>=3?1:0,0,
                n>=3?1:n>=1?0x81:1,0x9000+(n?pcs[n-1]:0),n>=4?255:0]);
            assert.equal(guest[0x42],n>=2?0x80:0x33);
            assert.equal(guest[0x100],n>=4?0x31:0x44);
        });
    // Taken backward branch returns to entry after exactly one lap.
    prefixRun([0xe8,0xd0,0xfd],budget,[0,0,0,0,255],()=>{},
        (used,actual)=>{
            const n=budget>5?2:budget>2?1:0;
            assert.equal(used,n===2?5:n===1?2:0);
            assert.deepEqual(actual,[0,n?1:0,0,0,0x9000+(n===1?1:0),255]);
        });
    // Decimal guard must preserve previously executed register loads.
    prefixRun([0xa2,0x7f,0x69,1,0xea],budget,[0x12,0,0,8,255],()=>{},
        (used,actual)=>{
            const n=budget>2;
            assert.equal(used,n?2:0);
            assert.deepEqual(actual,[0x12,n?0x7f:0,0,8,0x9000+(n?2:0),255]);
        });
}
console.log('WASM code generator:',tested,'register/flag/branch/memory/stack cases passed.');
