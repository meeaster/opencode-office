# Office evaluations viewer

This mobile Rune client reads the same origin as `office-eval serve`. The bundle
contains no run data. Opening the viewer picks the newest run; **Runs** selects
another one. **Refresh** updates the list, selected run and all-run audit,
keeping the selected panel when available. Changing panels uses the grades
already loaded. A failed refresh keeps the previous results visible.

## Build and serve

Use Bash, GNU coreutils and findutils, gzip, Rust with `wasm32-unknown-unknown`, and `wasm-bindgen` CLI
0.2.129 (matching `Cargo.lock`). Tested with Rust 1.100.1 and
[anomalyco/rune](https://github.com/anomalyco/rune) at `e323a403d`.
From this directory, with `OFFICE_DIR` set to the office containing the runs:

```sh
export RUNE_SOURCE=/path/to/rune
./build.sh "$OFFICE_DIR/evals/web"
office-eval serve --port 8789 --web-dir "$OFFICE_DIR/evals/web" --base-path /evals
```

Open `http://127.0.0.1:8789/evals/`. Omit `--base-path /evals` to use `/`.
Keep the server private: run reports can contain sensitive evaluation output.

The first argument overrides `OUT_DIR`, which defaults to `dist` beside the
script. Use a dedicated output directory. The script stages a Cargo project
with links to the local Rune checkout and the viewer source under
`CARGO_TARGET_DIR` (default `.build`). It emits the HTML, WASM, JavaScript,
snippets, font licenses and gzip sidecars. Serve the whole output directory.
No Trunk or Node runtime is needed. The OpenCode theme follows system
appearance. Browsers without a WebGPU adapter use Rune's CPU canvas.

## Updating an open viewer

Run the same build command again while the server is running. Each content
hash gets its own immutable `assets/<hash>/` directory, including nested
imports and compressed files. The build replaces `index.html` by rename,
then publishes `build.json` last. Earlier bundles remain available to open
tabs. Unversioned files revalidate with an ETag.

The viewer listens to `./api/events` (Server-Sent Events). A `version` event
arrives on connection and after publication. **Update available** offers
**Reload** without interrupting the current view. Returning to a visible tab
also checks `./api/version` once. Both endpoints bypass caches. The server
sends a heartbeat comment every 25 seconds. When the runs directory exists
at connection time, a `runs` event refreshes results after run, trial or grade
records change. The last disconnect releases the shared watchers and timer.

## Check a build

- In a mobile browser, check that `app.<hash>.wasm` is `application/wasm` with
  `Content-Encoding: gzip` and that `./api/runs`, `./api/runs/<id>` and
  `./api/audit` return JSON.
- Change panels and compare scores with the selected run report. Each case
  averages all panel votes across repetitions. Green marks the highest means,
  including ties. Missing values appear as dashes. The judge table uses
  `meanScore`, `leniencyDelta` and `meanPeerMae` across all runs.
- Refresh and switch runs. Each action should fetch fresh data without a
  second WASM request. Disconnect the server to check retry behavior.
