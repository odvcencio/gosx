# GoSX Modules

This repository contains independently versioned Go modules:

- `m31labs.dev/gosx`: the core framework.
- `m31labs.dev/gosx/editor`: the optional browser editor shell and assets.
- `m31labs.dev/gosx/netplay/webrtc`: the WebRTC transport for netplay. It
  keeps the Pion WebRTC dependencies out of the core module.
- `m31labs.dev/gosx/hub/webtransport`: optional WebTransport session transport
  with WebSocket multiplexing fallback for hub messaging.
- `m31labs.dev/gosx/game/teamai/arbiterrules`: compiles Arbiter `.arb` rule
  files into team AI rule bundles at build time. It keeps the Arbiter parser
  out of the core module and out of js/wasm builds.
- `m31labs.dev/gosx/cmd/buildbootstrap`: the maintainer tool that builds the
  client bootstrap bundles (`go run ./cmd/buildbootstrap`). It has its own
  module so its bundler dependencies (esbuild, minifiers) stay out of the core
  module.
- `build/` holds a `go.mod` that is a boundary marker, not an application
  module. It keeps generated build output out of `go test ./...` and
  `go list ./...` patterns. Keep it.

Markdown++ rendering is the canonical content-source layer for the core
`content` package through `github.com/odvcencio/mdpp`. The framework owns the
collection-loading contract: mdpp handles parsing/rendering, typed frontmatter,
diagnostics, and renderer options, while applications can still import mdpp
directly for lower-level renderer control.

## Root Dependency Boundary

GoSX enforces a strict core runtime dependency boundary:

- **Core runtime closure (`<= 5` external core deps):** Consumer server and
  game applications importing the core packages (`gosx`, `server`, `route`,
  `action`, `engine`, `game`, `netplay`, `sim`, `det`) stay within at most 5
  external core runtime dependencies in their compiled runtime closure (such as
  `mdpp`, `uniseg`, `yaml.v3`, `gorilla/websocket`, and `golang.org/x/net`).
- **Standard-library deterministic simulation:** `netplay`, `sim`, `det`, and
  `physics` use the Go standard library only and build cleanly for both native
  servers and `GOOS=js GOARCH=wasm`.
- **Zero `replace` directives in root `go.mod`:** The root `go.mod` must never
  contain `replace` directives so `go run m31labs.dev/gosx/cmd/gosx@version`
  and downstream `go get` work reliably. `make release-gate` verifies this and
  runs a `git archive --format=zip` module-zip check.
- **No heavy transports or compilers in root `go.mod`:** WebRTC (`pion`),
  WebTransport session multiplexing, the Arbiter rule compiler, editor shells,
  and JS minifiers/bundlers are kept in nested modules so downstream builds do
  not fetch or link them unless explicitly imported.

## Nested Modules

| Module Path | Directory | Purpose & Isolated Dependencies |
|---|---|---|
| `m31labs.dev/gosx/cmd/buildbootstrap` | [`cmd/buildbootstrap/`](cmd/buildbootstrap/go.mod) | Regenerates client bootstrap JS bundles (`esbuild`, `minify/v2`, `brotli`, `go-zopfli`, `klauspost/compress`). |
| `m31labs.dev/gosx/editor` | [`editor/`](editor/go.mod) | Optional browser editor shell and embedded intelligence assets (`gotreesitter`). |
| `m31labs.dev/gosx/netplay/webrtc` | [`netplay/webrtc/`](netplay/webrtc/go.mod) | WebRTC unreliable data-channel transport and signaling bridge for `netplay` (`pion/webrtc/v4`, `pion/ice/v4`, `gorilla/websocket`). |
| `m31labs.dev/gosx/hub/webtransport` | [`hub/webtransport/`](hub/webtransport/go.mod) | WebTransport session abstraction (`Transport`, `Datagram`, `Stream`, `Dialer`, `Acceptor`) with automatic `FallbackWebSocket` multiplexing (`gorilla/websocket` + Go stdlib). |
| `m31labs.dev/gosx/game/teamai/arbiterrules` | [`game/teamai/arbiterrules/`](game/teamai/arbiterrules/go.mod) | Build-time compiler for `.arb` team AI rules (`m31labs.dev/arbiter`, `protobuf`, `toml`). |

> [!NOTE]
> [`build/go.mod`](build/go.mod) is a boundary marker rather than an
> application module; it prevents `go test ./...` and `go list ./...` from
> descending into generated build output.

## Working with Nested Modules

Always run module commands inside the nested module directory with
`GOWORK=off` so Go resolves that module's `go.mod` independently of any local
workspace file:

```sh
# Test the core netplay engine (including N-player rollback & GNRP v1 replay)
GOWORK=off go test -race -count=1 ./netplay/...

# Test the nested WebTransport + FallbackWebSocket module
(cd hub/webtransport && GOWORK=off go test -race -count=1 ./...)

# Test the nested WebRTC netplay transport module
(cd netplay/webrtc && GOWORK=off go test -race -count=1 ./...)

# Verify root go.mod hygiene and release gates
GOWORK=off make release-gate
```

## Trimming Browser Runtime Chunks (`build.runtime.exclude`)

Applications that do not use optional client runtime features can exclude their
browser chunks in `gosx.config.json` to reduce shipped assets and manifest keys.
For example, a server-rendered app with islands, engines, hubs, and controllers
but no 3D scenes, video streaming, payments, netplay relay, or canvas text
layout can exclude those five roles:

```json
{
  "build": {
    "runtime": {
      "sourceMaps": false,
      "exclude": ["scene3d", "video", "payments", "relay", "textlayout"]
    }
  }
}
```
