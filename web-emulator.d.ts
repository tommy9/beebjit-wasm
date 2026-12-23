export type Profile = "B" | "B-no-GXR" | "Master";
export type RomLayout = "standard" | "legacy-owlet" | "legacy-native";
export interface LegacySnapshot { RAM:string; CPU6502:{PC:number;A:number;X:number;Y:number;S:number;F:string}; CRTC:number[]; ULAcontrol:number; ULApalette:number[]; }
export interface LegacySnapshotInfo {profile:Profile;romLayout:RomLayout;page:number;partial:true;}
export function legacySnapshotInfo(state:LegacySnapshot):LegacySnapshotInfo;
export type Backend = "interp" | "wasmjit";
export type Pace = "realtime" | "fast" | "turbo-accurate";
export type State = "paused" | "running" | "busy" | "faulted" | "disposed";
export type Optimization = "regions" | "bridge" | "prefix" | "rom-epoch";
export type RomProvider = (path: string) => Promise<Uint8Array>;
export interface Options {
    profile: Profile;
    romLayout?: RomLayout;
    backend?: Backend;
    optimizations?: Optimization[];
    pace?: Pace;
    assets?: URL | RomProvider;
    signal?: AbortSignal;
}
export class EmulatorError extends Error { readonly code: string; }
export type MemoryView = {kind:"program"|"main"|"shadow"|"andy"} | {kind:"bank";bank:number};
export interface VideoState {crtc:Uint8Array;palette:Uint8Array;wrap:number;romsel:number;acccon:number;ulaControl:number;start:number;teletext:boolean;shadow:boolean;}
export interface Registers { a: number; x: number; y: number; s: number; p: number; pc: number; }
export interface RunResult {
    cyclesExecuted: number;
    cycles: number;
    reason: "budget" | "stopped";
}
export interface BasicProgram { bytes: Uint8Array; dialect: "II" | "IV"; }
export interface BasicResult { page: number; top: number; himem: number; bootCycles: number; }
export interface BasicBootOptions { maxCycles?: number; signal?: AbortSignal; }
export interface BasicRunOptions extends BasicBootOptions { start?: boolean; }
export type BbcKey = "A"|"B"|"C"|"D"|"E"|"F"|"G"|"H"|"I"|"J"|"K"|"L"|"M"|"N"|"O"|"P"|"Q"|"R"|"S"|"T"|"U"|"V"|"W"|"X"|"Y"|"Z"|
    "0"|"1"|"2"|"3"|"4"|"5"|"6"|"7"|"8"|"9"|"Space"|"-"|"^"|"@"|"["|"]"|"_"|";"|":"|","|"."|"/"|"\\"|
    "Escape"|"Delete"|"Tab"|"Return"|"Control"|"Shift"|"CapsLock"|"ShiftLock"|"Break"|"Copy"|
    "F0"|"F1"|"F2"|"F3"|"F4"|"F5"|"F6"|"F7"|"F8"|"F9"|"ArrowUp"|"ArrowDown"|"ArrowLeft"|"ArrowRight";
export interface Frame { sequence: number; cycles: number; width: number; height: number; rgba: Uint8ClampedArray; }
export interface DriveStatus { mounted: boolean; spinning: boolean; name?: string; writeProtected?: boolean; }
export interface Machine {
    readonly profile: Profile;
    readonly romLayout: RomLayout;
    readonly backend: Backend;
    readonly basicDialect: "II" | "IV";
    readonly cyclesPerSecond: 2000000;
    readonly cycles: number;
    readonly state: State;
    readonly pace: Pace;
    start(): Promise<void>;
    pause(): Promise<void>;
    reset(options?: { kind?: "power-on" | "break"; autoboot?: boolean }): Promise<void>;
    setPace(pace: Pace): Promise<void>;
    bootBasic(options?: BasicBootOptions): Promise<BasicResult>;
    runBasic(program: BasicProgram, options?: BasicRunOptions): Promise<BasicResult>;
    restoreLegacySnapshot(state:LegacySnapshot, options?:{signal?:AbortSignal;start?:boolean}):Promise<{page:number;partial:true}>;
    runCycles(cycles: number, options?: { signal?: AbortSignal }): Promise<RunResult>;
    peek(address: number, view?: MemoryView): number;
    readMemory(address: number, length: number, view?: MemoryView): Uint8Array;
    getVideoState(): VideoState;
    memoryBanks(): {bank:number;kind:"rom"|"ram"|"empty";rom:string|null}[];
    bankPagedBy(value:number): number;
    captureScreen(): {base:number;bytes:Uint8Array};
    writeMemory(address: number, bytes: Uint8Array): Promise<void>;
    registers(): Registers;
    keyDown(key: BbcKey): void;
    keyUp(key: BbcKey): void;
    releaseKeys(): void;
    mountDisc(drive: 0|1, bytes: Uint8Array, options?: {name?: string; writeProtected?: boolean}): Promise<void>;
    ejectDisc(drive: 0|1): Promise<void>;
    exportDisc(drive: 0|1): Promise<Uint8Array>;
    driveStatus(drive: 0|1): DriveStatus;
    onFrame(listener: (frame: Frame) => void): () => void;
    getFrame(): Frame|null;
    onAudio(listener:(chunk:{sampleRate:44100;samples:Int16Array})=>void):()=>void;
    onState(listener: (state: State) => void): () => void;
    onError(listener: (error: Error) => void): () => void;
    dispose(): Promise<void>;
}
export function createEmulator(options: Options): Promise<Machine>;
