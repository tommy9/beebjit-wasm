// Emscripten JS library: compile 6502 basic blocks to genuine Wasm functions.
// Blocks share linear memory, but bail out before any callback-required access.
addToLibrary({
  $beebWasmJit: {
    uleb(n) {
      const a = [];
      do {
        const b = n & 127;
        n >>>= 7;
        a.push(b | (n ? 128 : 0));
      } while (n);
      return a;
    },
    sleb(n) {
      const a = [];
      for (;;) {
        const b = n & 127;
        n >>= 7;
        const done = (n === 0 && !(b & 64)) || (n === -1 && (b & 64));
        a.push(b | (done ? 0 : 128));
        if (done) return a;
      }
    },
    sleb64(n) {
      const a=[];
      n=BigInt.asIntN(64,n);
      for(;;){
        const b=Number(n&127n);n>>=7n;
        const done=(n===0n&&!(b&64))||(n===-1n&&(b&64));
        a.push(b|(done?0:128));
        if(done)return a;
      }
    },
    regionTakenMask(region) {
      let lo=0,hi=0;
      for(const key in region.edges)if(region.edges[key]==='taken'){
        const offset=+key;
        if(offset<32)lo|=1<<offset;else hi|=1<<(offset-32);
      }
      return [lo,hi];
    },
    // Cache immutable decoding metadata rather than rebuilding it for every block.
    initOpcodes() {
      const branch={16:[128,0],48:[128,1],80:[64,0],112:[64,1],
                    144:[1,0],176:[1,1],208:[2,0],240:[2,1]};
      // Explicit opcode map. Modes: immediate, zp, zpx, zpy, abs, abx, aby,
      // (zp,X), (zp),Y. The map includes only NMOS/CMOS common semantics.
      const map={};
      const addOps=(name,entries)=>{ for(const [op,mode] of entries) map[op]=[name,mode]; };
      const g1=['ORA','AND','EOR','ADC','STA','LDA','CMP','SBC'];
      const g1m=['idx','zp','imm','abs','idy','zpx','aby','abx'];
      for(let a=0;a<8;a++) for(let m=0;m<8;m++){
        if(a===4&&m===2) continue;
        map[(a<<5)|(m<<2)|1]=[g1[a],g1m[m]];
      }
      addOps('LDX',[[0xa2,'imm'],[0xa6,'zp'],[0xb6,'zpy'],[0xae,'abs'],[0xbe,'aby']]);
      addOps('LDY',[[0xa0,'imm'],[0xa4,'zp'],[0xb4,'zpx'],[0xac,'abs'],[0xbc,'abx']]);
      addOps('STX',[[0x86,'zp'],[0x96,'zpy'],[0x8e,'abs']]);
      addOps('STY',[[0x84,'zp'],[0x94,'zpx'],[0x8c,'abs']]);
      addOps('CPX',[[0xe0,'imm'],[0xe4,'zp'],[0xec,'abs']]);
      addOps('CPY',[[0xc0,'imm'],[0xc4,'zp'],[0xcc,'abs']]);
      addOps('BIT',[[0x24,'zp'],[0x2c,'abs']]);
      for(const [name,base] of [['ASL',0x00],['ROL',0x20],['LSR',0x40],['ROR',0x60],
                                ['DEC',0xc0],['INC',0xe0]]) {
        addOps(name,[[base+6,'zp'],[base+0x16,'zpx'],[base+0x0e,'abs']]);
      }
      const rmwOps=['ASL','ROL','LSR','ROR','DEC','INC'];
      const modeSize={imm:2,zp:2,zpx:2,zpy:2,abs:3,abx:3,aby:3,idx:2,idy:2};
      const modeCycles={imm:2,zp:3,zpx:4,zpy:4,abs:4,abx:4,aby:4,idx:6,idy:5};
      const mergeable=new Set([0xe8,0xc8,0xca,0x88,0x0a,0x4a,0x2a,0x6a]);
      // Guest liveness masks use the Wasm local numbers for A/X/Y/S/NZ,
      // and independent bits for the packed C/V/D status fields.
      const a=1<<2,x=1<<3,y=1<<4,sp=1<<16,nz=1<<17,c=1<<18,v=1<<19,d=1<<20;
      const effects={};
      const pure=new Set([0xaa,0xa8,0x8a,0x98,0xe8,0xc8,0xca,0x88,
        0x18,0x38,0xb8,0xd8,0xf8,0x0a,0x4a,0x2a,0x6a,0xba]);
      for(const [op,[name,mode]] of Object.entries(map)){
        let use=['zpx','abx','idx'].includes(mode)?x:['zpy','aby','idy'].includes(mode)?y:0;
        let def=0;
        switch(name){
          case 'LDA':def=a|nz;break;case 'LDX':def=x|nz;break;case 'LDY':def=y|nz;break;
          case 'STA':use|=a;break;case 'STX':use|=x;break;case 'STY':use|=y;break;
          case 'ORA':case 'AND':case 'EOR':use|=a;def=a|nz;break;
          case 'ADC':case 'SBC':use|=a|c|d;def=a|nz|c|v;break;
          case 'CMP':use|=a;def=nz|c;break;case 'CPX':use|=x;def=nz|c;break;case 'CPY':use|=y;def=nz|c;break;
          case 'BIT':use|=a;def=nz|v;break;
          case 'INC':case 'DEC':def=nz;break;
          case 'ROL':case 'ROR':use|=c; // fall through
          case 'ASL':case 'LSR':def=nz|c;break;
        }
        effects[op]=[use,def];
        if(mode==='imm')pure.add(Number(op));
      }
      for(const [op,[mask]] of Object.entries(branch))
        effects[op]=[mask===1?c:mask===64?v:nz,0];
      Object.assign(effects,{
        0xea:[0,0],0xaa:[a,x|nz],0xa8:[a,y|nz],0x8a:[x,a|nz],0x98:[y,a|nz],
        0xe8:[x,x|nz],0xca:[x,x|nz],0xc8:[y,y|nz],0x88:[y,y|nz],
        0x18:[0,c],0x38:[0,c],0xb8:[0,v],0xd8:[0,d],0xf8:[0,d],
        0x0a:[a,a|nz|c],0x4a:[a,a|nz|c],0x2a:[a|c,a|nz|c],0x6a:[a|c,a|nz|c],
        0xba:[sp,x|nz],0x9a:[x,sp],0x48:[a|sp,sp],0x08:[nz|c|v|d|sp,sp],
        0x68:[sp,a|nz|sp],0x20:[sp,sp],0x60:[sp,sp],0x4c:[0,0]
      });
      return this.opcodes={branch,map,rmwOps,modeSize,modeCycles,mergeable,effects,pure};
    },
    // Recursively append byte fragments without allocating temporary flattened arrays.
    append(dst, parts) {
      for(let i=0;i<parts.length;i++) {
        const item=parts[i];
        if(typeof item==='number') dst.push(item);
        else this.append(dst,item);
      }
    },
    // Build a bounded ROM-only path across already-hot control-flow edges.
    // The path is straight-line, not a CFG: unexpected branches/returns exit.
    // Keep each segment's real guest address for stack and cycle semantics.
    makeRegion(memory, pc, hot, preferredExit=-1) {
      if(pc<0x8000||pc>=0xfc00)return null;
      const {map,branch,modeSize,rmwOps}=this.opcodes||this.initOpcodes();
      const singles=new Set([0xea,0xaa,0xa8,0x8a,0x98,0xe8,0xc8,0xca,0x88,
        0x18,0x38,0xb8,0xd8,0xf8,0x0a,0x4a,0x2a,0x6a,0xba,0x9a,0x48,0x08,
        0x68,0x60,0x20,0x4c]);
      const bytes=[],addrs=[],edges={},safeReturns={},segments=[{offset:0,addr:pc}],visited=new Set(),returns=[];
      const canFollow=target=>target>=0x8000&&target<0xfc00&&hot[target]>=48&&
                         !visited.has(target)&&segments.length<4&&
                         (segments.length>1||preferredExit<0||target===preferredExit);
      let at=pc,followed=0;
      for(let n=0;n<32&&bytes.length<64;n++){
        if(at<0x8000||at>=0xfc00||visited.has(at))break;
        const op=memory[at],v=memory[at+1],word=v|(memory[at+2]<<8),info=map[op];
        let size=info?modeSize[info[1]]:branch[op]?2:op===0x20||op===0x4c?3:1;
        if((!info&&!branch[op]&&!singles.has(op))||at+size>0xfc00||bytes.length+size>64)break;
        if(info&&info[1]==='abs'&&word>=((info[0][0]==='S'&&info[0]!=='SBC'||
                                                       rmwOps.includes(info[0]))?0x8000:0xfc00))break;
        const offset=bytes.length,next=at+size;
        visited.add(at);
        for(let j=0;j<size;j++){bytes.push(memory[at+j]);addrs.push(at+j);}
        // Track whether each inlined return address is still provably
        // intact. Zero-page stores and direct writes outside stack page
        // cannot touch it; any ambiguous write or stack mutation invalidates
        // the proof (but does not prevent ordinary guarded RTS inlining).
        if([0x9a,0x48,0x08,0x68].includes(op) ||
           (info&&(info[0][0]==='S'&&info[0]!=='SBC'||rmwOps.includes(info[0]))&&
            !['zp','zpx','zpy'].includes(info[1])&&
            (info[1]!=='abs'||(word>=0x100&&word<0x200)))){
          for(const frame of returns)frame.clean=false;
        }
        let target=next,kind=null;
        if(op===0x20){
          if(returns.length<2&&canFollow(word)&&word!==next){
            returns.push({pc:next,clean:true});target=word;kind='call';
          }else break;
        }else if(op===0x4c){
          if(canFollow(word)&&word!==next){target=word;kind='jump';}else break;
        }else if(op===0x60){
          if(returns.length&&canFollow(returns[returns.length-1].pc)){
            const frame=returns.pop();
            if(frame.clean)safeReturns[offset]=true;
            target=frame.pc;kind='return';
          }else break;
        }else if(branch[op]){
          const dest=(next+(v<128?v:v-256))&65535;
          if(dest===pc)break; // preserve native-style self-loop collapse
          if(dest!==next&&canFollow(dest)&&(segments.length===1&&preferredExit===dest||hot[next]<48)){target=dest;kind='taken';}
        }
        if(kind){
          edges[offset]=kind;
          segments.push({offset:bytes.length,addr:target});
          followed++;
        }
        at=target;
      }
      // If the last followed edge had no decodable successor, discard it.
      while(segments.length>1&&segments[segments.length-1].offset===bytes.length){
        segments.pop();followed--;
      }
      if(!followed)return null;
      return {bytes:Uint8Array.from(bytes),addrs,edges,segments,safeReturns};
    },
    compile(bytes, pc, fixedMap=false, linkForward=false, chainFlags=false, facts=null, region=null, liveness=true, fragmentOnly=false, capture=false, prefix=false, epochGuard=false) {
      // Prefixes have observable state at every instruction boundary.
      if(prefix&&(region||linkForward||liveness||fragmentOnly||capture))return null;
      // Parameters: scratch pointer and cycle budget.
      const A=2,X=3,Y=4,P=5,PC=6,REM=7,RD=8,WR=9,RL=10,WL=11;
      const ADDR=12,VAL=13,TMP=14,BASE=15,S=16,NZ=17;
      const u=this.uleb,s=this.sleb;
      let reads=0,writes=0,tracking=true;
      const c=n=>[0x41,...s(n)];
      const get=n=>{if(tracking)reads|=1<<n;return [0x20,n];};
      const set=n=>{if(tracking)writes|=1<<n;return [0x21,n];};
      const tee=n=>{if(tracking)writes|=1<<n;return [0x22,n];};
      const and=0x71,or=0x72,xor=0x73,add=0x6a,sub=0x6b,shl=0x74,shr=0x76;
      const eq=0x46,ne=0x47,ltu=0x49,geu=0x4f,eqz=0x45,mul=0x6c,divu=0x6e;
      const LN=1<<NZ,LC=1<<18,LV=1<<19,LD=1<<20;
      const ALL=(1<<A)|(1<<X)|(1<<Y)|(1<<S)|LN|LC|LV|LD;
      const out=[];
      const emit=(...a)=>this.append(out,a);
      const chunks=[];
      let currentChunk=null;
      const forwardTargets=new Set();
      let cachedIndirect=-1;
      let i=0,count=0,cycles=0,extra=0,maxCycles=0,loop=false;
      let terminal=false,finished=false;
      const addrAt=offset=>region?(offset<region.addrs.length?region.addrs[offset]:
                          region.addrs[region.addrs.length-1]+1):pc+offset;
      const edgeAt=(offset,size)=>region&&offset+size<bytes.length?region.edges[offset]:null;
      const segmentStarts=region?new Set(region.segments.map(seg=>seg.offset)):null;
      // Facts come from the native JIT's value analysis, reset at possible
      // forward-branch joins. They describe instruction ENTRY, never results.
      const known=r=>facts&&r>=A&&r<=Y?facts[i*5+r-A]:-1;
      const reg=r=>known(r)>=0?c(known(r)):get(r);
      const carry=()=>facts&&facts[i*5+3]>=0?c(facts[i*5+3]):[get(P),c(1),and];
      // Lazily represent N/Z by the last 8-bit result. Bit 8 preserves
      // an independent N (BIT or an incoming status with both N and Z).
      // Emit the original code first; record only pure, stack-balanced
      // result/flag expressions that a later liveness pass may replace.
      const optional=(mask,...parts)=>{
        const start=out.length;emit(parts);
        if(liveness)currentChunk.edits.push({start,end:out.length,mask});
      };
      const result=(r,expr)=>{
        const start=out.length;emit(expr,tee(r),set(NZ));
        if(liveness)currentChunk.edits.push({start,end:out.length,result:r,expr});
      };
      const nz=r=>optional(LN,get(r),set(NZ));
      const packedFlags=()=>[get(P),c(0x7d),and,
                             get(NZ),c(128),geu,c(7),shl,or,
                             get(NZ),c(255),and,eqz,c(1),shl,or];
      const flag=(mask,enable)=>optional(mask===1?LC:mask===64?LV:LD,
                                      get(P),c(enable?mask:255^mask),
                                      enable?or:and,set(P));
      const transfer=(src,dst)=>result(dst,reg(src));
      const adjust=(r,d)=>result(r,known(r)>=0?c((known(r)+d)&255):
                                [get(r),c(d),add,c(255),and]);
      const finish=(next,spent)=>emit(c(next),set(PC),get(REM),c(spent),sub,set(REM));
      // An instruction-level guard may return just the valid prefix. Any
      // dynamic penalties from previous instructions were already deducted.
      const guard=condition=>{
        currentChunk.guard=true;
        emit(condition,0x04,0x40);
        finish(addrAt(i),cycles);
        emit(0x0c,-1,0x0b); // patched exit depth after trace linking
      };
      const load8=(base,addr)=>[get(base),...addr,add,0x2d,0,0];
      const writeGuard=direct=>{
        if(!fixedMap || direct===null)
          guard([...get(ADDR),...(fixedMap?c(0x8000):get(WL)),geu]);
        // Guard against any possible overlap with this block's code bytes.
        // Conservative maximum decoded range, even if the block ends earlier.
        if (pc<0x8000 && (direct===null || (direct>=pc && direct<pc+bytes.length))) {
          guard([...get(ADDR),...c(pc),sub,...c(bytes.length),ltu]);
        }
      };
      let direct=null;
      const read8=mask=>{
        const expr=direct===null?load8(RD,get(ADDR)):[get(RD),0x2d,0,u(direct)];
        if(mask)optional(mask,expr,set(VAL));
        else emit(expr,set(VAL));
      };
      const store8=r=>{
        if(direct===null) emit(get(WR),get(ADDR),add,reg(r),0x3a,0,0);
        else emit(get(WR),reg(r),0x3a,0,u(direct));
      };
      // Stack always resides below compiled code, and uses the write mapping
      // for both reads and writes just like the C interpreter.
      const push=expr=>{
        emit(get(WR),c(256),add,get(S),add,expr,0x3a,0,0,
             get(S),c(1),sub,c(255),and,set(S));
      };
      const pop=r=>{
        emit(get(S),c(1),add,c(255),and,set(S),
             load8(WR,[...get(S),...c(256),add]),set(r));
      };
      const decimalGuard=()=>guard([...get(P),...c(8),and]);
      const compare=r=>{
        optional(LN,reg(r),get(VAL),sub,c(255),and,set(TMP));
        optional(LC,get(P),c(0x7c),and,reg(r),get(VAL),geu,or,set(P));
        nz(TMP);
      };
      const arithmetic=subtract=>{
        // ADC/SBC compute the sum once. C and V are independent outputs;
        // neither needs to be materialized if a later instruction kills it.
        const oldA=reg(A);
        if(subtract) optional((1<<A)|LN|LC|LV,get(VAL),c(255),xor,set(VAL));
        optional((1<<A)|LN|LC|LV,oldA,get(VAL),add,carry(),add,set(TMP));
        const carryOut=[get(TMP),c(8),shr];
        const overflowOut=[oldA,get(TMP),xor,get(VAL),get(TMP),xor,and,c(128),and,c(1),shr];
        const start=out.length;
        emit(get(P),c(0x3c),and,carryOut,or,overflowOut,or,set(P));
        if(liveness)currentChunk.edits.push({start,end:out.length,carryOut,overflowOut});
        result(A,[get(TMP),c(255),and]);
      };
      const shift=(op,r,n=1)=>{
        if(n>1){
          if(op==='ROL'||op==='ROR'){
            optional((1<<r)|LN|LC,carry(),c(8),shl,reg(r),or,set(TMP),
                 get(TMP),c(n),op==='ROL'?shl:shr,
                 get(TMP),c(9-n),op==='ROL'?shr:shl,or,c(511),and,set(TMP));
            optional(LC,get(P),c(254),and,get(TMP),c(8),shr,or,set(P));
            result(r,[get(TMP),c(255),and]);
          }else{
            optional(LC,get(P),c(254),and,reg(r),c(op==='ASL'?8-n:n-1),shr,c(1),and,or,set(P));
            result(r,[reg(r),c(n),op==='ASL'?shl:shr,c(255),and]);
          }
          return;
        }
        if(op==='ROL'||op==='ROR'){
          if(r===A)optional((1<<A)|LN|LC,carry(),set(TMP));
          else emit(carry(),set(TMP));
        }
        const right=op==='LSR'||op==='ROR';
        optional(LC,get(P),c(254),and,get(r),c(right?1:128),and,
                 right?[]:[c(7),shr],or,set(P));
        const expr=[get(r),c(1),right?shr:shl,c(255),and];
        if(op==='ROL')expr.push(get(TMP),or);
        if(op==='ROR')expr.push(get(TMP),c(7),shl,or);
        result(r,expr);
      };
      const {branch,map,rmwOps,modeSize,modeCycles,mergeable,effects,pure}=this.opcodes || this.initOpcodes();
      // Native loop-collapse patterns: a single index update with optional
      // NOPs, and BNE back to the entry. INX/INY are symmetric extensions.
      const delayOp=end=>{
        let counter=0;
        for(let j=0;j<end;j++){
          const op=bytes[j];
          if(op===0xea)continue;
          if(counter||![0xca,0x88,0xe8,0xc8].includes(op))return 0;
          counter=op;
        }
        return counter;
      };
      // Polling loops contain only direct LDA/CMP. Require that any LDA
      // precede the first CMP, so A/flags/branch outcome are already at a
      // fixed point after one iteration. No CLI/SEI or peripheral reads.
      const pollingLoop=end=>{
        if(!fixedMap||!end)return false;
        let sawCmp=false;
        for(let j=0;j<end;){
          const info=map[bytes[j]];
          if(!info)return false;
          const [name,mode]=info;
          if(!['imm','zp','abs'].includes(mode))return false;
          if(name==='CMP')sawCmp=true;
          else if(name!=='LDA'||sawCmp)return false;
          if(mode==='abs'&&(bytes[j+1]|(bytes[j+2]<<8))>=0xfc00)return false;
          j+=modeSize[mode];
        }
        return true;
      };
      // Strict timer contract: execute floor((remaining-1)/takenCycles)
      // whole iterations at most. A terminating BNE costs one or two
      // cycles less; retain the current conservative per-iteration bound.
      const collapseDelay=(op,next,takenCycles,branchSavings)=>{
        const r=(op===0xca||op===0xe8)?X:Y;
        const up=op===0xe8||op===0xc8;
        emit(get(REM),c(1),sub,c(takenCycles),divu,set(TMP));
        if(up)emit(c(256),get(r),sub,set(VAL));
        else emit(get(r),c(1),sub,c(255),and,c(1),add,set(VAL));
        emit(get(TMP),get(VAL),geu,0x04,0x40,
             c(0),tee(r),set(NZ),c(next),set(PC),
             get(REM),get(VAL),c(takenCycles),mul,sub,c(branchSavings),add,set(REM),
             0x05,
             get(r),get(TMP),up?add:sub,c(255),and,tee(r),set(NZ),c(pc),set(PC),
             get(REM),get(TMP),c(takenCycles),mul,sub,set(REM),0x0b);
      };
      const collapsePoll=takenCycles=>{
        emit(get(REM),get(REM),c(1),sub,c(takenCycles),divu,c(takenCycles),mul,sub,set(REM));
      };
      const address=(mode,val,word)=>{
        let page=false;
        if(mode==='zp'||mode==='abs') emit(c(mode==='zp'?val:word),set(ADDR));
        else if(mode==='zpx'||mode==='zpy'){
          emit(c(val),reg(mode==='zpx'?X:Y),add,c(255),and,set(ADDR));
        }else if(mode==='abx'||mode==='aby'){
          cachedIndirect=-1;
          emit(c(word),set(BASE),get(BASE),reg(mode==='abx'?X:Y),add,c(65535),and,set(ADDR));
          page=true;
        }else{
          // Native eliminate_mode_loads: reuse the common zero-page base
          // pointer for repeated (zp),Y accesses. Invalidate conservatively
          // at joins, BASE clobbers and any potentially aliasing write.
          if(mode!=='idy'||cachedIndirect!==val){
            emit(c(val));
            if(mode==='idx') emit(reg(X),add,c(255),and);
            emit(set(TMP),load8(RD,get(TMP)),load8(RD,[...get(TMP),...c(1),add,...c(255),and]),
                 c(8),shl,or,set(BASE));
            cachedIndirect=mode==='idy'?val:-1;
          }
          emit(get(BASE));
          if(mode==='idy'){emit(reg(Y),add,c(65535),and);page=true;}
          emit(set(ADDR));
        }
        return page;
      };
      while(i<bytes.length&&count<32&&!terminal){
        if(forwardTargets.has(addrAt(i))||(segmentStarts&&segmentStarts.has(i)))cachedIndirect=-1;
        const op=bytes[i],val=bytes[i+1],word=val|(bytes[i+2]<<8);
        const instPC=addrAt(i);
        const chunk={pc:instPC,cycles,start:out.length,edits:[],effect:effects[op]};
        const entryExtra=extra;
        currentChunk=chunk;
        chunk.pure=pure.has(op);
        let size=1,ncycles=2,merged=1;
        const info=map[op];
        if(info){
          const [name,mode]=info;
          size=modeSize[mode];
          if(i+size>bytes.length) break;
          const writing=name[0]==='S'&&name!=='SBC';
          const rmw=rmwOps.includes(name);
          const isZp=mode==='zp'||mode==='zpx'||mode==='zpy';
          if(mode==='abs'&&word>=(writing||rmw?0x8000:0xfc00)) break;
          if((name==='ADC'||name==='SBC')&&(!facts||facts[i*5+4]!==0)) decimalGuard();
          ncycles=modeCycles[mode];
          direct=mode==='zp'?val:mode==='abs'?word:null;
          if(mode==='imm') optional(chunk.effect[1],c(val),set(VAL));
          else{
            const staticOverlap=pc<0x8000&&direct!==null&&direct>=pc&&direct<pc+bytes.length;
            const page=(fixedMap&&direct!==null&&!staticOverlap)?false:address(mode,val,word);
            if(writing||rmw){
              if(!isZp) writeGuard(direct);
              // ZP cannot overlap compiled code (PC >= &200).
            } else if(!isZp && (!fixedMap || direct===null))
              guard([...get(ADDR),...(fixedMap?c(0xfc00):get(RL)),geu]);
            if(!writing) read8(rmw?0:chunk.effect[1]);
            if(page){
              if(writing) ncycles++;
              else{
                const index=known(mode==='abx'?X:Y);
                if(mode!=='idy'&&index>=0) ncycles+=((word&255)+index)>255?1:0;
                else if(index!==0&&(mode==='idy'||(word&255)!==0)){
                  emit(get(REM),get(BASE),get(ADDR),xor,c(0xff00),and,eqz,eqz,sub,set(REM));
                  extra++;
                }
              }
            }
            if(rmw) ncycles+=2;
          }
          switch(name){
            case 'LDA': transfer(VAL,A);break;
            case 'LDX': transfer(VAL,X);break;
            case 'LDY': transfer(VAL,Y);break;
            case 'STA': store8(A);break;
            case 'STX': store8(X);break;
            case 'STY': store8(Y);break;
            case 'ORA': case 'AND': case 'EOR':
              result(A,[reg(A),get(VAL),name==='ORA'?or:name==='AND'?and:xor]);break;
            case 'ADC': arithmetic(false);break;
            case 'SBC': arithmetic(true);break;
            case 'CMP': compare(A);break;
            case 'CPX': compare(X);break;
            case 'CPY': compare(Y);break;
            case 'BIT':
              optional(LV,get(P),c(0xbf),and,get(VAL),c(0x40),and,or,set(P));
              optional(LN,get(VAL),c(128),and,c(1),shl,reg(A),get(VAL),and,or,set(NZ));break;
            case 'INC': adjust(VAL,1);store8(VAL);break;
            case 'DEC': adjust(VAL,-1);store8(VAL);break;
            default: shift(name,VAL);store8(VAL);break;
          }
          if((writing||rmw)&&cachedIndirect>=0&&
             (direct===null||direct===cachedIndirect||direct===((cachedIndirect+1)&255)))
            cachedIndirect=-1;
        }else if(branch[op]){
          if(i+2>bytes.length) break;
          size=2;
          const next=instPC+2,target=(next+(val<128?val:val-256))&65535;
          const taken=3+((next>>8)!==(target>>8)?1:0);
          chunk.bound=taken;
          if(target>instPC)forwardTargets.add(target);
          const [mask,on]=branch[op];
          const counter=!prefix&&!region&&target===pc&&op===0xd0?delayOp(i):0;
          if(counter){
            // Replace the already emitted pure loop prefix, retaining its
            // complete byte span and instruction count for invalidation.
            out.length=0;chunks.length=0;reads=0;writes=0;
            chunk.start=0;chunk.pc=pc;chunk.cycles=0;
            maxCycles=cycles+taken;
            collapseDelay(counter,next,maxCycles,taken-2);
            loop=true;terminal=true;finished=true;
            chunks.push(chunk);count++;i+=size;
            continue;
          }
          // A branch only ends the trace on the taken path. The common
          // sequential path remains inside the same generated function.
          if(mask===2) {
            emit(get(NZ),c(255),and,eqz);
            if(!on) emit(eqz);
          } else if(mask===128) {
            emit(get(NZ),c(128),geu);
            if(!on) emit(eqz);
          } else {
            emit(get(P),c(mask),and,eqz);
            if(on) emit(eqz);
          }
          if(edgeAt(i,size)==='taken'){
            chunk.exit=true;
            // Predicted taken path: a non-taken branch is a precise exit.
            emit(eqz,0x04,0x40);
            finish(next,cycles+2);
            emit(0x0c,-1,0x0b);
            maxCycles=Math.max(maxCycles,cycles+2+extra);
            cycles+=taken;
            chunks.push(chunk);count++;i+=size;
            continue;
          }
          emit(0x04,0x40);
          const takenStart=out.length;
          finish(target,cycles+taken);
          maxCycles=Math.max(maxCycles,cycles+taken+extra);
          if(target===pc) {
            if(!prefix&&!region&&[0x90,0xf0,0xd0].includes(op)&&pollingLoop(i))
              collapsePoll(cycles+taken);
            // Preserve efficient self-backedge loops. Stop at the branch
            // when not taken, so its final fallthrough gets a fresh block.
            emit(0x05);
            finish(next,cycles+2);
            emit(0x0b);
            loop=true;terminal=true;finished=true;
          } else {
            emit(0x0c,-1,0x0b); // exit to dispatcher on taken path
            chunk.branch={target,next,taken,start:takenStart,end:out.length-1};
            cycles+=2; // not taken, continue compiling
          }
        }else{
          // The native merge pass caps at 7 identical operations. Do
          // not merge across a possible incoming (linked) branch label.
          if(!prefix&&mergeable.has(op)){
            while(merged<7&&count+merged<32&&i+merged<bytes.length&&
                  bytes[i+merged]===op&&addrAt(i+merged)===instPC+merged&&
                  (!segmentStarts||!segmentStarts.has(i+merged))&&!forwardTargets.has(instPC+merged))merged++;
            size=merged;ncycles=2*merged;
          }
          switch(op){
            case 0xea:break;
            case 0xaa:transfer(A,X);break;case 0xa8:transfer(A,Y);break;
            case 0x8a:transfer(X,A);break;case 0x98:transfer(Y,A);break;
            case 0xe8:adjust(X,merged);break;case 0xc8:adjust(Y,merged);break;
            case 0xca:adjust(X,-merged);break;case 0x88:adjust(Y,-merged);break;
            case 0x18:flag(1,false);break;case 0x38:flag(1,true);break;
            case 0xb8:flag(64,false);break;case 0xd8:flag(8,false);break;
            case 0xf8:flag(8,true);break;
            case 0x0a:shift('ASL',A,merged);break;case 0x4a:shift('LSR',A,merged);break;
            case 0x2a:shift('ROL',A,merged);break;case 0x6a:shift('ROR',A,merged);break;
            case 0xba:transfer(S,X);break;
            case 0x9a:emit(reg(X),set(S));break;
            case 0x48:push(reg(A));ncycles=3;break;
            case 0x08:push([packedFlags(),c(0x30),or]);ncycles=3;break;
            case 0x68:pop(A);nz(A);ncycles=4;break;
            case 0x20: // JSR: push address of final operand, high then low
              if(i+3>bytes.length){terminal=true;continue;}
              size=3;ncycles=6;
              if(region){
                // Same two real writes, including S=0 wrap, with a single
                // final stack-pointer update. Neither write can trigger I/O.
                emit(get(WR),c(256),add,tee(TMP),get(S),add,c((instPC+2)>>8),0x3a,0,0,
                     get(TMP),get(S),c(1),sub,c(255),and,add,c((instPC+2)&255),0x3a,0,0,
                     get(S),c(2),sub,c(255),and,set(S));
              }else{push(c((instPC+2)>>8));push(c((instPC+2)&255));}
              if(edgeAt(i,size)==='call')break;
              finish(word,cycles+ncycles);maxCycles=Math.max(maxCycles,cycles+ncycles+extra);terminal=true;finished=true;break;
            case 0x60: // RTS: pop low/high, increment (including 16-bit wrap)
              ncycles=6;
              if(edgeAt(i,size)==='return'&&region.safeReturns[i]){
                // The in-region JSR wrote both bytes and the path proves
                // no intervening instruction changed them or unbalanced S.
                // The real bytes remain in memory for later guest reads.
                emit(get(S),c(2),add,c(255),and,set(S));
                break;
              }
              pop(TMP);pop(VAL);
              emit(get(TMP),get(VAL),c(8),shl,or,c(1),add,c(65535),and,set(PC));
              if(edgeAt(i,size)==='return'){
                chunk.exit=true;
                // Real stack value can differ (e.g. deliberately edited
                // return address). Commit the RTS before taking the exit.
                emit(get(PC),c(addrAt(i+size)),ne,0x04,0x40,
                     get(REM),c(cycles+ncycles),sub,set(REM),0x0c,-1,0x0b);
                maxCycles=Math.max(maxCycles,cycles+ncycles+extra);
                break;
              }
              emit(get(REM),c(cycles+ncycles),sub,set(REM));
              maxCycles=Math.max(maxCycles,cycles+ncycles+extra);terminal=true;finished=true;break;
            case 0x4c: // absolute JMP, including a self backedge
              if(i+3>bytes.length){terminal=true;continue;}
              size=3;ncycles=3;
              if(edgeAt(i,size)==='jump')break;
              finish(word,cycles+ncycles);
              loop=word===pc;maxCycles=Math.max(maxCycles,cycles+ncycles+extra);terminal=true;finished=true;break;
            default:terminal=true;continue;
          }
        }
        if(!branch[op])chunk.bound=ncycles+extra-entryExtra;
        chunks.push(chunk);
        count+=merged;i+=size;
        if(!branch[op]) cycles+=ncycles;
      }
      if(!count||(!prefix&&count<3&&!(loop&&count>=2))) return null;
      const tail=out.length;
      if(!finished){maxCycles=Math.max(maxCycles,cycles+extra);finish(addrAt(i),cycles);}
      // Forward taken branches that land on a decoded instruction can skip
      // directly to it, retaining local register values. Nested Wasm blocks
      // represent forward labels, with all external exits adjusted for depth.
      // The static prefix cycle count includes skipped instructions; credit
      // those cycles minus the taken-branch penalty. Dynamic page penalties
      // are only charged by instructions actually executed.
      const labels=[];
      if(linkForward&&!region) {
        const byPC=new Map(chunks.map(ch=>[ch.pc,ch]));
        for(const ch of chunks) {
          const br=ch.branch;
          if(!br||br.target<=br.next) continue;
          const dest=byPC.get(br.target);
          if(!dest) continue;
          br.credit=dest.cycles-ch.cycles-br.taken;
          if(br.credit<0) continue;
          br.link=true;
          if(!labels.includes(br.target)) labels.push(br.target);
        }
        labels.sort((a,b)=>a-b);
      }
      // Backwards dataflow over the actual emitted chunks, including
      // linked forward branches. Every dispatcher exit sees all guest
      // values. A guard before an instruction requires its full ENTRY
      // state, even when the successful path immediately overwrites it.
      const replacements=new Map();
      let eliminatedEffects=0,eliminatedBytes=0;
      if(liveness){
        let nextLive=ALL;
        const liveAt=new Map();
        for(let n=chunks.length-1;n>=0;n--){
          const ch=chunks[n];
          let live=nextLive;
          if(ch.exit)live=ALL;
          if(ch.branch)live|=ch.branch.link?(liveAt.get(ch.branch.target)??ALL):ALL;
          for(const edit of ch.edits){
            let replacement=null;
            if(edit.result!==undefined){
              const r=edit.result,guest=r===A||r===X||r===Y;
              const keepR=!guest||!!(live&(1<<r)),keepNZ=!!(live&LN);
              if(!keepR||!keepNZ){
                replacement=keepR?[edit.expr,set(r)]:keepNZ?[edit.expr,set(NZ)]:[];
              }
            }else if(edit.carryOut){
              const keepC=!!(live&LC),keepV=!!(live&LV);
              if(!keepC||!keepV)replacement=keepC?
                [get(P),c(0x7c),and,edit.carryOut,or,set(P)]:keepV?
                [get(P),c(0x3d),and,edit.overflowOut,or,set(P)]:[];
            }else if(!(live&edit.mask))replacement=[];
            if(replacement!==null){
              const flat=[];this.append(flat,replacement);
              replacements.set(edit.start,{end:edit.end,bytes:flat});
              eliminatedEffects++;eliminatedBytes+=edit.end-edit.start-flat.length;
            }
          }
          const [use,def]=ch.effect||[ALL,0];
          // If a pure instruction's complete result is dead, its
          // inputs are dead too. Guarded/addressing/memory effects remain.
          nextLive=ch.guard?ALL:(live&~def)|((ch.pure&&!(live&def))?0:use);
          liveAt.set(ch.pc,nextLive);
        }
      }
      const linked=[];
      const active=labels.slice();
      for(let n=labels.length-1;n>=0;n--) linked.push(0x02,0x40);
      const copy=(start,end)=>{
        for(let n=start;n<end;n++){
          const edit=replacements.size?replacements.get(n):null;
          if(edit){this.append(linked,edit.bytes);n=edit.end-1;}
          else linked.push(out[n]===-1?active.length+2:out[n]);
        }
      };
      for(let n=0;n<chunks.length;n++) {
        const ch=chunks[n],end=n+1<chunks.length?chunks[n+1].start:tail;
        if(active[0]===ch.pc){linked.push(0x0b);active.shift();}
        // Prefix versions have no forward links, merges or collapsed loops.
        // REM already reflects earlier dynamic page-crossing penalties;
        // the static prefix cycles have not yet been deducted.
        if(prefix) this.append(linked,[get(REM),c(ch.cycles+ch.bound),0x4c,0x04,0x40,
          c(ch.pc),set(PC),get(REM),c(ch.cycles),sub,set(REM),0x0c,2,0x0b]);
        const br=ch.branch;
        if(br&&br.link) {
          copy(ch.start,br.start);
          if(br.credit) linked.push(...get(REM),...c(br.credit),add,...set(REM));
          linked.push(0x0c,active.indexOf(br.target)+1);
          copy(br.end,end);
        } else copy(ch.start,end);
      }
      copy(tail,out.length);
      // Only transfer registers this block actually uses or changes.
      // A dirty register may be unchanged on an early side exit, so load
      // its incoming value even if no emitted instruction reads it.
      const flagsDirty=!!(writes&((1<<P)|(1<<NZ)));
      const needsNZ=flagsDirty||!!(reads&(1<<NZ));
      if(!chainFlags&&needsNZ)reads|=1<<P;
      const needed=reads|writes;
      tracking=false;
      // A baseline fragment ends at its own Wasm block boundary. Its
      // local numbering, budget and guarded exit contract are identical
      // to standalone code. A fused pair can reuse it without re-decoding
      // semantics or crossing a branch/interrupt deadline.
      const describe=()=>{
        const spans=[];
        for(let j=0;j<i;){
          let n=1;
          while(j+n<i&&addrAt(j+n)===addrAt(j)+n)n++;
          spans.push({pc:addrAt(j),bytes:Uint8Array.from(bytes.slice(j,j+n))});
          j+=n;
        }
        return {pc,length:i,needed,writes,maxCycles,loop,linked,spans,eliminatedEffects,eliminatedBytes};
      };
      if(fragmentOnly)return chainFlags?describe():null;
      const body=[1,16,0x7f]; // locals 2..17
      const b=(...a)=>this.append(body,a);
      // Check the entry budget before any scratch transfer, including
      // the ordinary baseline. The loop backedge below checks subsequent
      // iterations, so there is no duplicate test on the first lap.
      b(get(1),c(prefix?chunks[0].bound:maxCycles),0x4c,0x04,0x40,c(0),0x0f,0x0b);
      let firstLen=i;
      if(region){
        firstLen=1;
        while(firstLen<i&&addrAt(firstLen)===pc+firstLen)firstLen++;
        if(firstLen===i)return null;
        // A tight budget can use the baseline without touching region
        // snapshots or guest registers. Successful regions validate all
        // source bytes themselves, including the first span.
        b(get(0),0x28,2,20,set(RD));
        // Dispatcher sets scratch[11] only after this region has
        // validated its entire source in the current immutable epoch.
        if(epochGuard)b(get(0),0x28,2,44,eqz,0x04,0x40);
        for(let j=0;j<i;){
          let n=1;
          while(n<8&&j+n<i&&addrAt(j+n)===addrAt(j)+n)n++;
          n=n>=8?8:n>=4?4:n>=2?2:1;
          if(n===8){
            let word=0n;
            for(let k=0;k<n;k++)word|=BigInt(bytes[j+k])<<BigInt(8*k);
            b(get(RD),0x29,0,u(addrAt(j)),0x42,this.sleb64(word),0x52);
          }else{
            let word=0;
            for(let k=0;k<n;k++)word|=bytes[j+k]<<(8*k);
            b(get(RD),n===4?0x28:n===2?0x2f:0x2d,0,u(addrAt(j)),c(word),ne);
          }
          b(0x04,0x40,c(-1),0x0f,0x0b);
          j+=n;
        }
        if(epochGuard)b(0x0b);
      }
      const loadState=(r,offset)=>{if(needed&(1<<r))b(get(0),0x28,2,offset,set(r));};
      for(let r=A;r<=PC;r++)loadState(r,(r-A)*4);
      for(let r=region?WR:RD;r<=WL;r++)loadState(r,(r-RD+5)*4);
      loadState(S,36);
      // Production dispatch keeps lazy N/Z in the shared scratch state
      // across blocks, packing it only at the interpreter boundary.
      if(chainFlags)loadState(NZ,40);
      else if(needsNZ)b(get(P),c(128),and,c(1),shl,get(P),c(2),and,eqz,or,set(NZ));
      b(get(1),set(REM),0x02,0x40,0x03,0x40);
      b(linked);
      if(loop&&!prefix) b(get(PC),c(pc),eq,get(REM),c(maxCycles),0x4a,and,0x0d,0);
      b(0x0b,0x0b);
      for(let r=A;r<=PC;r++) {
        if(r===P&&!chainFlags?flagsDirty:!!(writes&(1<<r)))
          b(get(0),r===P&&!chainFlags?packedFlags():get(r),0x36,2,(r-A)*4);
      }
      if(writes&(1<<S))b(get(0),get(S),0x36,2,36);
      if(chainFlags&&(writes&(1<<NZ)))b(get(0),get(NZ),0x36,2,40);
      b(get(1),get(REM),sub,0x0b);
      const section=(id,payload)=>[id,...u(payload.length),...payload];
      const module=new Uint8Array([
        0,97,115,109,1,0,0,0,
        ...section(1,[1,0x60,2,0x7f,0x7f,1,0x7f]),
        ...section(2,[1,1,109,1,109,2,0,0]),
        ...section(3,[1,0]),
        ...section(7,[1,1,114,0,0]),
        ...section(10,[1,...u(body.length),...body])
      ]);
      // Scratch ABI access masks, used only by the dispatcher profiler.
      // The region's early source check always reads RD, before any
      // CPU registers are loaded. Budget rejects/stale exits are counted
      // separately by C.
      const cpuMask=(0x1f<<A)|(1<<S)|(chainFlags?1<<NZ:0);
      const mapMask=0xf<<RD;
      const stateLoads=(needed&(cpuMask|mapMask))|(region?1<<RD:0);
      const stateStores=(writes&cpuMask)|(!chainFlags&&flagsDirty?1<<P:0);
      return {module,length:firstLen,region:!!region,maxCycles,eliminatedEffects,eliminatedBytes,stateLoads,stateStores,fragment:capture?describe():null};
    },
    // Fuse an observed pair of independently compiled ROM baselines.
    // Both fragments retain their own entry facts, internal labels,
    // cycle/side-exit checks and real guest PC. No Wasm table reference
    // is cached, so invalidated/recycled functions cannot be called.
    compilePair(first,pc,firstFacts,second,target,secondFacts,liveness=false) {
      if(pc<0x8000||target<0x8000||pc===target||
         pc+first.length>0xfc00||target+second.length>0xfc00)return null;
      const a=this.compile(first,pc,true,true,true,firstFacts,null,liveness,true);
      const z=this.compile(second,target,true,true,true,secondFacts,null,liveness,true);
      if(!a||!z||a.length!==first.length||z.length!==second.length)return null;
      return this.compilePairFragments(a,z);
    },
    compilePairFragments(a,z) {
      if(!a||!z||a.loop||a.pc===z.pc)return null;
      const pc=a.pc,target=z.pc;
      for(const f of [a,z])for(const span of f.spans)
        if(span.pc<0x8000||span.pc+span.bytes.length>0xfc00)return null;
      const A=2,P=5,PC=6,REM=7,RD=8,WR=9,WL=11,S=16,NZ=17,SAVED=18;
      const u=this.uleb,s=this.sleb,c=n=>[0x41,...s(n)],get=n=>[0x20,n],set=n=>[0x21,n];
      const needed=a.needed|z.needed|(1<<RD),writes=a.writes|z.writes;
      const bound=a.maxCycles+Math.max(z.maxCycles,8);
      const body=[1,17,0x7f]; // locals 2..18
      const b=(...p)=>this.append(body,p);
      // C also skips a pair on a tight budget. Retain a standalone
      // defensive check for every entry, before code/state loads.
      b(get(1),c(bound),0x4c,0x04,0x40,c(0),0x0f,0x0b);
      b(get(0),0x28,2,20,set(RD));
      const validate=(bytes,start)=>{
        for(let j=0;j<bytes.length;){
          const n=bytes.length-j>=8?8:bytes.length-j>=4?4:bytes.length-j>=2?2:1;
          if(n===8){
            let w=0n;
            for(let k=0;k<n;k++)w|=BigInt(bytes[j+k])<<BigInt(8*k);
            b(get(RD),0x29,0,u(start+j),0x42,this.sleb64(w),0x52);
          }else{
            let w=0;
            for(let k=0;k<n;k++)w|=bytes[j+k]<<(8*k);
            b(get(RD),n===4?0x28:n===2?0x2f:0x2d,0,u(start+j),c(w),0x47);
          }
          b(0x04,0x40,c(-1),0x0f,0x0b);
          j+=n;
        }
      };
      // ROM blocks cannot write either code span or remap memory;
      // both snapshots therefore remain valid throughout this pair.
      for(const f of [a,z])for(const span of f.spans)validate(span.bytes,span.pc);
      const load=(r,offset)=>{if(needed&(1<<r))b(get(0),0x28,2,offset,set(r));};
      for(let r=A;r<=PC;r++)load(r,(r-A)*4);
      for(let r=WR;r<=WL;r++)load(r,(r-RD+5)*4);
      load(S,36);load(NZ,40);
      b(get(1),set(REM));
      const fragment=(f,addr)=>{
        b(0x02,0x40,0x03,0x40,get(REM),c(f.maxCycles),0x4c,0x0d,1);
        b(f.linked);
        if(f.loop)b(get(PC),c(addr),0x46,0x0d,0);
        b(0x0b,0x0b);
      };
      fragment(a,pc);
      b(get(REM),set(SAVED));
      // A prefix guard or unexpected branch must return normally. The
      // dispatcher would also refuse another block at remaining <= 8.
      b(get(PC),c(target),0x46,get(REM),c(Math.max(z.maxCycles,8)),0x4a,0x71,
        get(REM),get(1),0x48,0x71,0x04,0x40);
      fragment(z,target);
      b(0x0b);
      const save=(r,offset)=>{if(writes&(1<<r))b(get(0),get(r),0x36,2,offset);};
      for(let r=A;r<=PC;r++)save(r,(r-A)*4);
      save(S,36);save(NZ,40);
      // Diagnostic number of blocks with positive progress (0/1/2).
      // Only the pair ABI accesses the extra scratch word.
      b(get(0),get(SAVED),get(1),0x48,get(REM),get(SAVED),0x48,0x6a,0x36,2,44);
      // Exact first-fragment cycles, so C can preserve region feedback
      // and account for region vs baseline guest work.
      b(get(0),get(1),get(SAVED),0x6b,0x36,2,48);
      b(get(1),get(REM),0x6b,0x0b);
      const section=(id,payload)=>[id,...u(payload.length),...payload];
      const module=new Uint8Array([0,97,115,109,1,0,0,0,
        ...section(1,[1,0x60,2,0x7f,0x7f,1,0x7f]),
        ...section(2,[1,1,109,1,109,2,0,0]),
        ...section(3,[1,0]),...section(7,[1,1,114,0,0]),
        ...section(10,[1,...u(body.length),...body])]);
      return {module,bound,firstMax:a.maxCycles,secondMax:z.maxCycles,
              stateLoads:needed&((0x1f<<A)|(0xf<<RD)|(1<<S)|(1<<NZ)),
              stateStores:writes&((0x1f<<A)|(1<<S)|(1<<NZ)),
              eliminatedEffects:a.eliminatedEffects+z.eliminatedEffects,
              eliminatedBytes:a.eliminatedBytes+z.eliminatedBytes};
    },
    // A closed observed path through already-compiled ROM fragments.
    // Verify the union of code snapshots once; retain the guest locals
    // across fragments AND across bounded laps. Each fragment keeps its
    // original entry facts, branch labels and exact timer/guard checks.
    compileCycleFragments(fragments) {
      const n=fragments.length;
      if(n<2||n>4||fragments.some(f=>!f)||
         new Set(fragments.map(f=>f.pc)).size!==n)return null;
      const source=new Map();
      for(const f of fragments)for(const span of f.spans){
        if(span.pc<0x8000||span.pc+span.bytes.length>0xfc00)return null;
        for(let j=0;j<span.bytes.length;j++){
          const p=span.pc+j,v=span.bytes[j];
          if(source.has(p)&&source.get(p)!==v)return null;
          source.set(p,v);
        }
      }
      const spans=[];
      for(const p of [...source.keys()].sort((a,b)=>a-b)){
        let span=spans[spans.length-1];
        if(!span||span.pc+span.bytes.length!==p){
          span={pc:p,bytes:[]};spans.push(span);
        }
        span.bytes.push(source.get(p));
      }
      const A=2,PC=6,REM=7,RD=8,WR=9,WL=11,S=16,NZ=17;
      const START=18,LIMIT=19,LAP=20,COUNTS=21,SUMS=21+n;
      const u=this.uleb,s=this.sleb,c=v=>[0x41,...s(v)],get=r=>[0x20,r],set=r=>[0x21,r],tee=r=>[0x22,r];
      let needed=1<<RD,writes=0,bound=0;
      for(const f of fragments){needed|=f.needed;writes|=f.writes;bound+=Math.max(f.maxCycles,8);}
      // param0: scratch, param1: remaining budget. scratch[13] is the
      // maximum laps allowed before the earliest adaptive review window.
      const body=[1,19+2*n,0x7f];
      const b=(...p)=>this.append(body,p);
      b(get(1),c(bound),0x4c,0x04,0x40,c(0),0x0f,0x0b);
      b(get(0),0x28,2,52,set(LIMIT));
      b(get(LIMIT),0x45,0x04,0x40,c(0),0x0f,0x0b);
      b(get(0),0x28,2,20,set(RD));
      for(const span of spans){
        const bytes=span.bytes,start=span.pc;
        for(let j=0;j<bytes.length;){
          const k=bytes.length-j>=8?8:bytes.length-j>=4?4:bytes.length-j>=2?2:1;
          if(k===8){
            let w=0n;
            for(let t=0;t<k;t++)w|=BigInt(bytes[j+t])<<BigInt(t*8);
            b(get(RD),0x29,0,u(start+j),0x42,this.sleb64(w),0x52);
          }else{
            let w=0;
            for(let t=0;t<k;t++)w|=bytes[j+t]<<(t*8);
            b(get(RD),k===4?0x28:k===2?0x2f:0x2d,0,u(start+j),c(w),0x47);
          }
          b(0x04,0x40,c(-1),0x0f,0x0b);
          j+=k;
        }
      }
      const load=(r,offset)=>{if(needed&(1<<r))b(get(0),0x28,2,offset,set(r));};
      for(let r=A;r<=PC;r++)load(r,(r-A)*4);
      for(let r=WR;r<=WL;r++)load(r,(r-RD+5)*4);
      load(S,36);load(NZ,40);
      b(get(1),set(REM),0x02,0x40,0x03,0x40); // exit block / lap loop
      for(let i=0;i<n;i++){
        const f=fragments[i],next=fragments[(i+1)%n].pc;
        // Check each original fragment, even when the first fragment
        // had a self-loop or variable-length side exit. On a tight
        // budget resume in the existing dispatcher at this PC.
        b(get(REM),c(Math.max(f.maxCycles,8)),0x4c,0x0d,1,get(REM),set(START));
        b(0x02,0x40,0x03,0x40,get(REM),c(f.maxCycles),0x4c,0x0d,1);
        b(f.linked);
        if(f.loop)b(get(PC),c(f.pc),0x46,0x0d,0);
        b(0x0b,0x0b);
        // Zero progress (guard before first guest instruction) must
        // never cause a repeat or count as a successful dispatch.
        b(get(REM),get(START),0x46,0x0d,1);
        b(get(COUNTS+i),c(1),0x6a,set(COUNTS+i),
          get(SUMS+i),get(START),get(REM),0x6b,0x6a,set(SUMS+i));
        b(get(PC),c(next),0x47,0x0d,1);
      }
      b(get(LAP),c(1),0x6a,tee(LAP),get(LIMIT),0x49,
        get(REM),c(Math.max(fragments[0].maxCycles,8)),0x4a,0x71,0x0d,0,0x0b,0x0b);
      const save=(r,offset)=>{if(writes&(1<<r))b(get(0),get(r),0x36,2,offset);};
      for(let r=A;r<=PC;r++)save(r,(r-A)*4);
      save(S,36);save(NZ,40);
      // Counts/cycle sums for each original fragment, not each guest
      // instruction. These words retain exact adaptive-region feedback.
      for(let i=0;i<n;i++){
        b(get(0),get(COUNTS+i),0x36,2,56+4*i);
        b(get(0),get(SUMS+i),0x36,2,72+4*i);
      }
      b(get(1),get(REM),0x6b,0x0b);
      const section=(id,payload)=>[id,...u(payload.length),...payload];
      return {module:new Uint8Array([0,97,115,109,1,0,0,0,
        ...section(1,[1,0x60,2,0x7f,0x7f,1,0x7f]),
        ...section(2,[1,1,109,1,109,2,0,0]),...section(3,[1,0]),
        ...section(7,[1,1,114,0,0]),...section(10,[1,...u(body.length),...body])]),
        bound,stateLoads:needed&((0x1f<<A)|(0xf<<RD)|(1<<S)|(1<<NZ)),
        stateStores:writes&((0x1f<<A)|(1<<S)|(1<<NZ))};
    }
  },
  wasmjit_compile__deps:['$beebWasmJit','$addFunction'],
  wasmjit_compile(ptr,pc,available,lenPtr,factsPtr,hotPtr,tryRegion,regionBytesPtr,preferredExit,liveness,eliminatedPtr,profilePtr,capture,epochGuard){
    if(beebWasmJit.disabled)return 0;
    try{
      let block=null;
      const base=ptr-pc;
      const region=tryRegion?beebWasmJit.makeRegion(HEAPU8.subarray(base,base+65536),pc,
                                          HEAPU8.subarray(hotPtr,hotPtr+65536),preferredExit):null;
      if(region){
        HEAPU8.set(region.bytes,regionBytesPtr);
        const [lo,hi]=beebWasmJit.regionTakenMask(region);
        _wasm_jit_analyze_region(regionBytesPtr,region.bytes.length,factsPtr,lo,hi);
        block=beebWasmJit.compile(region.bytes,pc,true,false,true,
           HEAP32.subarray(factsPtr>>2,(factsPtr>>2)+region.bytes.length*5),region,!!liveness,false,!!capture,false,!!epochGuard);
      }
      if(tryRegion&&!block)return 0;
      if(!block)block=beebWasmJit.compile(HEAPU8.subarray(ptr,ptr+available),pc,true,true,true,
                                      HEAP32.subarray(factsPtr>>2,(factsPtr>>2)+available*5),null,!!liveness,false,!!capture);
      if(!block)return 0;
      const instance=new WebAssembly.Instance(new WebAssembly.Module(block.module),{m:{m:wasmMemory}});
      const index=addFunction(instance.exports.r,'iii');
      if(block.fragment){
        if(!beebWasmJit.fragments)beebWasmJit.fragments=new Map();
        beebWasmJit.fragments.set(index,block.fragment);
      }
      HEAPU32[lenPtr>>2]=block.length|(block.region?256|(block.maxCycles<<9):0);
      HEAPU32[eliminatedPtr>>2]=block.eliminatedEffects;
      HEAPU32[(eliminatedPtr>>2)+1]=block.eliminatedBytes;
      if(profilePtr){
        HEAPU32[profilePtr>>2]=block.stateLoads;
        HEAPU32[(profilePtr>>2)+1]=block.stateStores;
        HEAPU32[(profilePtr>>2)+2]=block.maxCycles;
      }
      return index;
    }catch(error){
      console.warn('WASM JIT compilation stopped: '+error);
      beebWasmJit.disabled=true;
      return 0;
    }
  },
  wasmjit_compile_prefix__deps:['$beebWasmJit','$addFunction'],
  wasmjit_compile_prefix(ptr,pc,len,factsPtr,meta){
    if(beebWasmJit.disabled)return 0;
    try{
      const block=beebWasmJit.compile(HEAPU8.subarray(ptr,ptr+len),pc,true,false,true,
        HEAP32.subarray(factsPtr>>2,(factsPtr>>2)+len*5),null,false,false,false,true);
      if(!block)return 0;
      const instance=new WebAssembly.Instance(new WebAssembly.Module(block.module),{m:{m:wasmMemory}});
      HEAPU32[meta>>2]=block.stateLoads; HEAPU32[(meta>>2)+1]=block.stateStores;
      return addFunction(instance.exports.r,'iii');
    }catch(error){console.warn('WASM prefix compilation failed: '+error);return 0;}
  },
  wasmjit_compile_pair__deps:['$beebWasmJit','$addFunction'],
  wasmjit_compile_pair(firstIndex,secondIndex,meta){
    if(beebWasmJit.disabled)return 0;
    try{
      const block=beebWasmJit.compilePairFragments(beebWasmJit.fragments?.get(firstIndex),
                                                  beebWasmJit.fragments?.get(secondIndex));
      if(!block)return 0;
      const instance=new WebAssembly.Instance(new WebAssembly.Module(block.module),{m:{m:wasmMemory}});
      const index=addFunction(instance.exports.r,'iii');
      HEAPU32[meta>>2]=block.bound;
      HEAPU32[(meta>>2)+1]=block.stateLoads;
      HEAPU32[(meta>>2)+2]=block.stateStores;
      HEAPU32[(meta>>2)+3]=block.eliminatedEffects;
      HEAPU32[(meta>>2)+4]=block.eliminatedBytes;
      return index;
    }catch(error){
      console.warn('WASM JIT pair compilation failed: '+error);
      return 0;
    }
  },
  wasmjit_compile_cycle__deps:['$beebWasmJit','$addFunction'],
  wasmjit_compile_cycle(indices,count,meta){
    if(beebWasmJit.disabled||!beebWasmJit.fragments)return 0;
    try{
      const fragments=Array.from(HEAPU32.subarray(indices>>2,(indices>>2)+count),
                            i=>beebWasmJit.fragments.get(i));
      const block=beebWasmJit.compileCycleFragments(fragments);
      if(!block)return 0;
      const instance=new WebAssembly.Instance(new WebAssembly.Module(block.module),{m:{m:wasmMemory}});
      const index=addFunction(instance.exports.r,'iii');
      HEAPU32[meta>>2]=block.bound;
      HEAPU32[(meta>>2)+1]=block.stateLoads;
      HEAPU32[(meta>>2)+2]=block.stateStores;
      return index;
    }catch(error){
      console.warn('WASM cyclic JIT compilation failed: '+error);
      return 0;
    }
  },
  wasmjit_clear__deps:['$removeFunction','$beebWasmJit'],
  wasmjit_clear(index){if(beebWasmJit.fragments)beebWasmJit.fragments.delete(index);removeFunction(index);}
});
