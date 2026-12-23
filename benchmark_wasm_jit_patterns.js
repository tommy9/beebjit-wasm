// Isolated emitted-Wasm benchmark for the native-inspired patterns.
// This excludes emulator dispatch, I/O, timer scheduling and compilation;
// real-world throughput must be measured with the full emulator too.
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {performance}=require('node:perf_hooks');
const paths=process.argv.slice(2);
if(paths.length!==2)throw Error('Usage: node benchmark_wasm_jit_patterns.js BASELINE wasm_jit.js');
const pc=0x2000, guestBase=0x1000;
const patterns=[
    {name:'Overwritten registers and flags',bytes:[0xa9,1,0xa2,2,0xa9,3,0xa0,4,0xa2,5,0x18,0x38,0xa9,6,0x88,0xea],
     budget:21,iterations:1000000,expected:20,initial:[0,0,0,0,pc,guestBase,guestBase,0xfc00,0x8000,0,0]},
    {name:'7x ROL A',bytes:[...Array(7).fill(0x2a),0xea],budget:17,iterations:1000000,
     expected:16,initial:[0x69,0,0,1,pc,guestBase,guestBase,0xfc00,0x8000,0,0x69]},
    {name:'256x counter delay',bytes:[...Array(16).fill(0xea),0xca,0xd0,0xed],budget:10000,
     iterations:100000,expected:256*37-1,initial:[0,0,0,0,pc,guestBase,guestBase,0xfc00,0x8000,0,0]},
    {name:'RAM polling until deadline',bytes:[0xa5,0x42,0xd0,0xfc],budget:4096,iterations:100000,
     expected:4092,initial:[0,0,0,0,pc,guestBase,guestBase,0xfc00,0x8000,0,0]},
];
function compiler(path){
    let lib;
    vm.runInNewContext(fs.readFileSync(path,'utf8'),{addToLibrary:x=>{lib=x;}});
    return lib.$beebWasmJit;
}
const compilers=paths.map(compiler);
for(const pattern of patterns){
    const variants=compilers.map(c=>{
        const block=c.compile(Uint8Array.from(pattern.bytes),pc,true,true,true);
        assert(block);
        const mem=new WebAssembly.Memory({initial:2});
        const state=new Uint32Array(mem.buffer,0,11);
        new Uint8Array(mem.buffer,guestBase,65536)[0x42]=1;
        const fn=new WebAssembly.Instance(new WebAssembly.Module(block.module),
            {m:{m:mem}}).exports.r;
        const run=n=>{
            let cycles=0;
            for(let i=0;i<n;i++){
                state.set(pattern.initial);
                cycles+=fn(0,pattern.budget);
            }
            assert.equal(cycles,n*pattern.expected);
            return [...state];
        };
        const final=run(20000);
        return {run,length:block.module.length,final,times:[]};
    });
    assert.deepEqual(variants[0].final,variants[1].final,pattern.name);
    for(let n=0;n<5;n++){
        for(const v of variants){
            const start=performance.now();v.run(pattern.iterations);
            v.times.push(performance.now()-start);
        }
    }
    const med=v=>v.times.slice().sort((a,b)=>a-b)[2];
    console.log(pattern.name+': '+variants.map(v=>med(v).toFixed(2)+'ms / '+v.length+' bytes').join(' -> ')+
        ' ('+(med(variants[0])/med(variants[1])).toFixed(2)+'x)');
}
