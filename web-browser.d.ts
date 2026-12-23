import type {Machine,BbcKey} from "./emulator.mjs";
export type Layout = "natural"|"physical";
export function attachDisplay(machine:Machine, canvas:HTMLCanvasElement): {detach():void};
export function mapBrowserKey(event:Pick<KeyboardEvent,"key"|"code"|"metaKey"|"isComposing">,layout?:Layout):{key:BbcKey;shift:boolean|null}|null;
export function attachKeyboard(machine:Machine,element:HTMLElement,options?:{layout?:Layout}):{detach():void;releaseKeys():void;setLayout(layout:Layout):void};
export function attachAudio(machine:Machine,options?:{context?:AudioContext;resume?:boolean}):Promise<{flush():void;detach():Promise<void>}>;
