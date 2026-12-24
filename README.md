# BeebJIT WASM

A WebAssembly port of [Chris Evans's BeebJIT](https://github.com/scarybeasts/beebjit)
with a dynamic WASM JIT, a reusable browser emulator API and a standalone
BBC Micro emulator. It supports BBC Model B (with or without GXR) and BBC Master.

- [Browser emulator API](EMULATOR-API.md)
- [Development history and benchmarks](README-WASM.md)
- [Release building, package usage and deployment](RELEASING.md)
- [Licence and attribution](COPYING) · [GPL v3](LICENSE.GPL-3.0) · [Credits](CREDITS)

## Local build

Activate Emscripten 4.0.20, then run:

```sh
WASM_API=1 ./build_emscripten.sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory dist-api
```

Open http://127.0.0.1:8000/ in a browser. The local API build stages the
machine ROMs from the checkout. Use only ROMs that you have permission to
use and distribute. The old SDL-based build includes local test fixtures
and is not intended as a redistributable release.

The reusable package is built separately, without ROMs by default.
No Node.js server, cross-origin isolation headers or remote emulator service
are necessary for static hosting. See RELEASING.md.
