# GoSX in the browser

GoSX applications can be written in Go and GSX without setting up an
application-side JavaScript toolchain. Islands execute both JavaScript and
WebAssembly in the browser; other enhancements may use JavaScript without an
island VM. The browser host is framework code authored mainly in TypeScript;
the shared island VM is Go compiled to WASM.

The server renders the initial HTML and supplies the data and program assets
needed by each island. In the browser, the host loads and verifies the selected
WASM runtime, dispatches browser events to it, and applies its DOM patches. The
Go VM evaluates island expressions and state. The TypeScript host also owns
browser-specific features such as the WebGPU and WebGL scene renderers, where
the browser APIs themselves are JavaScript APIs. An application still owns
authorization and must not put secrets into island props.

The compiler, host, and runtime share a versioned contract. A build checks the
project's runtime source against the CLI and checks prebuilt runtime evidence
before staging it. At startup, the loader verifies the asset hash and checks
the runtime handshake, feature mask, and ABI identity before releasing
hydration. A failure is reported as a runtime issue and leaves the server
rendering as the fallback; it does not make an incompatible runtime safe to
execute. Use a CLI, project dependency, and prebuilt artifact from the same
compatible release. Local source changes require matching local runtime source.

Application authors use the shipped assets through `gosx dev` and `gosx build`.
Build defaults to production; use `--dev` for development assets. Production
prefers TinyGo, then a compatible verified prebuilt runtime, and falls back to
standard Go WASM with an install hint if neither is available. No Node, npm,
or JavaScript bundler setup is required in the application. Browser cost is
still real: inspect `dist/build.json`, `gosx size`, and route measurements for
the assets actually selected rather than assuming every page loads the same
runtime.

A page with managed navigation gets a loader of about 2 KB. The loader fetches
the navigation runtime, about 26 KB, when the visitor first follows a managed
link or submits a managed form. A page gets the full runtime at once when
something on it may need it earlier: an island that runs in the VM, an engine,
a live region or a toast, an inline event handler, or an application script.
If a script calls no GoSX API and listens for no GoSX event, mark it with
`data-gosx-standalone` and the page keeps the loader:

```html
<script data-gosx-standalone async src="https://example.com/analytics.js"></script>
```

GoSX trusts the attribute and does not check the script. A marked script that
calls a GoSX API can run before that API exists.

Framework maintainers change the authored sources in `client/runtime/host`,
`client/runtime/wasm`, `client/runtime/scene3d`, and `client/js/bootstrap-src`.
`make build-bootstrap` generates the runtime ABI source and the bundle lock.
No JavaScript bundle is committed: `gosx build` and `gosx dev` compile the
bundles into a cache, and `client/runtime/bundle.lock.json` records the
SHA-256 digest of each one. `make test-js` checks that every bundle compiles
and matches the lock, runs the runtime tests against the built output, and runs
the designated TypeScript checks; `make test-wasm-islands`
and `make wasm-size-budget` cover the WASM side. The strict TypeScript checks
cover designated modules, not the entire browser runtime.

## Run a compiled island with `go run`

From a GoSX checkout, build the runtime once and start the counter example:

```sh
go run ./cmd/gosx build-runtime build
go run ./examples/counter
```

The runtime build requires TinyGo. The example compiles its island program,
mounts the JSON at `/gosx/islands/Counter.json`, and calls
`app.SetRuntimeRoot(repositoryRoot)` so the server can find `build/` and the
bootstrap scripts in `client/js/`. It registers the program URL with
`SetProgramAsset` and the runtime URL and its content hash with `SetRuntime`.
See `examples/counter/main.go` for the complete code. For multiple programs,
`PageRuntime.SetProgramDir` can infer their URLs by name instead.

`gosx dev` stages its own runtime and island programs and supports hot reload;
it does not require the standalone setup above. `gosx build` prepares assets
for deployment.

A mount whose pattern starts with `/gosx/` wins over the built-in runtime handler for matching requests, with no fallback when the mount returns 404. A broad `/gosx/` mount also takes `/gosx/runtime.wasm` and the bootstrap scripts. Mount exact paths or use a narrower prefix such as `/gosx/islands/`. POST requests to `/gosx/action/` retain their existing routing. Public files and rewrites under `/gosx/` remain behind the runtime handler.

An application that renders an island without a configured runtime root currently receives no diagnostic (#879).
