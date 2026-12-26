# GoSX

A Go-native web platform. Declare `.gsx` components with the strict, typed `component Name(props: Type)` form. GoSX compiles through a real compiler pipeline. It renders on the server by default and hydrates interactive islands with WebAssembly. It needs no app-side JavaScript toolchain and no CGo, and it keeps a small dependency budget.

Current release: **v0.71.0**. Pre-1.0; breaking changes are documented in [CHANGELOG.md](./CHANGELOG.md).

Desktop hosts can discover late native-engine registrations with
`window.gosxDesktop.refreshMethods()`, force selected components onto the WASM
worker with `enginehost.Options.DisableNative`, and opt into Windows window-state
persistence with `desktop.Options.WindowState`.

## Agent Skills

Agents helping someone use GoSX should start with the canonical M31 Labs skill: [using-gosx](https://github.com/odvcencio/m31labs-skills/blob/main/skills/using-gosx/SKILL.md).

For native mobile, editor, admin, and CMS periphery, read: [using-gosx-ecosystem](https://github.com/odvcencio/m31labs-skills/blob/main/skills/using-gosx-ecosystem/SKILL.md).

## What if you never had to leave Go?

GoSX starts with server-rendered Go components and adds browser interactivity where an application needs it. Interactive islands compile to bytecode and run in a shared Go/WASM VM. GoSX's browser host is authored in TypeScript and compiled to JavaScript: it loads WASM, connects events and DOM patches, and implements browser-facing features including the WebGPU and WebGL renderers. Applications need no JavaScript toolchain to use these features, but islands run JavaScript and WASM in the browser. The parser, compiler, signal system, and typed scene graph are Go packages.

See [GoSX in the browser](docs/browser-runtime.md) for the boundary between the
Go VM, the TypeScript host, and application code.

```gsx
package app

import "m31labs.dev/gosx/signal"

type GreetingProps struct {
    Name string
}

// Strict typed server component: renders to HTML, zero JavaScript.
component Greeting(props: GreetingProps) {
    return <div class="greeting">
        <h1>Hello, {props.Name}!</h1>
        <p>Welcome to GoSX.</p>
    </div>
}

component WelcomePage() {
    return <main><Greeting name="GoSX" /></main>
}

type CounterProps struct {
    Initial int
}

// Strict islands keep the same typed component boundary, then hydrate the
// supported signal/handler subset in the shared browser VM.
//gosx:island
component Counter(props: CounterProps) {
    count := signal.New(props.Initial)
    increment := func() { count.Set(count.Get() + 1) }
    decrement := func() { count.Set(count.Get() - 1) }

    return <div class="counter">
        <button onClick={decrement}>-</button>
        <span>{count.Get()}</span>
        <button onClick={increment}>+</button>
    </div>
}
```

`component Name(props: Type) { ... }` is the one way GoSX teaches to declare
a server component. `Type` is an ordinary Go struct declared in the same
`.gsx` file, so the package check catches an unknown field or an
incompatible value. `component` supplies the `Node` result type; it does not
make the return implicit. A strict body currently contains one top-level GSX
return, with a deliberately small, renderer-safe expression surface. A
`props` field expression accepts only:

- a quoted string
- `true` or `false`
- an ungrouped non-negative base-10 integer in the `int64` range
- a finite ungrouped decimal float
- one direct field whose same-file type is an exact built-in scalar

A same-file strict call accepts an exported Go field name or its TSX-like
lower-camel alias (`Label`/`label`, `HTMLFor`/`htmlFor`, `URL`/`url`). An
ambiguous alias needs the exact Go spelling. Supply every field the callee
renders explicitly, including `0`, `false`, and `""`, so the generated Go
and the server rendering observe the same zero values.

### Spreading a value into a strict component

A strict component accepts one `{...source}` spread instead of named
attributes. A strict caller spreads a value whose declared type is exactly
the callee's props type. The compiler proves the type and emits the
generated Go call verbatim.

A nested struct field inside a spread is proved **structurally**, by the
fields the callee renders under it, not by the declared type's name. A
sibling `.go` file may therefore build its own converter type and spread it
in; the type does not have to match the name the `.gsx` file declares, and a
nested model never has to be flattened into scalar fields to satisfy the
check. A named attribute keeps the exact-type rule, because its generated Go
call site is a composite literal the Go compiler proves.

A strict component can declare its props in the `.gsx` file or use a named
props struct from a sibling `.go` file in the same package. File-based tools
read explicitly declared exported fields from companion Go structs, so a
route loader and its strict view can share the same type. If the props
declaration is in `.gsx`, declare nested schema types there too.

Use `aria-current={props.Active ? "page" : nil}` to omit an HTML attribute
when the condition is false. The browser VM updates the attribute as an
island's state changes.

`gosx compile` transpiles a strict `component Name` to a package-level Go
`func Name`. A `.gsx` type declaration compiles to itself. `gosx check`
reads that generated Go and reports a name a sibling `.go` file in the
same package already declares, naming both declarations and positions.

The file renderer never runs this generated Go. `router.AddDir` — the
form the scaffold's `main.go` calls in production — parses and lowers
each `.gsx` file to IR once. It then interprets that IR per request, the
way the previous paragraph describes.

### Islands are strict-capable; engines use the programmatic v1 surface

The `//gosx:island` directive may mark a strict `component Name(...)` or a
legacy function component for client-side hydration. The compiler extracts
supported signals, computed values, and handlers, compiles expressions to VM
instructions, and serializes an island program. Server components emit static
HTML with no client-side cost.

Island expressions accept `append(items.Get(), first, second)` for individual
slice elements, including no new elements. Additions use the VM's existing
immutable append operation; earlier slice values remain independent. Variadic
slice expansion (`append(items, more...)`) is not in this expression subset.

For direct indexed props, file-based island compilation resolves map types
from selected sibling Go and GoSX files and locally available imported Go
modules. Unsupported map key or element types, custom JSON/text encoders, and
dependencies the package checker cannot resolve are rejected rather than
guessed. Resolve missing dependencies with `go mod download` before checking or
building. Production file routes use their verified built island programs, so
the deployed server does not need the Go toolchain or dependency sources.
Callers of `gosx.Compile` that lower a package island themselves must supply
the program's source directory and package path before `ir.LowerIsland`.

Strict `//gosx:engine` declarations and automatic `.gsx` engine-surface
discovery remain preview/post-v1. The v1 engine contract is the programmatic
`engine.Config` / `ctx.Engine` surface described below.

Within that preview, VM engine surfaces share helper functions and struct layouts
across their Go source files, while import aliases stay local to each file.
The existing VM Go subset and 65,535-expression package limit apply.

An island may compose same-file strict **pure-view** components. GoSX inlines
each invocation into the parent island program at compile time, so composition
adds no browser component runtime: the result still has one hydration root,
one VM, and the same `.gxi` shape as equivalent hand-flattened markup. Direct
typed scalar props, static `func()` callback props, caller-owned children, and
named slots are supported;
projected children keep access to the parent island's signals and handlers.

The v1 boundary is deliberately fail-closed. A composed callee cannot be an
island, engine, legacy or imported component; own signals, computed values,
handlers, or effects; read nested/slice props; or
use spreads. Recursion is rejected, composition depth is capped at 32, and the
expanded island retains the VM's 65,535-node and expression limits. Put state
and behavior in the parent island and pass scalar view data down.

Root island call-site children and named slots are not supported: island
program assets are compiled per component, before any individual server call
site exists. Put the slot-bearing pure-view component *inside* the island when
you need that composition shape.

Callback props bind an existing parent island handler, or forward another view's
callback prop, to a supported DOM event. The handler takes no arguments and
returns no value. Callbacks remain compiler bindings: they cannot be rendered,
evaluated as data, or supplied to a root island from server props. Composition
reuses the same handler and VM instructions as the equivalent flat markup.

### Legacy component syntax (deprecated)

Earlier GoSX releases also accepted `func Name(props T) Node` as a
component declaration, in two forms:

- A **typed legacy** component, where `T` is a struct declared in the same
  `.gsx` file. It carries the same prop contract a strict component does.
- An **untyped legacy** component, where `T` is `any`, an attribute list, or
  a type declared elsewhere (`props any` is the common case). Nothing about
  its props can be checked.

Both forms render when the body is a single `return` of an element or
fragment. The page renderer cannot run other statements, so it refuses a body
that has them. `gosx check` now warns on a `func Name(props any) Node`
declaration. This untyped legacy form is deprecated, and GoSX removes it
before v1.0. A typed legacy component gets no warning yet, but new code
should not add either form; declare `component Name(props: Type)` instead.

To convert an untyped legacy component, declare its props as a struct in
the same file, then switch the declaration:

```gsx
// Before: untyped legacy, no schema, deprecated.
func Card(props any) Node {
    return <div>{props.Label}</div>
}

// After: strict, checked by the Go compiler.
type CardProps struct {
    Label string
}

component Card(props: CardProps) {
    return <div>{props.Label}</div>
}
```

A strict caller cannot call an untyped legacy component at all. It can call
a typed legacy component only through the rules a strict callee follows.

An untyped legacy component cannot spread its own `props` into a strict
component either. An untyped legacy render frame binds `props` to a
`map[string]any`. The strict boundary proves struct values only, so that
composition fails on every render. Converting the callee to a typed legacy
or strict component removes the restriction.

An island can convert to strict syntax when its props and browser behavior fit
the strict island subset. A `.gsx` engine component cannot convert to strict
syntax today; keep `.gsx //gosx:engine` discovery out of the v1 contract and
use programmatic `engine.Config` / `ctx.Engine` for v1 engine work.

## Philosophy

GoSX is opinionated about a small number of things and flexible about everything else.

- **The browser is a render target.** Server components are the baseline. Client-side JavaScript is something you opt into, feature by feature, not a default ambient runtime.
- **One language, explicit browser compiler.** You write Go. `go build` produces the server and CLI, and `gosx dev` uses standard Go WASM for local iteration. Production builds use TinyGo or, for eligible pinned releases, a verified prebuilt runtime. There is no app-side Node, npm, webpack, or bundler config.
- **No JavaScript toolchain is not zero browser cost.** GoSX still ships a measured browser bootstrap, feature chunks, and WASM runtime only when a route needs them. The performance contract is that the compiler and build pipeline justify every shipped runtime slice.
- **No CGo, anywhere.** Every package compiles to WASM and cross-compiles cleanly. The 3D engine runs in pure Go. The CRDT sync protocol runs in pure Go. This is not a portability footnote — it is the design constraint that lets Scene3D, `field`, and `crdt` ship as ordinary Go libraries that also happen to run in a browser tab.
- **Primitives, not frameworks-within-frameworks.** A form submission is not a canvas game is not a collaborative document. GoSX gives you five distinct execution primitives and enforces the distinction; none of them try to be the others.
- **You pay for what you use.** Static pages are static. Islands ship only when a page has an island. Production manifests choose among capability-linked `core`, `engine`, `collab`, and `full` WASM profiles; the legacy `islands` name remains a read-compatible alias. An app with no islands has no client VM; an app with no engines has no engine bundle.
- **No hidden magic in the hot path.** The compiler pipeline is inspectable (`gosx compile`, `gosx check`). The IR is a flat-array data structure, and the island VM, patch applier, and feature chunks are source you can read. Build manifests report the exact bytes each route ships.
- **Small dependency budget.** That's not marketing — it's a design constraint. Every new transitive dep is a bug surface, a license to audit, and a supply-chain risk. We take that budget seriously.

## Five Primitives

GoSX provides five execution primitives. A form submission is not a canvas game is not a collaborative document — the framework enforces that distinction.

| Primitive | What it does | Client cost |
|-----------|-------------|-------------|
| **Server** | Renders pages and API responses | None |
| **Action** | Handles mutations (forms, RPCs) with structured validation | None |
| **Island** | Reactive DOM subtrees with signals and event delegation | Shared WASM VM + tiny program payload |
| **Engine** | Heavy client compute — canvas, WebGL, WebGPU, background workers | Dedicated WASM or JS bundle |
| **Hub** | WebSocket presence, fanout, shared state, CRDT sync | WebSocket connection |

Use what you need. A static marketing page uses only Server. A dashboard adds Islands. A game adds an Engine. A collaborative editor adds a Hub. You never pay for what you don't use.

Scene3D is the built-in 3D engine primitive: prop-based scenes and composable `<Scene3D><Mesh /><Points /></Scene3D>` authoring both lower toward the same versioned SceneIR contract. The `game` package layers deterministic fixed-step simulation, input actions, ECS-style state, assets, physics, and Scene3D mounting on top of Engine + Hub when an app needs an interactive simulation/game runtime.

Standard Go/WASM engines can keep browser interop inside GoSX with typed DOM,
events, fetch, storage, audio, sockets, desktop services and retained Scene3D
streams. See [browser services and lifetimes](docs/browser-services.md) for the
small-package boundaries and buffer ownership contracts.

## Quick Start

Install Go 1.26 or newer and the CLI for the release you want to use:

```bash
go install m31labs.dev/gosx/cmd/gosx@v0.71.0
```

Make sure your Go binary directory is on `PATH`, then create an app:

```bash
gosx init my-app
cd my-app
go run .
```

Or scaffold the docs template with nested layouts, auth, and forms:

```bash
gosx init my-docs --template docs
cd my-docs
go run .
```

To verify a published release end to end from a GoSX checkout, run
`python3 scripts/smoke-published-starter.py <tag>`, where `<tag>` is a published
release such as `v0.71.0`. This installs the tagged CLI, creates a fresh app
with the public module, and checks development and production serving. To test a downloaded release binary instead, add
`--cli /absolute/path/to/gosx`. The script retains its evidence directory.

Both templates ignore `.env` and its variants in Git. Their generated `.env`
sets `GOSX_ENV=development`: when `SESSION_SECRET` is missing or still a known
placeholder, the app generates a random per-process secret and logs that
sessions reset on restart. `gosx dev` also enables this fallback when
`GOSX_ENV` is unset. Other modes, including an unset mode outside `gosx dev`,
refuse to start without a non-placeholder secret of at least 16 bytes.
Short secrets are rejected in every mode. The docs example uses the same
policy. `session.New` keeps its existing API and validation.

Before deploying, set `GOSX_ENV=production`, set `PUBLIC_URL` to your public
`https://` origin, and supply a random secret through your deployment
environment, for example one generated with `openssl rand -hex 32`. Only
development (`GOSX_ENV=development` or `gosx dev`) may drop the `Secure` flag
from session cookies. Outside development the scaffolds keep `Secure` even when
`PUBLIC_URL` is unset or `http://`, and log a warning; browsers then send the
cookie only over HTTPS.
Keep it stable across restarts and replicas to preserve sessions. The known
placeholders are `change-me-in-production`, `gosx-app-session-secret`, and
`gosx-docs-session-secret`.

Export and production-build prerendering supply a fresh random session secret.
`PORT` remains numeric for existing Go listeners; GoSX servers bind to loopback
through a separate `GOSX_LISTEN_ADDR`. Custom HTTP servers retain their own
listener behavior. `PUBLIC_URL` is inherited unchanged, including its absence,
so application defaults remain in canonical metadata. Local wire, perf, E2E,
tutorial, and docs deployment identity checks also use disposable secrets.
These secrets are supplied only to local processes and are never saved in
deployment bundles.

### Run a minimal server without the CLI

Start in an empty directory.

```bash
go mod init example.com/hello
go get m31labs.dev/gosx/server@latest
```

Save this as `main.go`.

```go
package main

import (
    "context"
    "errors"
    "log"
    "net/http"
    "os"
    "os/signal"
    "time"

    "m31labs.dev/gosx"
    "m31labs.dev/gosx/server"
)

func main() {
    app := server.New()
    app.Page("/", func(ctx *server.Context) gosx.Node {
        return gosx.El("h1", gosx.Text("Hello from GoSX"))
    })
    stop, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
    defer cancel()
    done := make(chan error, 1)
    go func() { done <- app.ListenAndServe("127.0.0.1:8080") }()

    select {
    case err := <-done:
        log.Fatal(err)
    case <-stop.Done():
        ctx, finish := context.WithTimeout(context.Background(), 10*time.Second)
        defer finish()
        if err := app.Shutdown(ctx); err != nil {
            log.Fatal(err)
        }
        if err := <-done; !errors.Is(err, http.ErrServerClosed) {
            log.Fatal(err)
        }
    }
}
```

Run `go run .` and visit [the local page](http://127.0.0.1:8080/).
The page shows **Hello from GoSX**. Press Ctrl-C to stop the server.
Unset `PORT` and `GOSX_LISTEN_ADDR` if you want the example address.

## File-Based Routing

Routes are discovered from the `app/` directory:

```
app/
  layout.gsx              # Root layout (wraps all pages)
  page.gsx                # /
  page.server.go          # Server module: data loading, actions, metadata
  not-found.gsx           # Custom 404
  error.gsx               # Custom 500
  about/
    page.gsx              # /about
  blog/
    layout.gsx            # Nested layout for /blog/*
    page.gsx              # /blog
    [slug]/
      page.gsx            # /blog/{slug}
      page.server.go      # Per-post data loader
  (marketing)/
    pricing/page.gsx      # /pricing (group ignored in URL)
  docs/
    [...slug]/page.gsx    # /docs/{slug...} (catch-all)
    route.config.json      # Inherited cache/header config
```

Server modules wire Go logic to `.gsx` pages without touching the template:

```go
if err := route.RegisterFileModuleHere(route.FileModuleOptions{
    Load: func(ctx *route.RouteContext, page route.FilePage) (any, error) {
        post, err := db.GetPost(ctx.Param("slug"))
        if err != nil {
            return nil, route.NotFound("post not found")
        }
        return post, nil
    },
    Metadata: func(ctx *route.RouteContext, page route.FilePage, data any) (server.Metadata, error) {
        post := data.(*Post)
        return server.Metadata{Title: post.Title, Description: post.Summary}, nil
    },
    Actions: route.FileActions{
        "comment": handleComment,
    },
}); err != nil {
    log.Fatal(err)
}
```

## Compilation Pipeline

GSX syntax is parsed by [gotreesitter](https://github.com/odvcencio/gotreesitter), a pure-Go reimplementation of the tree-sitter runtime with grammar composition. GoSX extends Go's grammar with native markup support at the CST level — no templates, no code generation, no separate build step.

```
.gsx source
  -> parse (gotreesitter, extended Go grammar)
  -> lower to IR (flat-array, index-based nodes)
  -> validate (including island subset enforcement)
  -> server components: render to HTML directly
  -> island components:
       -> extract signals, computeds, handlers from Go source
       -> compile expressions to VM instructions
       -> serialize as IslandProgram (JSON dev / binary prod)
       -> browser: shared WASM VM + TypeScript-owned patch and host runtime
```

Island expressions are constrained to what the client VM can evaluate: literals, property and signal access, arithmetic, comparisons, boolean logic, string operations, conditionals, handler dispatch, and list iteration. Goroutines, channels, and arbitrary Go are compile-time errors in islands. The full supported subset — array-method shorthand (`.filter`, `.map`, `.find`, `.slice`, `.append`), string methods, and single-param closures — is specified in [`docs/expressions.md`](docs/expressions.md).

## Reactive State

For typed browser intents, drag/drop and modal focus
ownership, see [browser controllers](docs/controllers.md).

Signals provide fine-grained reactivity in islands:

```go
count := signal.New(0)                           // mutable state
doubled := signal.Derive(func() int {            // computed
    return count.Get() * 2
})
increment := func() {                            // handler
    count.Update(func(n int) int { return n + 1 })
}
```

Signals prefixed with `$` are shared across all islands on the page. When one island mutates a `$`-signal, every island that references it re-renders automatically:

```
$count   // shared: any island can read/write
$theme   // shared: all islands react to changes
count    // local to the declaring island
```

Declare shared state in Go with `signal.NewShared("selection", initial)` or its
alias `signal.Shared`. Both return `*signal.Signal[T]` and support explicit type
arguments. The compiler lowers `"selection"` and `"$selection"` to the same
browser signal, `$selection`, without renaming the Go variable:

```go
selection := signal.NewShared("selection", "")
selection.Set("tile-1")
```

Native Go creates a fresh signal on every call, even for the same name. Keep
these declarations inside the request or component; they do not share server
state between requests. Browser sharing is scoped to the page runtime.

## Server Features

**Sessions and Auth** — Cookie-backed sessions with HMAC-SHA256 signing, optional AES-GCM encryption, previous-secret rotation, CSRF protection with constant-time token comparison, and flash values. Auth supports sessions, magic links, OAuth 2.0 (GitHub, Google), and WebAuthn/Passkeys.

**Actions** — Named server-side mutation handlers with form/JSON parsing, field-level validation errors, redirect-safe flash state, and `action.WantsJSON` as the shared authority when application code must distinguish a managed action from a native form submission. Native forms can preserve an exact path, query, and fragment by rendering the reserved return-target field:

```go
<input
    type="hidden"
    name={action.ReturnTargetField}
    value="/board?page=2#board-pool"
/>
```

Return targets must be root-relative and same-origin. An explicit handler redirect takes precedence; otherwise GoSX falls back to a safe same-site referrer and then the action route. Managed navigation preserves authored fragments across fetches and same-origin HTTP redirects, and same-document fragment changes do not refetch the page.

Actions that should return to the submitting page can opt in with
`ctx.RedirectBackWithMessage("/fallback", "Saved.")`. GoSX chooses the valid
`__gosx_return_to` target first, then the sanitized root-relative fallback;
invalid or empty values resolve to `/`. Query strings and fragments are
preserved, and the reserved field never enters `Context.FormData` or the
returned values. Use `ctx.RedirectWithMessage` when the action intentionally
chooses a different destination; explicit non-empty redirects are sanitized to
a same-origin root-relative path, with unsafe values resolving to `/`.

**Caching** — Semantic cache helpers (`ctx.CacheStatic()`, `ctx.CacheRevalidate()`, `ctx.CacheData()`), automatic weak ETags from content hashing, path/tag-based revalidation, and ISR with background regeneration.

Content-addressed framework assets retain public immutable caching when global
auth middleware reads the session. Session writes, cookies, HTML/data and
private response policies keep their cache boundaries. See
[immutable asset caching with sessions](./docs/immutable-asset-caching.md) for
the classified routes and response checks.

**Navigation** — `app.EnableNavigation()` adds server-driven soft transitions with managed head swaps, conservative keyed body reconciliation, and intent-prefetching. Same-origin anchors, GET forms, and GoSX `/__actions/` forms are managed automatically; `data-gosx-native` is the explicit native-browser opt-out. Stable `id`/`data-gosx-key` elements keep DOM identity and dirty focused form state while incoming attributes and content update. Pages remain server-first and progressively enhanced.

**Declarative Transfer** — `data-gosx-transfer` describes a stable source and fixed target for pointer/touch or keyboard assignment. Pointer/touch drags never relocate nodes optimistically; while a pointer is held near an edge, GoSX scrolls the nearest scrollable ancestor (or the viewport) and re-tests the held coordinates against live targets. The managed action response remains authoritative.

**Streaming** — Deferred page regions via `ctx.Defer()` and component-level `ctx.Suspense()` boundaries render fallback content immediately, then stream resolved content into place as each boundary completes.

**Image and Font Optimization** — Local image handler at `/_gosx/image` with resize, format conversion, immutable caching, auto responsive `server.Image` markup, ordered `server.ImageSource` art direction through native `<picture>` markup with explicit wrapper attributes and per-crop dimensions, and a `server.Font` helper for preload plus `@font-face`.

**Routing and Edge** — Server middleware can be annotated with `app.UseEdge`, and `app.UseI18n` adds locale-prefix routing that composes with both `server.App` and file routing.

**Content and Components** — `content` uses mdpp as the canonical Markdown++ content-source layer for `.md`, `.mdx`, and `.mdpp` collections, with typed frontmatter, diagnostics, renderer hooks, and slug indexes.

**Text Layout** — `TextBlock` supports a deterministic approximate server
layout and bootstrap-managed refinement with browser font metrics. Font,
width, line-height, locale, clamping, and ellipsis stay in one framework-level
contract without pretending the approximate first pass is exact.

**Managed Video** — `server.Video`, `ctx.Video`, and the `.gsx` `<Video />` builtin render a real server `<video>` baseline with `<source>` and `<track>` children, then the built-in video engine can layer in HLS fallback (with fatal-error recovery and muted-autoplay retry), selectable audio tracks, text and bitmap subtitle cues, sync, and shared `$video.*` signals when the page needs them.

**Managed Motion** — `server.Motion`, `ctx.Motion`, and the `.gsx` `<Motion />` builtin expose server-authored motion presets that run on the shared bootstrap layer. Preset, trigger, duration, delay, easing, reduced-motion policy, and distance all stay in one declarative contract.

**Managed Background Audio (YouTube)** — a declarative bridge served at `/gosx/youtube-audio.js` (`server.YouTubeAudioBridgePath`, tag helper `server.YouTubeAudioBridgeScriptTag()`). Any element with `data-gosx-youtube-audio="<youtube url>"` becomes a play/pause toggle for one shared hidden player, and the active element carries `data-gosx-youtube-audio-state="playing"` for CSS styling. The bridge lazy-loads the YouTube IFrame API on first activation, so pages without audio toggles load nothing.

**Runtime Surfaces** — `gosx.RuntimeSurface`, `gosx.Action`, and `gosx.Region` describe progressive-enhancement contracts in server HTML (`data-gosx-runtime-surface`), and the shared bootstrap owns discovery, navigation remounting, scoped DOM/query/fetch/listen access, stream-template consumption, and disposal — so rich pages register framework-managed behavior instead of shipping bespoke script tags.

**Embedded apps** — Opt into iframe framing allowlists, a public base path for routes and runtime URLs, and partitioned session cookies for Discord Activities. Defaults retain same-origin framing and SameSite=Lax cookies. See [the embedded apps guide](./docs/embedded-apps.md).



## Engines

For work that doesn't fit the island model — canvas rendering, WebGL, background computation:

```go
ctx.Engine(engine.Config{
    Name:                 "visualizer",
    Kind:                 engine.KindSurface,
    Runtime:              engine.RuntimeGoWASM,
    Capabilities:         []engine.Capability{engine.CapCanvas, engine.CapAnimation},
    RequiredCapabilities: []engine.Capability{engine.CapCanvas, engine.CapWASM},
    WASMPath:             "/engines/visualizer.wasm",
}, fallbackNode)
```

Declare the module's package in `gosx.config.json` to build it together with the
server and shared runtime:

```json
{"build":{"goWASM":{"visualizer":"./cmd/visualizer"}}}
```

`gosx build` compiles these explicit entries with the standard Go toolchain,
even when TinyGo builds the shared runtime. It inherits the project's Go
toolchain selection and emits the matching standard-Go loader. Entry names
start with a lowercase letter and contain lowercase letters, digits, `_` or
`-`; package paths must be `.` or a single `./` directory inside the project.
Wildcards, flags, external paths and non-`main` packages are rejected.

`gosx build --go-wasm-only .` builds just these modules and their
matching standard-Go loader. It skips components, build hooks, public assets,
the server and the shared runtime. Output defaults to `dist/go-wasm`; use
`--output <directory>` to select an isolated staging directory. The output's
`build.json` resolves the hashed modules and loader using the same manifest
contract as a full build. This mode requires configured `build.goWASM` entries
and cannot be combined with server, runtime or packaging options. Production
module builds use `-trimpath -ldflags='-s -w'`; development builds retain debug
information. Compiler diagnostics and compressed sidecars are preserved.

Each entry becomes `assets/go-wasm/<name>.<hash>.wasm` with compressed sidecars
and a `goWASM` entry in `build.json`. Use `app.GoWASMURL("visualizer")` for
`WASMPath`; it resolves the configured runtime root, including a relocated
deployment bundle. `manifest.GoWASMURL(assetBaseURL, name)` also supports a
custom asset prefix. Both return an empty string for unknown entries.
`gosx size` includes the named modules in its inventory and totals, without
assuming every page loads every module. Existing explicit `WASMPath` URLs
remain supported and projects without `build.goWASM` keep their output.

The module is an ordinary `GOOS=js GOARCH=wasm` Go program. It may register one
or more reusable components during synchronous startup:

```go
//go:build js && wasm

package main

import enginewasm "m31labs.dev/gosx/engine/wasm"

func main() {
    if err := enginewasm.Register("visualizer", func(ctx enginewasm.Context) (enginewasm.Handle, error) {
        mount := ctx.Mount()
        // Initialize this instance using ctx.Props(), ctx.Emit(), and the DOM mount.
        return enginewasm.HandleFunc(func() {
            // Release this instance's listeners and resources.
            mount.Set("textContent", "")
        }), nil
    }); err != nil {
        panic(err)
    }
    select {}
}
```

GoSX fetches and boots each exact WASM URL once per browser document, then calls
the selected factory separately for every manifest entry. A high-entropy boot
capability binds registrations to the module instance that received it, so a
late module cannot register into another URL's startup window. Register every
component the module provides before `main` blocks; later page manifests may
reuse any factory published by that first boot. `main` must remain alive (the
example's `select {}` does that). If it exits, GoSX invalidates its factories
and disposes its mounted instances.

Loading uses `WebAssembly.instantiateStreaming` with a byte fallback from the
same response. Serve modules as `application/wasm` to keep the streaming fast
path. Failed or cancelled mounts restore their server-rendered fallback, and
normal engine disposal restores it as well. Page cancellation aborts an
in-flight fetch. A registration timeout permanently closes that boot
capability; once a standard-Go instance has started, browsers provide no
force-termination primitive, so a timed-out instance is quarantined from
registration and mounting but may retain memory until the browser document
unloads.

The loader does not use JavaScript `eval` and does not require app-authored
JavaScript. The isolated standard-Go `wasm_exec` shim is a DOM-loaded managed
script on both initial loads and client-side navigations; it is never fetched
and passed to indirect `eval`. Under a strict Content Security Policy,
WebAssembly compilation still requires `script-src 'wasm-unsafe-eval'` (or the
broader `'unsafe-eval'`) in browsers that enforce that directive.

Engines come in three kinds:

- `surface` — owns a DOM mount for canvas, WebGL, WebGPU, or managed pixel surfaces
- `worker` — background compute with no DOM mount
- `video` — framework-owned managed video playback

`Capabilities` declares what the engine can use. `RequiredCapabilities` is the hard browser gate: if a required API like `webgl`, `webgpu`, or `wasm` is missing, GoSX marks the mount unsupported and does not run the engine factory. WebGPU features can be required precisely with names like `webgpu:timestamp-query`, `webgpu:shader-f16`, `webgpu:indirect-first-instance`, `webgpu:texture-compression-bc`, or `webgpu:subgroups`; the runtime checks the negotiated WebGPU device feature set rather than only checking `navigator.gpu`. WebGPU limit gates use the same contract: `webgpu:limit:maxTextureDimension2D>=4096` checks the created device limits, while `webgpu:adapter-limit:maxTextureDimension2D>=8192` checks the probed adapter ceiling. Go code can build these gates with `engine.RequireWebGPU`, `engine.WebGPUFeature`, `engine.WebGPULimit`, and `engine.WebGPUAdapterLimit`; typed `scene.Props` exposes the same path through `scene.RequireWebGPU`.

The managed video path also has first-class helpers:

```go
ctx.Video(server.VideoProps{
    Poster:   "/media/poster.jpg",
    Controls: true,
    Sources: []server.VideoSource{
        {Src: "/media/promo.webm", Type: "video/webm"},
        {Src: "/media/promo.m3u8", Type: "application/vnd.apple.mpegurl"},
    },
    SubtitleTrack: "en",
    SubtitleTracks: []server.VideoTrack{
        {ID: "en", Language: "en", Title: "English", Src: "/subs/en.vtt"},
    },
}, gosx.El("p", gosx.Text("Download the trailer")))
```

That emits a usable server `<video>` baseline first. When the runtime mounts, it upgrades the existing element in place instead of throwing it away and recreating the player shell in JavaScript.

Supported capability declarations today are:

- `video`
- `canvas`
- `webgl`
- `webgpu`
- `pixel-surface`
- `animation`
- `storage`
- `fetch`
- `clipboard`
- `audio`
- `worker`
- `gamepad`
- `keyboard`
- `pointer`

Kinds choose the mount model. Capabilities declare which browser APIs the engine expects to use. Engines get their own mount point or worker context, communicate through typed message ports, and do not touch island DOM.

## Scene3D — 3D Engine

[Scene3D particle bursts](docs/scene3d-particle-bursts.md) start finite event effects with typed Go emitters and automatic browser cleanup.

[Scene3D deformable physics](docs/scene3d-deformable.md) runs GPU-resident cloth, shells, and tetrahedral soft bodies on WebGPU with NeDO v4 checkpoints.

[Scene3D Gaussian splats](docs/scene3d-splats.md) renders SH3 `.ply` point clouds natively in WebGPU and WebGL2 with optional NeDO tetrahedral soft-body deformation, multiplayer sync (`hub/scene3d`), and EOS Microcosm server workflows ([`/demos/splat-lab`](/demos/splat-lab)).

[Scene3D ribbons](docs/scene3d-ribbons.md) draw a tapered, fading trail behind a moving object, with its points replaced each frame by one command.

[Scene3D projected decals](docs/scene3d-decals.md) paint bullet holes, footprints and scorch marks onto any surface from the depth buffer, with a pooled Go manager for many short-lived decals.

[Scene3D timelines](docs/scene3d-timeline.md) sequence object and camera tweens in Go, with seekable browser playback and reduced-motion settling.

[Shared motion and shader surfaces](docs/motion-transport.md) coordinate HTML, cameras, uniforms and Selena time from Go, with typed playback controls and the same material in 2D and 3D.

[Text3D](docs/scene3d-text.md) draws Go-authored scores and labels on world-space texture planes.

The `scene` package is a full 3D engine authored in Go. You describe the scene as a typed Go struct tree and the runtime lowers it to a compact IR. Where that IR renders depends on the target, and the split is deliberate:

- **On the web**, two authored TypeScript backends consume the IR: a WebGPU renderer and a WebGL2 renderer. Each ships as a separately fetched chunk, so a WebGPU-capable browser never downloads the WebGL renderer and the reverse also holds.
- **On the desktop**, a window shows the page in the system webview (WebView2 on Windows, WKWebView on macOS), so Scene3D there is drawn by the same two browser backends. The pure-Go renderer (`render/gpu` + `render/bundle`, with hand-written WGSL) consumes the same IR and has two device targets: in a native build, a CPU rasterizer that backs `scene/preview`, which renders to PNG with no browser and no GPU; and, from Go WebAssembly, browser WebGPU through `render/gpu/jsgpu` (it can target a canvas, but no shipped page script calls its entry point). There is no native GPU device. The native build does not run custom post shaders and reports each one as a diagnostic.

Typed Scene3D surfaces declare WebGPU as a default capability, so a capable browser takes the WebGPU path first and falls back through WebGL2 to canvas when the device or the scene needs it. The server computes a per-backend fidelity verdict and ships it with the scene, so a backend that cannot render a scene faithfully is diverted rather than allowed to draw the wrong image. There is no separate engine binary. There is no three.js. There is no JavaScript scene graph.

```go
scene.Props{
    Responsive: scene.Bool(true),
    Controls:   "orbit",
    Camera: scene.PerspectiveCamera{
        Position: scene.Vec3(0, 1.5, 5),
        FOV:      60,
    },
    Environment: scene.Environment{
        AmbientColor:     "#ffffff",
        AmbientIntensity: 0.2,
    },
    Shadows: scene.Shadows{MaxPixels: scene.ShadowMaxPixels1024},
    Stats: scene.Bool(true),
    PostFX: scene.PostFX{
        MaxPixels: scene.PostFXMaxPixels1080p,
        Effects: []scene.PostEffect{
            scene.SSAO{Radius: 3, Intensity: 0.35},
            scene.DOF{FocusDistance: 5, Aperture: 0.04, MaxBlur: 8},
            scene.Bloom{Threshold: 0.8, Strength: 0.5, Radius: 6, Scale: 0.25},
            scene.Tonemap{Mode: scene.TonemapACES, Exposure: 1.1},
        },
    },
    Graph: scene.NewGraph(
        scene.DirectionalLight{
            Color: "#fff1d6", Intensity: 1.0,
            Direction:  scene.Vec3(0.3, -1, -0.5),
            CastShadow: true,
            ShadowSize: 2048,
        },
        scene.Mesh{
            Geometry: scene.SphereGeometry{Segments: 32},
            Material: scene.StandardMaterial{
                Color: "#D4AF37", Roughness: 0.3, Metalness: 0.9,
                Clearcoat: 0.35, Anisotropy: 0.2,
            },
            Position:      scene.Vec3(0, 0.5, 0),
            CastShadow:    true,
            ReceiveShadow: true,
        },
        scene.LODGroup{ID: "ship-lod", Levels: []scene.LODLevel{
            {Distance: 0, Node: scene.Model{Src: "/assets/ship-high.glb"}},
            {Distance: 12, Node: scene.Model{Src: "/assets/ship-low.glb"}},
        }},
        scene.AxesHelper{ID: "axes", Size: 2},
        scene.GridHelper{ID: "grid", Size: 8, Divisions: 8},
        scene.Model{
            Src:                "/assets/ship.glb",
            Animation:          "idle",
            AnimationSpeed:     scene.Float(1.1),
            AnimationFadeInMS:  scene.Int(120),
            AnimationFadeOutMS: scene.Int(80),
        },
    ),
}
```

### Feature surface

The release boundary is narrower than the full feature inventory below. See
[the Scene3D v1 support contract](docs/scene3d-v1-support.md) for the executable
corpus, current blockers, backend evidence targets, and non-goals.

Generic hosted CI certifies production WebGPU renderer execution and exact
pixels from a proof-private GPU target. Actual WebGPU canvas presentation is a
separate release-pinned hardware certification obligation in that contract.

- **Scene graph** — `Group`, `Mesh`, `LODGroup`, `Decal`, `InstancedMesh`, `Points`, `Label`, `Sprite`, `Model`, `ComputeParticles`, per-node transforms, nesting, world-transform lowering
- **Geometry** — `Box`, `Cube`, `Plane`, `Pyramid`, `Sphere`, `Lines`, `Cylinder`, `Torus`, helper-generated axes/grids/boxes/skeletons/gizmos, plus arbitrary geometry from loaded models
- **Materials** — `StandardMaterial` (PBR with roughness/metalness plus clearcoat, sheen, transmission, iridescence, and anisotropy), `FlatMaterial`, `GhostMaterial`, `GlassMaterial`, `GlowMaterial`, `MatteMaterial`, `LineBasicMaterial`, `LineDashedMaterial`, Selena-authored shader materials via `scene.CompileSelenaMaterial` and `scene.CompileSelenaBundle`, typed Selena host uniforms via `scene.SelenaUniforms`, `CustomMaterial` shader hooks, configurable blend modes and render passes

  Browser builds load Selena materials from build-time artifacts:
  `gosx build` (or `gosx selena build`) writes `<file>.sel.json` next to each
  `.sel` source, and `scene.DecodeSelenaArtifact` plus
  `scene.MaterialFromSelenaArtifact` turn an embedded artifact into a material
  without linking the compiler. `gosx selena check` fails when an artifact no
  longer matches its source. Selena mesh materials can read every scene light,
  both shadow slots with their cascades, and fog. See
  [Selena materials in Scene3D](docs/scene3d-selena.md).

  Selena browser shaders use GLSL ES 3.00 for GoSX's WebGL2 contexts. The returned
  binding layout contains the WebGL2 host requirements. Materials with extra host
  requirements include `shaderLayout.targetRequires`; `scene.SelenaTargetRequirements(material.ShaderLayout, target)`
  exposes requirements for each compiler target. Post vertices use the renderer's
  quad and bottom-left texture origin. Derivatives need no extension on WebGL2.
  Shader substitutions appear in the renderer's
  `data-gosx-scene3d-render-mesh-material-fallback` count and its `-detail`
  attribute, including cached compile failures.

  To retain native programs, set `SelenaMaterialOptions.Targets: selena.AllTargets()`.
  `CustomMaterial.ShaderProgram(target)`, `IRMaterial.ShaderProgram(target)`, and
  `engine.RenderMaterial.ShaderProgram(target)` let native host adapters read the
  same compiler artifact through JSON and native render bundles. Opting into
  `Targets` also sends every requested program artifact in browser scene payloads,
  increasing their size. Source and binding
  descriptors travel together in `shaderLayout.programs`; browser host adaptations
  remain in `VertexGLSL`/`FragmentGLSL` and `VertexWGSL`/`FragmentWGSL`. Default browser
  materials avoid duplicating shader sources. Transport does not imply execution:
  the current native mesh renderer uses the standard material and reports
  `MaterialFallbacks` in frame stats and `scene.native.custom_material_fallback`
  in preview diagnostics. `MaterialFallbacks` also carries the post-effect
  findings: `scene.native.custom_post_passthrough`,
  `scene.native.custom_post_skipped`, `scene.native.specular_bloom_unsupported`,
  `scene.native.post_effect_unsupported` and `scene.native.post_effect_repeated`.
  `Unsupported` in the same stats lists everything else that the native renderer
  did not draw. The [renderer reference](docs/scene3d-renderers.md) has the full
  list of native gaps.

- **Lights** — `AmbientLight`, `DirectionalLight`, `PointLight`, `SpotLight`, `HemisphereLight`, `RectAreaLight`, `LightProbe`; shadow maps on directional lights, with per-light `ShadowSize` and a scene-wide `Shadows.MaxPixels` cap; spot lights render their cone and penumbra but do not yet cast shadows on either browser backend
- **Cameras** — perspective and orthographic cameras with orbit, first-person, fly, drag, pointer-lock, and transition hints plus picking and projection-aware sprites/labels
- **glTF / GLB** — `scene.Model{Src: "/assets/thing.glb"}` loads binary or JSON glTF 2.0 through the in-runtime loader (`client/runtime/scene3d/gltf.ts`), including animations
- **Build-time asset planning** — `gosx assets plan public` and `gosx build` inventory GLB/glTF, KTX2, HDR/EXR, raster textures, audio, USDZ, and WGSL assets into a low-memory `scene-assets.json` contract. It reads real structure: glTF mesh, material and animation counts, KTX2 headers, and WGSL entry points and bind groups. It then records the optimizations each asset *would* benefit from — KTX2 transcodes, GGX IBL prefiltering, split-sum LUT generation, meshopt or Draco compression, LOD stacks, vertex and animation stream compression — as `candidate` or `planned` actions. **`gosx assets plan` only plans; `gosx assets build` runs the parts GoSX can do in pure Go:** GGX IBL prefiltering, the split-sum LUT, LOD stacks, mesh reordering, KTX2 texture variants with mip chains and BC1/BC3/BC4/BC5/BC7 block compression (`assetpipe/texture`, `bc7`, `bcn`). A meshopt encoder exists (`assetpipe/meshopt`), but the build step does not run `meshopt-compress` yet because the browser decoder does not fit the bootstrap byte budget. ASTC, ETC2, BC6H and Draco have no build-time encoder. The runtime glTF loader rejects Draco and meshopt unless optional decoders are configured; for `KHR_texture_basisu` it transcodes Basis KTX2 blocks/mips directly to BC7, ASTC 4×4, or ETC2 RGBA on WebGPU and WebGL2, falling back to a single RGBA PNG when compressed block upload is unavailable or fails.
- **Server-driven scene diffs** — `scene.DiffCommands(prev.SceneIR(), next.SceneIR())` emits the browser command protocol for live object, label, sprite, and light replacement, so a Go server can mutate typed scene state and stream compact Scene3D commands over a hub instead of shipping a new page payload
- **Animation** — `AnimationClip` / `AnimationChannel` for node-level keyframe animation, `Spin` convenience for auto-rotation, glTF `LINEAR`, `STEP`, and `CUBICSPLINE` playback for TRS and morph weights, with loop, speed, blend weight, fade-in/fade-out, and replay-sequence controls; scene-level `autoRotate` is opt-in and static scenes do not keep a RAF loop alive by default
- **Instancing** — `InstancedMesh` renders repeated geometry through WebGPU instance-rate vertex buffers and WebGL2 `drawArraysInstanced`, with per-instance transforms, colors, material passes, receive shadows, and WebGPU instanced shadow casters
- **World primitives** — helper lines, thick world lines, wire overlays, grids, axes, clip-space guides, and textured plane surfaces use backend-specific pipelines; dashed world lines currently require the Canvas2D fallback rather than either browser 3D backend
- **Particles** — GPU-computed particle systems via `ComputeParticles` with emitter, forces, and material
- **Water** — `WaterSystem` GPU heightfield simulation with box/rounded pool shapes, caustics, reflection, refraction, projected object optics, drop/orbit/object-drag interaction, independent surface mesh topology, and adaptive quality profiles — WebGPU-first with a WebGL path rendered from the same authored Selena sources
- **Environment** — ambient, hemisphere, sky/ground, cubemap IBL, exposure, fog, tonemapping
- **WebGPU presentation** — tier-aware 4x MSAA render targets with resolve-to-canvas/post-FX targets, adapter feature/limit negotiation for timestamp queries, shader-f16, indirect first-instance, compressed textures, subgroups, manifest-driven `requiredFeatures` / `requiredLimits` negotiation, opt-in adapter `powerPreference`, opt-in canvas `alphaMode` / `colorSpace` / `toneMapping`, and diagnostics exposed for tooling through `data-gosx-scene3d-webgpu-*` mount attributes, plus shared SceneIR parity across WebGPU, WebGL2, and headless backends
- **First-content reveal** — an opt-in `data-gosx-scene3d-reveal-class` mount attribute names a CSS class. After the first frame with drawable content, the runtime stamps `data-gosx-scene3d-revealed="true"` on the mount and adds the class to the document element; dispose removes the class again. Pure CSS can fade a static boot placeholder — no app-authored watcher script
- **dev inspector** — a read-only Scene3D dev inspector served at `/gosx/devtools-inspector.js` (`server.DevtoolsInspectorPath`, tag helper `server.DevtoolsInspectorScriptTag()`). Apps include the tag only when devtools are enabled; Shift+D toggles a panel with truthful render FPS, backend and adaptive-quality state, live node-type counts, draw calls, and camera state — all read from the debug registry the production bundle already exposes
- **Post-processing** — `SSAO`, `DOF`, `Bloom`, `Tonemap` (ACES / Reinhard / Filmic), `Vignette`, `ColorGrade`, FXAA 3.11, RGB9E5/HDR intermediate selection, HDR10 presentation when supported, composable chain, `Decals` (box-projected, depth-driven) and `MotionBlur` (tile-max velocity gather, quality presets), with backend-specific passes skipped gracefully when unavailable
- **Editor/debug surfaces** — `AxesHelper`, `GridHelper`, `BoxHelper`, `BoundingBoxHelper`, `SkeletonHelper`, visual `TransformControls`, selected mesh outline styling, dashed/solid line materials, and opt-in `Stats` overlay
- **Native preview & certification** — `scene/preview` renders typed scenes to PNG with no browser or GPU (thumbnails, docs images, deterministic visual tests), and `scene/harness` certifies contract evidence — frame hashes, coverage, Selena artifact hashes, and BVH-accelerated ray/drag traces that are exact for every analytic primitive and every triangle mesh, use a pick radius for points, sprites and line strokes, fall back to a bounds box only for glTF models Go never loads, and name the method behind each hit — into schema-versioned JSON reports suitable for agent-operated authoring workflows
- **Shadow pixel cap** — v0.15.0's `Shadows.MaxPixels` caps each shadow map (default 1024²), preventing multi-megabyte-per-light allocations when individual lights request large shadow sizes
- **Compression & LOD** — per-chunk min/max scalar quantization with bit packing, including a per-lane mat4 deinterleave so translation lanes cannot crush scale lanes, progressive streaming that previews at 2 bits and upgrades to full precision, camera-distance-based LOD switching via `scene.Compression`, plus conventional discrete mesh/model swaps via `scene.LODGroup`
- **Transitions** — declarative enter/exit/state transitions on any scene node via `InState` / `OutState` / `Live`
- **Camera controls** — `orbit`, `first-person`, `fly`, pointer lock, drag-to-rotate, focus targets, pick signals (including the world-space click ray as `$surface.event.rayOriginX/Y/Z` + `rayDirX/Y/Z`), interactive TransformControls gizmo drags that emit `gosx:scene3d:input` `kind:"gizmo-commit"` events and an optional `GizmoOutputSignal`, drag signals, event signals exposed as `$`-signals consumable by surrounding islands
- **Capability tiers** — graceful degradation across WebGPU → WebGL → canvas fallbacks
- **Shared IR across backends** — the JS WebGPU and WebGL2 browser backends and the pure-Go CPU rasterizer behind `scene/preview` all consume the same SceneIR, with feature parity gated by what each target surface actually supports and reported through the capability verdict
- **CSS-stylable 3D** — composable materials, lights, environment, point layers, and post-FX can read `var(--scene-*)` custom properties through the planner, so class changes, media queries, and CSS transitions can drive scene state without authored JavaScript animation code

The scene graph is inspectable Go code. The IR is serializable. The renderer is reproducible. When something goes wrong, the implementation is Go and authored TypeScript rather than a black box.

## Hubs

WebSocket primitives for presence, fanout, and shared state:

```go
h := hub.New("workspace")
h.On("update", func(client *hub.Client, msg hub.Message) {
    h.Broadcast("state", currentState)
})
```

Hubs handle client lifecycle, message framing, broadcast patterns, per-connection state, and typed message dispatch. They integrate cleanly with the `crdt` package for conflict-free collaborative state and with the `sim` package for authoritative game loops.

Server-rendered text views can use a typed Hub document binding:

```go
_, err := ctx.Runtime().BindHubDocument("notes", "/notes/ws", hydrate.HubDocumentConfig{
    RootID: "notes-editor",
    Version: state.Version,
})
```

Inside that root, mark a textarea with `data-gosx-document-source` and a preview
with `data-gosx-document-preview`. Optional `data-gosx-document-status`,
`-version`, `-presence`, `-identity` and `-cursors` elements receive the matching
state. Remote caret overlays use an unwrapped textarea (`wrap="off"`) and a
positioned cursor layer. The collaboration demo shows the complete markup.

The server handles `doc:edit` with `{text, version}`, broadcasts `doc:update`
with `{text, version, html?}`, and answers `doc:sync` with a current snapshot.
Optional presence and cursor events have configurable names in
`hydrate.HubDocumentEvents`; cursor offsets use native textarea UTF-16 units.
Render preview HTML on the server. GoSX's content renderer enforces an inert
Markdown HTML policy when `content.MDPPOptions.Sanitize` is true, excluding
active embeds, forms, SVG and MathML and rejecting executable URL schemes.

The binding loads one optional browser host and needs no WASM or application
JavaScript. It debounces edits, protects newer local input from delayed replies,
keeps unsent input on the page during reconnect, and flushes pending edits before
soft navigation. Caret layout coalesces into animation frames and caches unchanged line and width
measurements; disposal removes
listeners, carets and timers. Authorization, document storage and conflict policy
remain server responsibilities. The demo uses last-write-wins snapshots; the
separate editor package supplies the richer CRDT editing surface.

## Collaboration: CRDT

The `crdt` package implements a conflict-free replicated document model with a bloom-filter-based sync protocol, delta-encoded changes, and vector-clock causality tracking. Documents serialize to a compact binary snapshot — interned actor and object tables, zigzag varint deltas, run-length tombstones, and change hashes recomputed on load rather than stored — which costs about 5 bytes per character of text. The chunk framing follows Automerge's shape (magic bytes, ULEB128 length, truncated checksum) but the body is GoSX's own encoding, so treat it as protocol-compatible in structure, not byte-compatible with Automerge. Older JSON snapshots still load. Its convergence contract is covered by partitioned concurrent text edits, large partitioned histories, tombstone save/load merge tests, and sync recovery tests. It's independent of the transport — you can drive it over a `hub`, over Redis, or over raw bytes in a file.

```go
doc := crdt.NewDoc()
text, _ := doc.MakeText(crdt.Root, "body") // edit with Put, SpliceText, ...
doc.SpliceText(text, 0, 0, "hello")
doc.Commit("edit")                  // seal local edits into a change
bytes, _ := doc.Save()              // serialize the full doc state
state := crdtsync.NewState()        // start a sync session
msg, ok := doc.GenerateSyncMessage(state) // next message to send, if any
// on the peer: err := other.ReceiveSyncMessage(state, msg)
```


## Volumetric Data & Simulation

**`field`** — 3D vector fields. Trilinear sampling, axis-aligned bounding boxes, and a full set of operators (`Advect`, `Curl`, `Divergence`, `Gradient`, `Blur`, `Resample`). Per-component scalar quantization packs each value to a fixed bit width, so the ratio is `32/bitWidth` — a 256³ scalar field drops from 64 MiB to 8 MiB at 4 bits, and a 64³ scalar field to about 192 KiB at 6 bits. Delta encoding tightens the quantized range rather than shrinking the payload. Streaming streaming publish/subscribe over `hub` lets a server-authoritative simulation broadcast field updates to subscribed clients. The package is renderer-agnostic — it's the substrate for volumetric rendering, particle advection, fluid simulation, and anything else that needs structured 3D data at a distance.

**`sim`** — Server-authoritative game simulation. Games implement the `Simulation` interface; a `Runner` drives it at a fixed tick rate, collects per-client inputs from a hub, broadcasts state snapshots, and handles replay and spectator sync. The server is the source of truth; clients submit inputs and render the authoritative state they receive back.

**`game`** — First-class interactive runtime orchestration for games, scientific simulations, and academic visualization. It provides a bounded fixed-step loop, `Update` / `FixedUpdate` / `LateUpdate` / `Render` system phases, ECS-style entity/component storage, input action mapping, asset manifests with capability-gated variants, Scene3D engine configs, positional audio playback events, Scene3D-declared physics world construction, and a `sim.Runner` adapter. The physics bridge includes warm-started contact solving, raycasts, distance constraints, and conservative CCD for fast sphere/capsule bodies against static colliders.

```go
rt := game.New(game.Config{
    Profile: game.ScientificProfile(),
    Scene: func(ctx *game.Context) scene.Props {
        return scene.Props{
            Width:  960,
            Height: 540,
            Graph: scene.NewGraph(scene.Mesh{
                ID:       "sample",
                Geometry: scene.SphereGeometry{Radius: 1},
                Material: scene.StandardMaterial{Color: "#77c6ff"},
            }),
        }
    },
})
node := serve.Mount(rt, ctx, gosx.Text("Loading simulation")) // m31labs.dev/gosx/game/serve
```

Together these packages (`field`, `game`, `sim`, `hub`) give you a complete server-authoritative interactive simulation stack in pure Go, with no third-party real-time engine.

## Editor

The `editor` package is a set of Go-native building blocks for building text editors inside GoSX apps: a line-array text model (with a CRDT-backed implementation planned), input bindings (keyboard, IME, mouse, touch), a tree-sitter-driven highlight layer, a toolbar model, a theme system, and a VS Code-grammar compatibility shim. It's the substrate for in-page editing experiences — code snippets, markdown drafts, inline content editors — without importing Monaco or CodeMirror.

The default helper bar includes an `emoji` command backed by the in-tree `internal/emoji` table (GitHub gemoji plus Unicode Emoji), with Slack-ish aliases (`:simple_smile:`, `:slight_smile:`, `:thumbs_up:`, `:red_heart:`) accepted too. Picker UIs can pass the selected shortcode as `ToolbarAction.Value`; without a value, selected text is normalized into a shortcode, then falls back to `:smile:`.

For full CommonMark + Markdown++ rendering (admonitions, footnotes, math, sup/sub, task lists, emoji, syntax-highlighted code fences), the `content` package uses [mdpp](https://github.com/odvcencio/mdpp) as the canonical parser/renderer. Apps can still import mdpp directly when they need lower-level renderer control.

## CSS

Classes and external CSS. No CSS-in-JS.

- Sidecar `page.css` / `layout.css` files are auto-discovered and injected
- Component-scoped CSS via `css.ScopeCSS()` with `:where()` selectors
- Four CSS layers: `global`, `layout`, `page`, `runtime`
- `:global()` escape hatch for unscoped rules

## CLI

```bash
gosx init [name] [--template docs]    # Scaffold a new app
gosx dev [app]                        # Dev server with file watching and SSE reload
gosx desktop [dev] [app]              # Dev server inside a native desktop host
gosx desktop --url <url>              # Direct native desktop host smoke
gosx desktop --bundle dist/offline    # Run a packaged app://gosx bundle
gosx desktop --url <url> --native-bridge
                                      # Direct trusted host with built-in desktop APIs
gosx build <app>                       # Production build with hashed assets and static prerender
gosx build --dev <app>                 # Explicit development build
gosx build --offline <app>             # Stage a versioned offline asset bundle
gosx build --msix <app>                # Stage and package Windows MSIX output
gosx build --sign --msix <app>         # Sign MSIX via signtool
gosx build --appinstaller <uri> <app>  # Emit AppInstaller update feed XML
gosx deploy check [--json] dist        # Validate a production bundle before upload
gosx assets plan [path...]            # Inspect 3D/game assets and planned build optimizations
gosx scene render --out image.png <scene-file>
                                      # Render a typed scene natively to PNG (no browser or GPU)
gosx scene check [--golden baseline.png] <scene-file>
                                      # Validate, cost, render, and prove one scene
gosx scene inspect [--strict] [--budget file] <file-or-dir>...
                                      # Authoring report: surface, assets, memory, fallbacks, budgets
gosx scene validate [--strict] <file-or-dir>...
                                      # Structured schema diagnostics for scene documents
gosx scene schema [--out path]        # Emit the SceneIR JSON schema
gosx export [--zip] [app]              # Server-less static bundle in dist/static/ (see docs/static-game.md)
gosx compile <file.gsx>                # Compile .gsx to Go
gosx check <file.gsx>                  # Parse, validate, and check strict props with Go
gosx render <file.gsx> [component]     # Render component to HTML
gosx fmt <file.gsx|dir>                # Format source
gosx lsp                              # Language server for editor integration
gosx perf --json <url>...              # Profile browser runtime performance
gosx perf --budget perf-budget.json <url>...
                                      # Profile and fail when a route exceeds budgets
gosx perf compare base.json next.json # Fail on perf regressions
gosx perf budget perf.json budget.json # Check a saved report
gosx size [--json] dist               # Report exact gzip sizes and feature chunks
```

When formatting a directory, `gosx fmt` skips nested `.git`, `.canopy`,
`.worktrees`, `node_modules`, `build`, `dist`, and `tmp` directories. Pass a
file or directory explicitly to format it.

Performance instrumentation preserves chained runtime-ready callbacks, including
soft navigation, and records readiness once per page.

`gosx build` defaults to production. `--dev` selects development assets;
`--prod` remains accepted as a compatibility no-op. Production builds use
TinyGo or the [verified prebuilt runtime](#prebuilt-runtime-no-tinygo-required) for eligible pinned releases, emit capability-linked `core`,
`engine`, `collab`, and `full` runtime profiles (plus the legacy `islands`
compatibility artifact), and write `.br` and `.gz` sidecars for immutable runtime assets
when compression wins. Dev builds still use standard-Go WASM so local
iteration does not depend on the production compiler.

When Binaryen's `wasm-opt` is on `PATH`, the builder applies an optional `-Oz`
pass before hashing and compressing WASM. A missing or failing optimizer emits
a warning and keeps the compiled output. For comparable production sizes, use
the same Go, TinyGo, and Binaryen versions as CI; the wire gate's optimizer is
pinned in [`scripts/install-ci-binaryen.sh`](scripts/install-ci-binaryen.sh).

Production builds start the server for prerendering only when static routes
exist. Apps that need request-time authentication or a database can also disable
build-time prerendering in `gosx.config.json`:

```json
{"build":{"prerender":{"enabled":false}}}
```

This keeps the server binary and normal production assets, and omits static
snapshots and the edge export. The default is `true`; `gosx export` remains an
explicit export command. Export harnesses supply a numeric `PORT` and a loopback
`GOSX_LISTEN_ADDR`. Use `server.App.ListenAndServe` to honor both, including when
your app's default address comes from another environment variable.

Set `build.server.strip` to `true` to build the native server with
`-ldflags='-s -w'`, omitting its symbol table and debug information. The default
is `false`, preserving the normal Go debug information. This setting applies
to the native server produced by `gosx build`, not the shared runtime or
configured `build.goWASM` browser modules.

Set `build.pages.compile` to `true` to have `gosx build` turn file-routed `.gsx`
pages and layouts into Go functions that write HTML directly:

```json
{"build":{"pages":{"compile":true}}}
```

The default is `false`. The output is the same HTML, byte for byte. The build
prints how many files compiled, which parts of them are still interpreted
(builtins such as `<Scene3D>` and `<Image>`, bound Go components, components
from other files, islands), and which files stay interpreted and why. A
generated function runs only while its source file is unchanged; an edited file
is interpreted again. The server logs each such page once when the router is
built, with the reason, and `gosx build` prints a warning if the program it built
would not use a page it compiled. `gosx build --dev`, `gosx dev` and a plain `go build`
always interpret. At run time, `GOSX_COMPILED_PAGES=off` turns the functions off
and `GOSX_COMPILED_PAGES=log` logs each page they serve.

Install the CLI at the version required by your project's `go.mod`, using
`go install m31labs.dev/gosx/cmd/gosx@<version>`. The version guard reads the
binary's compiled module version, so matching pseudo-versions work as well as
releases. Local development binaries without a module version fall back to the
release constant. A genuine mismatch still reports the matching install command.
Build, dev, and export also check the browser runtime ABI: local compiler
changes that alter island semantics must use matching GoSX runtime source,
even if the release constant has not changed.

### Prebuilt runtime (no TinyGo required)

A project pinned to a stable released `m31labs.dev/gosx` version (a plain
`require`, not a local `replace`) does not need TinyGo installed at all.
When `gosx build` cannot find `tinygo` on `PATH`, it automatically
falls back to a release-matched, integrity-verified prebuilt runtime:

1. It resolves the project's exact pinned GoSX version (the same check
   `gosx`'s version-skew guard already runs).
2. It fetches that release's runtime WASM variants, `wasm_exec.js` shim, and
   a hashed manifest (`gosx-runtime-artifacts.json`) from the GitHub release
   published for that tag.
3. It checks the manifest's runtime ABI identity, verifies every file's
   SHA-256 against the manifest before staging it
   into `dist/`, and caches the verified files under
   `$GOSX_RUNTIME_CACHE` (default `os.UserCacheDir()/gosx/runtime`) so a
   later build for the same version fetches nothing.

Controls:

| Env var | Effect |
| --- | --- |
| `GOSX_RUNTIME_MODE=tinygo` | Require TinyGo; never fall back to a prebuilt runtime. |
| `GOSX_RUNTIME_MODE=prebuilt` | Skip the TinyGo probe; always resolve a prebuilt runtime. |
| `GOSX_RUNTIME_MODE=auto` (default) | Prefer TinyGo, then a verified prebuilt runtime, then standard Go. |
| `GOSX_RUNTIME_CACHE=<dir>` | Override the cache directory for verified runtimes, compiler workspaces and compressed copies of large assets. |
| `GOSX_RUNTIME_RELEASE_REPO=<owner>/<repo>` | Resolve prebuilt runtimes from a fork's own releases. |
| `gosx build --offline` | Disable the prebuilt *network fetch* and the vendored-file fetch (hls.js, and boytacean for apps that import `gameboy`); an already cached, verified copy still resolves, and a miss fails with the URL it needs. |

A project still building against unreleased GoSX source (a `go.mod` local
`replace`, or a version with no published release, such as a pseudo-version)
has no prebuilt runtime. If TinyGo is missing and no compatible prebuilt
runtime can be fetched or verified, the default auto mode uses standard Go
WASM and prints one warning with a TinyGo install link. The runtime is larger;
binary island programs, compression, hashed assets, and prerendering stay
enabled. Explicit runtime modes and an explicit `TINYGO` executable remain
strict toolchain choices. `gosx dev` never needs TinyGo; it always uses the standard Go
WASM compiler.

The compiler, browser host, and WASM runtime must share a compatible ABI.
An older prebuilt runtime without the required ABI identity is rejected;
auto mode compiles matching source with standard Go instead. Explicit prebuilt
mode fails so it cannot silently use an incompatible runtime.
The browser also rejects a mismatched runtime before hydration.

When building runtimes with TinyGo, `gosx build` uses stable source-module
paths under `$GOSX_RUNTIME_CACHE/tinygo-build` so TinyGo can reuse its package
cache across rebuilds. Every build stages current source and dependency files;
edited, added and deleted files take effect immediately. Workspaces are scoped
to the GoSX source location and runtime tags and protected by process locks.
Concurrent builds or unavailable cache storage use isolated temporary modules.

`gosx build` and `gosx dev` also keep the gzip and Brotli copies of large
assets, under `$GOSX_RUNTIME_CACHE/sidecars`. A kept copy is used only when it
decodes to exactly the bytes of the asset being written.

## Performance Budgets

GoSX treats performance as a framework contract, not a dashboard you check after release. `gosx perf` already records TTFB, DCL, LCP, CLS, long tasks, TBT, network bytes, JS coverage, hub bytes, island hydration, Scene3D frame percentiles, and GPU context information. `gosx perf budget` turns those measurements into a CI gate.

```bash
gosx perf \
  --mobile pixel7 --throttle 4 --coverage \
  --budget perf-budget.json \
  --json \
  http://localhost:3000/ \
  http://localhost:3000/dashboard \
  http://localhost:3000/scene > perf.json

gosx perf budget perf.json perf-budget.json
make perf-budget PERF_URLS="http://localhost:3000/ http://localhost:3000/scene"
```

Example `perf-budget.json`:

```json
{
  "defaultProfile": "basic-island",
  "profiles": {
    "static": {
      "assertions": [
        "js_total_kb == 0",
        "lcp <= 1500",
        "long_tasks == 0"
      ]
    },
    "basic-island": {
      "assertions": [
        "js_total_kb <= 35",
        "lcp <= 1500",
        "tbt <= 50"
      ]
    },
    "scene3d": {
      "assertions": [
        "lcp <= 1500",
        "long_tasks == 0",
        "scene_p95 <= 33",
        "scene_p99 <= 50"
      ]
    }
  },
  "routes": [
    {"url": "/", "profile": "static"},
    {"url": "/scene", "profile": "scene3d", "assertions": ["network_kb <= 250"]}
  ]
}
```

Budget metrics include lifecycle and vitals (`ttfb`, `dcl`, `lcp`, `cls`, `tbt`), main-thread blocking (`long_tasks`, `long_task_total`), network (`network_kb`, `requests`), island/runtime (`island_count`, `hydration_total`, `heap_mb`, `hub_bytes`), JS coverage (`js_total_kb`, `js_used_kb`, `js_unused_kb`, `js_used_pct`), and Scene3D (`scene_p50`, `scene_p95`, `scene_p99`, `scene_dropped_frames`). JS coverage budgets require profiling with `--coverage`. New `gosx init` apps include a starter `perf-budget.json`, and the repository default lives at `perf/budgets/default.json`.

Production builds and static exports also write route capability metadata into `dist/export.json`. Each route records whether the rendered page actually shipped navigation, bootstrap, WASM, islands, engines, hubs, Scene3D, managed video, or motion. That makes the "pay for what you use" contract inspectable from the build artifact, not just from source assumptions.

### WASM size-budget gate

`make wasm-size-budget` (script: `scripts/check-wasm-size.sh`) builds the
production TinyGo runtimes with `gosx build-runtime` and asserts they stay
within budget. CI runs the gate on every PR. Measured 2026-12-21 (TinyGo
0.41.1, wasm-opt -Oz):

| Flavor  | Build tags                    | Measured | Budget   |
|---------|-------------------------------|----------|----------|
| full    | `gosx_runtime_full`           | 1,793 KiB | 1,850 KiB |
| engine  | `gosx_tiny_runtime gosx_runtime_engine` | 1,263 KiB (398 KiB brotli) | 1,290 KiB (410 KiB brotli) |
| collab  | `gosx_runtime_collab`         | 956 KiB  | 1,020 KiB |
| core    | `gosx_tiny_runtime gosx_runtime_core`   | 666 KiB (219 KiB brotli) | 685 KiB (228 KiB brotli) |
| tiny    | `gosx_tiny_islands_only`      | 666 KiB  | 685 KiB  |

The gate also fails when a runtime carries Go's Unicode tables. Nothing reads
them, but a change in package import order can make TinyGo keep them, which adds
about 80 KiB.

The first-party Go GPU render path (`__gosx_render_engine_to_canvas` and the
pick and texture exports) is off by default; add `-tags gosx_native_render` to
build it in.

Override the budget for a planned-growth slice by exporting
`WASM_FULL_BUDGET_KB`, `WASM_ENGINE_BUDGET_KB`, `WASM_COLLAB_BUDGET_KB`, `WASM_CORE_BUDGET_KB` and/or `WASM_TINY_BUDGET_KB`. The gate fires on
incidental regressions so they get caught at the PR boundary instead of
slipping into a release.

`gosx desktop [app]` opens the dev server in the native desktop host. On Windows
it uses WebView2 through the pure-Go `desktop` package; `gosx desktop --url
https://example.com` opens a URL directly for host smoke checks. `gosx desktop
--bundle dist/offline` serves a packaged offline/static bundle from `app://gosx`
and enables the trusted native bridge by default. The Windows host supports hot
reload, typed IPC envelopes, devtools, single-instance forwarding, deep links,
file associations, lifecycle callbacks, tray icons, native menus, context menus,
notifications, file drop, per-monitor DPI awareness, and a minimal accessibility
surface. Multi-window construction has a public API shape, but the current
Windows backend still returns `desktop.ErrUnsupported` for extra windows until
shared WebView2-environment support lands. From WSL or CI, `make
build-desktop-windows` emits `build/gosx-windows-amd64.exe` and
`build/gosx-windows-arm64.exe` for handoff to a Windows host.

Desktop games can select a Fixed Version WebView2 runtime with
`desktop.Options.BrowserExecutableFolder` and pass Chromium options through
`desktop.Options.AdditionalBrowserArguments`; for example, `--mute-audio` and
`--autoplay-policy=no-user-gesture-required`. GoSX sets the documented
`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` variable before environment creation.
WebView2 environment variables are process-wide and apply to every WebView2
environment in the process. `desktop.WebView2RuntimeVersion` reports
the selected runtime, while `desktop.ErrWebView2LoaderUnavailable` and
`desktop.ErrWebView2RuntimeUnavailable` identify a missing loader or runtime
and still match `desktop.ErrWebView2Unavailable`.

Production mode disables WebView2 browser accelerators, zoom controls, and its
status bar; `Options.Debug` leaves them enabled. `Options.OnProcessFailed`
receives a `desktop.ProcessFailedKind`; the game can call `App.Reload` when it
chooses to recover. HTML `requestFullscreen()` uses borderless fullscreen on
the window's monitor and returns to the earlier window state when it ends.
The first icon resource in the executable supplies the window's large and
small icons when present. Run `make test-desktop-windows-shipping-smoke` from
WSL to verify these behaviors on a Windows host.

Trusted desktop content can call `window.gosxDesktop.app`,
`window.gosxDesktop.window`, `window.gosxDesktop.dialog`,
`window.gosxDesktop.clipboard`, `window.gosxDesktop.shell`, and
`window.gosxDesktop.notification` when `desktop.Options.NativeBridge` or
`gosx desktop --native-bridge` is enabled.

App-owned Go services can be bound onto the same typed bridge without a
JavaScript build step:

```go
type Preferences struct{}

func (Preferences) Load(ctx context.Context, req LoadPrefsRequest) (LoadPrefsResponse, error) {
	return LoadPrefsResponse{Theme: "system"}, nil
}

app, _ := desktop.New(desktop.Options{URL: "app://gosx/static/"})
_, _ = app.Bind("prefs", Preferences{})
```

Trusted desktop content can then call:

```js
const prefs = await window.gosxDesktop.service("prefs").load({ scope: "user" });
```

The `desktop` package exposes two update paths. `App.UpdateCheck()` and
`App.UpdateApply()` use the Windows App Installer feed for MSIX releases.
`App.CheckSignedUpdate()` verifies the signed `latest.json` feed emitted by
`gosx desktop package` for direct-download releases. It only reports an update;
the player follows the returned download page and reinstalls Setup. Both paths
are separate from the optional `CrashReporterOptions`, which captures Go
panics plus Windows minidumps with optional user-consented upload.

`gosx build` emits a deployable `dist/` bundle with a server binary and
hashed assets. `dist/run.sh` defaults `GOSX_ENV` to `production`, preserving
caller overrides. The starter resolves public stylesheets through
`app.PublicAssetURL("/styles.css")`, which selects a content-hashed copy
with `Cache-Control: public, max-age=31536000, immutable`; an unbuilt app uses
the original public URL. With prerendering enabled it also emits static pages, an ISR
manifest, and edge worker support. Validate the server bundle before upload:

```sh
gosx deploy check dist
gosx deploy check --json dist # JSON for check failures and invalid arguments
```

The check verifies the existing bundle policy, declared asset sizes, content
hashes and script integrity, compressed sidecars, executable launch files, and
exported route files. It reads only the bundle and works without starting the
application, connecting to a database, or supplying production secrets.
Exit codes are 0 for success, 1 for failed checks and 2 for invalid arguments.
With `--json`, invalid arguments also produce a JSON report. This command is
an offline artifact check; host compatibility, runtime configuration, migrations,
and live health still need validation on the destination. It currently accepts
server bundles from `gosx build`, not static-only `gosx export` output.

Add `--offline` to stage `dist/offline/` with a versioned asset
manifest, `--msix` to generate `dist/msix/package/AppxManifest.xml` and
`dist/app.msix` through MakeAppx, `--sign` to run signtool with
`GOSX_CODESIGN_CERT` / `GOSX_CODESIGN_KEY`, and `--appinstaller <uri>` to emit
`dist/app.appinstaller` for AppInstaller-based updates.

For a direct Windows download, stage the app's `.exe`, `WebView2Loader.dll`,
assets and other runtime files, then package them from Linux:

```sh
gosx desktop package --input dist/windows --config release/desktop.json --output dist/download
```

The JSON config supplies `app_id`, `name`, `publisher`, `version`, `icon`,
`host_exe`, `data_dir`, `update_public_key`, `channel`, `released`, `notes`, and
`download_page`. `data_dir` must be the player's app-selected data folder; the
installer never stores player data in its install root. Set
`webview2_bootstrapper` to a local Microsoft Evergreen bootstrapper when you
have one, or omit it to download the Microsoft bootstrapper during packaging.
The packager records its SHA-256 in `package-metadata.json` and bundles it in
Setup for offline use after download.

The output contains a per-user Setup executable, a portable ZIP, `latest.json`,
`SHA256SUMS`, and `package-metadata.json`. Setup verifies each payload file
before extraction, uses `%LOCALAPPDATA%\Programs\<App>` by default, and asks
before replacing an install with a lower version. It needs no administrator
rights. The uninstaller asks whether to remove `data_dir`; its default is to
keep player data. For unsigned builds, metadata records `unsigned`. Use
`--sign-cmd` to sign each app PE before packaging and Setup after the payload is
appended. The command template accepts `{input}`, `{output}`, and `{file}`. Use
`--manifest-key <file>` or `--manifest-sign-cmd <template>` to sign `latest.json`.

Use `gosx desktop package` for a direct-download app with an ordinary per-user
installer and publisher-hosted `latest.json` manifest. The app embeds the
matching Ed25519 public key in its build and calls the update API after startup,
from a menu action or later background check. For example, the application can
keep the key in a Go source constant and keep the check state in its player-data
directory:

```go
result, err := app.CheckSignedUpdate(ctx, desktop.SignedUpdateCheckOptions{
    ManifestURL:     "https://updates.example.com/wb/latest.json",
    Channel:         "stable",
    PublicKey:       updatePublicKey,
    StateFile:       filepath.Join(playerDataDir, "update-check.json"),
    Enabled:         updateChecksEnabled,
    StartupComplete: appIsReady,
    Online:          networkIsAvailable,
})
if err == nil && result.Status == desktop.SignedUpdateAvailable {
    // Show result.Version, result.Notes, and a link to result.DownloadPage.
}
```

The app ID and current version come from `desktop.Options`. The state file
limits attempts to one per 24 hours, including failed requests. The API skips
checks when disabled, before startup completes, or while the caller reports
offline. It requires HTTPS; `AllowLoopbackHTTPForTests` is only for local test
servers. `--manifest-key <file>` or `--manifest-sign-cmd <template>` signs the
manifest during packaging. Use `gosx build --msix` and `--appinstaller <uri>`
when the app distributes MSIX packages through the Windows App Installer feed;
that existing feed and its `App.UpdateCheck()` / `App.UpdateApply()` methods
remain the MSIX path.

### Bundle boundary and mutable state

The production build is a clean-room staging boundary. It validates the
project before removing an old dist/ directory, then stages app/, content/,
and public/ with Lstat-based containment checks. Secrets, credential files,
private metadata directories, symlinks, sockets, devices, FIFOs, and mutable
database/state files are not deployable artifacts.

Applications that intentionally ship immutable server data can declare exact
paths in gosx.config.json:

    {
      "build": {
        "bundle": {
          "allow": ["app/catalog.db"],
          "allowPublic": ["public/seed.db"],
          "exclude": ["content/drafts"]
        }
      }
    }

allow entries are for immutable app/ or content/ data. allowPublic is a
separate, loudly warned exception for one exact public file and therefore
makes that file anonymously readable. No allowance can re-enable secrets or
symlinks, and exclusions cannot hide them. SQLite -wal, -shm, and -journal
sidecars must be handled outside the bundle and are never implied by an
allow entry.

Runtime databases, write-ahead logs, uploads, sessions, and other mutable
state should live in an explicitly mounted runtime volume or external state
service, not under app/, content/, or public/. The offline, static, image, and
server consumers all use the filtered staged tree, and a final artifact audit
protects it from build hooks reintroducing denied material.

### Runtime asset selection

`gosx build` writes every runtime asset by default: the bootstrap chain, every
feature chunk (islands, engines, hubs, controllers, text layout, all eight
Scene3D chunks, video, payments, and the preview relay), and a `.js.map`
source-map sidecar for each. A server-rendered app that never declares a
feature does not need its chunk or its map.

`gosx.config.json`'s `build.runtime` block controls two independent things:
whether `gosx build` writes `.js.map` sidecars, and which runtime feature
chunks it skips entirely.

    {
      "build": {
        "runtime": {
          "sourceMaps": false,
          "exclude": ["scene3d", "video", "payments", "relay", "textlayout"]
        }
      }
    }

This example fits a server-rendered app with no 3D scenes, no video player,
no Stripe checkout, no cross-frame preview, and no demand-loaded text layout.
`sourceMaps: false` also drops every remaining `.js.map` sidecar.

Valid `exclude` roles: `islands`, `engines`, `hubs`, `controllers`,
`textlayout`, `scene3d` (all 30 Scene3D chunks), `video` (the HLS
runtime), `payments` (the Stripe bridge), and `relay` (the cross-frame
preview relay). An unknown role fails the build with a clear error naming
the valid set.

An excluded role's files never reach `dist/assets/runtime`, and its keys
never reach `dist/build.json`. No renderer change is required: island.go
already gates every feature tag and preload hint on whether a page uses
that feature, never on whether the manifest recorded the asset. Excluding
a feature a page does use breaks that page — `build.runtime.exclude` trusts
the project to only exclude what it does not render.

The core loader chain — `bootstrap.js`, `bootstrap-lite.js`,
`bootstrap-runtime.js`, `wasm_exec.js`, and `patch.js` — is never
excludable. `build.runtime.exclude` never skips WASM compilation; a later
`build.runtime.features` allow-list that also skips unneeded WASM builds is
a separate, future change.

Both fields default to `sourceMaps` true and nothing excluded. This includes
every available source-map sidecar. Scene3D core, WebGL, and WebGPU release
chunks omit maps because their second minification pass cannot compose them.
For framework debugging, `GOSX_BUNDLE_DEBUG=1 make build-bootstrap` generates
those chunks with matching source maps.

## Deploy

Three tiers:

1. **Static** — `gosx export` pre-renders HTML. No server needed.
2. **Server** — Go binary. SSR, actions, hubs, ISR, Scene3D, sim.
3. **Edge** — Prerendered routes at the edge, dynamic requests fall back to origin.

## Packages

The full list, with a layer, a [stability tier](docs/STABILITY.md) and a flag for whether it has Go files for js/wasm, is the generated [package map](docs/packages.md). [docs/README.md](docs/README.md) indexes the guides by topic.

| Package | Purpose |
|---------|---------|
| `gosx` | Node API, grammar, parser, compiler |
| `ir` | Intermediate representation, lowering, validation, expression parser. Experimental pre-1.0: pin an exact gosx version if you compile against it directly. |
| `island` | Island renderer, manifest generation, program serialization |
| `signal` | Reactive state: `Signal[T]`, `Computed[T]`, `Effect`, `Batch` |
| `server` | HTTP server, page rendering, caching, streaming, i18n, edge annotations, assets |
| `route` | File-based routing, layouts, data loaders, modules. Includes an EXPERIMENTAL render-profile hook (`RenderProfile`, gosx#185): pin an exact gosx version if you depend on it directly. |
| `content` | mdpp-backed Markdown/MDX/Markdown++ collection loading with typed metadata, diagnostics, and renderer hooks |
| `action` | Named mutation handlers with validation |
| `session` | Signed cookie sessions, CSRF, flash state |
| `auth` | Auth middleware, OAuth, magic links, WebAuthn |
| `hub` | WebSocket presence, fanout, shared state |
| `scene` | Scene3D: typed scene graph, PBR, shadows, glTF, particles, PostFX, WebGL + WebGPU runtimes |
| `physics` | Deterministic rigid bodies: warm-started contacts, constraints, raycasts, shape casts, conservative CCD, character controller, and Scene3D bridge. Guide: [docs/physics-character.md](docs/physics-character.md) |
| `field` | 3D vector fields, trilinear sampling, operators, per-component compression, hub streaming |
| `sim` | Server-authoritative game simulation: tick loop, snapshots, replay, spectator sync |
| `netplay` | Rollback netcode and relay for deterministic two-player games. Guide: [docs/netplay.md](docs/netplay.md) |
| `netplay/webrtc` | WebRTC transport for netplay (separate Go module). Guide: [docs/netplay.md](docs/netplay.md) |
| `det` | Floating-point math that gives identical bits on wasm, amd64 and arm64. Guide: [docs/deterministic-simulation.md](docs/deterministic-simulation.md) |
| `vessel` | Deterministic model of a large powered ship. Guide: [docs/scene3d-vessel.md](docs/scene3d-vessel.md) |
| `room` | Server-authoritative multiplayer rooms over hubs. Guide: [docs/rooms.md](docs/rooms.md) |
| `game` | Game kit: runtime, input, loop, flow, settings, boot gate and kit UI. Guide: [docs/game-kit.md](docs/game-kit.md) |
| `game/audio` | WebAudio bus graph and one-shot player; `game/audio/speech` adds voice timelines. Guide: [docs/audio.md](docs/audio.md), [docs/audio-speech.md](docs/audio-speech.md) |
| `game/replay` | Record a deterministic game cheaply and play it back with scrub, pause and step. Guide: [docs/game-replay.md](docs/game-replay.md) |
| `game/teamai` | Deterministic team and squad AI: formations, paths, steering, assignments. Guide: [docs/team-ai.md](docs/team-ai.md) |
| `game/netsync`, `game/serve`, `game/physicsys` | Client room sync with prediction, server helpers, and the physics bridge for the game runtime. Guides: [docs/rooms.md](docs/rooms.md), [docs/physics-character.md](docs/physics-character.md) |
| `motion` | Unified animation evaluator (TinyGo-clean). Guide: [docs/motion-transport.md](docs/motion-transport.md) |
| `motion/animgraph` | Skeletal animation graph: parameters, layered state machines, blend spaces. Guide: [docs/scene3d-animation.md](docs/scene3d-animation.md) |
| `markup` | Build and render node trees to HTML without the GoSX compiler. |
| `telemetry` | Optional, bounded application telemetry: typed activities, adapters, memory sink. Guide: [docs/telemetry-activities.md](docs/telemetry-activities.md) |
| `assetpipe` | Asset inventory, plan and build: KTX2 textures, IBL, LODs, meshopt. Guide: [docs/scene3d-model-preparation.md](docs/scene3d-model-preparation.md) |
| `browser` | Marker that tags island handlers as browser-owned effects |
| `buildmanifest` | The `gosx build` manifest: assets, images, runtime chunks |
| `command` | Page commands: named actions with keyboard chords. Guide: [docs/commands.md](docs/commands.md) |
| `controller` | Declarative headless browser controllers. Guide: [docs/controllers.md](docs/controllers.md) |
| `gameboy` | Optional cartridge engine for GoSX experiences |
| `hydrate` | Hydration manifest and island metadata linking server HTML to WASM islands |
| `imagepipe` | Responsive image variants written by `gosx build` |
| `oceanspec` | Swell waves of the Scene3D spectral ocean. Guide: [docs/scene3d-ocean-query.md](docs/scene3d-ocean-query.md) |
| `perf` | Performance budgets, wire-size gates and browser evidence tooling. Guide: [docs/performance-metrics.md](docs/performance-metrics.md) |
| `query` | Typed binding between URL query parameters and Go structs |
| `ratelimit` | Bounded admission shared by HTTP and realtime handlers |
| `scheduled` | Background work primitives |
| `strictcheck` | Package-aware type checking for strict `.gsx` components |
| `transpile` | Converts `.gsx` source to standard Go |
| `visual` | Pixel-level visual regression testing with headless Chrome |
| `crdt` | Conflict-free replicated documents with bloom-filter sync protocol |
| `engine` | Worker/surface model with capability declarations |
| `engine/wasm` | Standard-Go WASM engine registration, browser context, and instance lifecycle |
| `editor` | Go-native text editor building blocks (textmodel, input, highlight, toolbar, vscode shim) |
| `highlight` | Syntax highlighting for Go, GSX, JavaScript/TypeScript, JSON, and Bash |
| `client/vm` | Expression VM, tree reconciler, patch generation |
| `client/bridge` | WASM bridge for island/engine lifecycle |
| `client/wasm` | WASM entry point |
| `client/js` | Authored TypeScript browser runtime and generated bundles: bootstrap, patch applier, and feature chunks (islands, hubs, engines, Scene3D WebGL/WebGPU/glTF/animation) |
| `render` | Render bundles for Scene3D and 2D canvases (`render/bundle`, `render/bundle2d`, `render/boardgpu`) |
| `css` | Component-scoped CSS with `:where()` selectors |
| `textlayout` | Text measurement, line breaking, ellipsis |
| `format` | Source formatter for `.gsx` files |
| `lsp` | Language server protocol for editor integration |
| `islandtest` | Island program testing helpers |
| `dev` | Development server with file watching |
| `desktop` | Native desktop host backed by Windows WebView2 and macOS WKWebView, shell integration, native UI, crash reports, and update feed helpers |
| `env` | `.env` file loading with mode support |
| `cmd/gosx` | CLI tool |

## Testing

The tracked `build/go.mod` is a module boundary for generated build artifacts.
It keeps retained files under `build/` out of the root `go test ./...` and
`go list ./...` package patterns; it is not an application module. Keep or
restore this file when cleaning build outputs. New builds and exports also
write a boundary in `dist/go.mod`, so copied runtime source does not enter the
app's package pattern. Older outputs without that boundary can still be seen.

```bash
make test          # Full package test pass
make test-race     # Race detector enabled
make verify-danmuji # Regenerate .dmj specs and fail if generated Go is stale
make test-fuzz-smoke # Bounded native Go fuzzing for high-risk generated harnesses
make test-js       # Bootstrap + patch under Node test runner
make test-wasm     # WASM runtime through exported functions
make test-wasm-islands # Slim island-only WASM runtime through exported functions
make test-e2e      # chromedp browser tests against gosx dev (go test -tags e2e ./e2e)
make test-desktop  # Desktop package tests plus Windows cross-compile guards
make test-desktop-macos # macOS desktop/cmd cross-compile guardrails
make build-desktop-windows  # Windows desktop-capable CLI binaries
make build-desktop-macos    # macOS CLI binaries, including the native WKWebView backend (since v0.57.17)
make build-runtime # TinyGo production capability-profile WASM runtime builds
make canopy-index  # Memory-bounded structural index in .canopy/index.json
make canopy-stats  # Inspect the cached structural index
make ci            # Most hosted CI gates, unsharded; docs/ci-gates.md lists what it skips
```

Use the Make targets for repo-wide canopy work. They apply `.canopyignore`,
limit Go scheduler width, set a Go memory target, and keep a hard timeout/VM
ceiling around the process so generated bundles, `node_modules`, build output,
and the index cache itself cannot turn structural analysis into an OOM risk.

Client correctness is verified at four layers: pure Go VM/bridge tests, JS runtime contract tests under Node, compiler-to-bridge integration tests, and live chromedp browser tests against the docs app. The high-risk domains have explicit proof tests: auth/session tamper rejection, encrypted cookie rotation, and CSRF JSON/header paths; CRDT partition convergence, large-history sync, and tombstone persistence; physics CCD, warm-started stacks, and 10k-collider raycast scale; route specificity across static/dynamic/catch-all patterns; Scene3D 1000-level hierarchy transform propagation; and docs accessibility invariants for landmarks, named controls, duplicate IDs, and ARIA references. Danmuji `.dmj` specs add scenario/property coverage plus generated native Go fuzz harnesses for session cookie decoding, CRDT document loading, physics raycasts, and escaped router paths.

## Dependencies

The discipline is real, but it is per-package rather than per-module, and the distinction matters when you audit it.

**The root `gosx` package pulls exactly one third-party module.** `go list -deps .` returns `gotreesitter` (with its grammar packages) and nothing else. Import `gosx` alone and that is your whole external surface.

The six libraries the framework's runtime paths use:

- [gotreesitter](https://github.com/odvcencio/gotreesitter) — pure-Go tree-sitter runtime with grammar composition
- [turboquant](https://github.com/odvcencio/turboquant) — pure-Go MSE-optimal vector quantizer powering `crdt` vector quantization
- [gorilla/websocket](https://github.com/gorilla/websocket) — WebSocket support for hubs
- [rivo/uniseg](https://github.com/rivo/uniseg) — Unicode segmentation for text layout
- [golang.org/x/image](https://pkg.go.dev/golang.org/x/image) — image optimization
- [golang.org/x/net](https://pkg.go.dev/golang.org/x/net) — HTML utilities

**The module graph is larger, and `go.mod` is the honest record.** Beyond those six it carries direct requires for tooling and optional subsystems: `chromedp` and `cdproto` (the `perf` profiler and browser tests), `brotli` (asset compression), `fsnotify` (the dev watcher), `mdpp` (Markdown++ in `content`), `pixelmatch` (visual regression), `go-redis` and `miniredis` (the optional Redis stores and their tests), `selena` (shader compilation), and `golang.org/x/sys`. Imports and their transitive requirements enter the graph when used, rather than being pinned for prospective integrations.

**No CGo.** `CGO_ENABLED=0 go build ./...` is clean, and `windows/amd64`, `darwin/arm64` and `linux/arm64` all cross-compile clean. `GOOS=js GOARCH=wasm` builds every package, with no exceptions — `make build-wasm-all` is a CI gate, so this sentence fails the build rather than going stale.

**No JavaScript toolchain** — for your app. The framework itself owns a
TypeScript browser-runtime pipeline and vendors `hls.min.js` for HLS playback;
generated bundles are checked against those authored sources. The claim is
about application builds, and there it holds: no Node, npm, or bundler config.

## Built On

GoSX is built on [gotreesitter](https://github.com/odvcencio/gotreesitter), a clean-room reimplementation of the tree-sitter runtime in pure Go. gotreesitter enables in-process grammar composition — GoSX extends Go's own grammar with native markup syntax, which is how `.gsx` files are parsed without code generation or external build tools.

The same compiler infrastructure powers [Arbiter](https://github.com/odvcencio/arbiter) (a governed outcomes language), [Danmuji](https://github.com/odvcencio/danmuji) (a BDD testing language for Go), and [Ferrous Wheel](https://github.com/odvcencio/ferrous-wheel) (Rust-inspired syntax for Go).

## Status

GoSX is pre-1.0. The current release is **v0.71.0**. The five primitives (Server, Action, Island, Engine, Hub) are stable in shape — we do not expect their top-level API to change before 1.0. `scene` is stable for the contract in [docs/scene3d-v1-support.md](docs/scene3d-v1-support.md); newer Scene3D features may change. Subsystems like `ir`, `desktop`, `field`, and `sim`, and the newer game, room, netplay, animation-graph and telemetry packages, are still under active development and may take breaking changes ([stability tiers](docs/STABILITY.md)); each such change is called out explicitly in [CHANGELOG.md](./CHANGELOG.md) with a migration path.

If you're evaluating GoSX for production work, the server + island + route + engine + scene stack has been used in production. The sim layer has production users but is newer.

## License

MIT
