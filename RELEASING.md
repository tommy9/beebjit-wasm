# BeebJIT WASM release preparation

The local packaging default is 0.1.1 (emulator ABI 6). The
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

* `release/beebjit-wasm-0.1.1.tgz` — npm package
* `release/beebjit-wasm-0.1.1-static.zip` — static website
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
npm install /path/to/beebjit-wasm-0.1.1.tgz
```

Owlet installs a versioned GitHub release asset. The browser module loads
WASM and ROM assets relative to itself.

## Release both sites

Set up once after pushing the Owlet workflow to its default branch
`wasm` and this workflow to `emscripten`. Keep GitHub Actions as the
Pages source for both repositories. Create a fine-grained GitHub token
for only `tommy9/owlet-editor-wasm` with **Actions → Read and write**.
Save it in **beebjit-wasm → Settings → Secrets and variables → Actions**
as a repository secret called `OWLET_ACTIONS_TOKEN`. Renew before expiry.
Owlet uses its own workflow token to push the tested dependency to
`wasm`. Branch rules must allow that push.

1. Push the emulator changes to `emscripten`.
2. In Actions, run **WASM build and release preparation** on that branch.
   Enter a new `release_version` such as `0.1.2` without the v prefix.
   Confirm `include_roms` if redistribution is authorised. Entering a
   version implies deployment even if `deploy_pages` is unchecked.
3. Check the Owlet run linked in the last job summary. The BeebJIT run
   finishes when Owlet has been dispatched. Owlet reports its own result.

The version overrides the local default without editing Python. The
workflow tests the build, tags the selected commit, publishes both
archives, deploys the standalone site and dispatches Owlet. Owlet checks
the package and runs its build, unit tests, browser tests and publication
audit before committing the lockfile and manifest and deploying Pages.
Pull the new bot commit before editing Owlet locally.

If the release is already published, retry the failed jobs only. For an
Owlet failure, run **Owlet WASM CI and Pages** on `wasm` with the same
`beebjit_version` and `deploy_pages` selected. A failed editor update
leaves the standalone release in place. Never replace a published archive.

Leave the release version blank for the existing candidate build and
optional standalone-only deployment. Pushes and pull requests just run
CI. For a local versioned build use
`python3 tools/package-release.py --version 0.1.2 --include-roms` in a clean
checkout with the same ROM permission as above.
