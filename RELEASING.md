# BeebJIT WASM release preparation

Version 0.1.0 is the initial versioned package (emulator ABI 6). The
upstream BeebJIT history is retained. The obsolete SDL builds, their
preloaded media and the extra Imogen disc were removed from the fork's
additional commit history; the existing upstream test fixtures remain
in the source checkout, not the release package.

## Create release archives

Activate Emscripten 4.0.20 and Node.js (24 recommended), then commit
all intended changes. With Python 3 and npm available, run:

```sh
python3 tools/package-release.py
```

This rebuilds the modular API without compiler debugging paths (set
WASM_DEBUG=1 for **local-only** debugging builds). It requires a
clean checkout and fails if known host paths remain. It produces:

* `release/beebjit-wasm-0.1.0.tgz` — npm package
* `release/beebjit-wasm-0.1.0-static.zip` — static website
* `release/package/` — unpacked website and package staging directory

The package includes the complete GPL v3 licence, upstream notices,
runtime notices, exact source commit reference and checksums. Tag the
exact tested source commit for a GitHub release; provide equivalent
access to corresponding source and build instructions. Do not use
the old SDL build or the entire source checkout as a hosted website.

### ROMs

The default release does not redistribute ROM binaries. The local
development build (`dist-api`) stages the existing ROMs to run tests.
For a static site, place separately authorized ROM images at the paths
listed in `ROM-LAYOUT.txt`. An API consumer can instead pass an
`assets` URL or ROM-provider function to `createEmulator` (see the API
documentation). ROM provenance is listed in the two ROM README files;
those notices are not grants of permission.

If you have confirmed redistribution rights, opt into including just
the required 12 ROMs in the package:

```sh
python3 tools/package-release.py --include-roms
```

This produces distinctly named `-with-roms` archives, with the same
package identity/version. No test discs, tapes, sound/demo fixtures,
or benchmark images enter either release. Do not distribute both
variants as if they were distinct versions on an npm registry.

## Use the package

For local installation:

```sh
npm install /path/to/beebjit-wasm-0.1.0.tgz
```

For the future Owlet integration, attach the reviewed archive as a
versioned GitHub release asset; then use the exact archive URL in
package.json. The package can also be published to npm later.

```js
import { createEmulator } from "beebjit-wasm";
import { attachDisplay } from "beebjit-wasm/browser";
```

The WASM/ROM loading uses module-relative URLs. A bundler may instead
copy the installed package's runtime assets unchanged to a static
directory and import the native ESM modules there. The release archive
is not a replacement for Owlet's tokeniser/editor; that integration
is the next milestone.

## GitHub Actions and static hosting

The workflow runs a stripped build and five modular API regression
suites on pushes and pull requests. A manual run can create reviewed
release archives and optionally deploy the static site. It does not
publish a GitHub release automatically.

For Pages, in the fork's Settings → Pages, select GitHub Actions as
the source. Run the workflow manually with both `include_roms` and
`deploy_pages` enabled only if you have confirmed ROM redistribution
rights. A ROM-free static ZIP can be hosted elsewhere after supplying
your authorized ROMs. Serve .wasm as application/wasm; assets are all
relative, and ordinary static hosting does not require special
cross-origin isolation headers. HTTPS is suitable for browser audio.

The workflow installs the same pinned Emscripten SDK version and runs
Node regressions. Browser compatibility and CLOCKSP measurements are
separate manual checks. The original working checkout and backup
bundle are intentionally not part of the release package.
