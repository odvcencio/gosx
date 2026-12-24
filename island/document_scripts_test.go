package island

import (
	"strings"
	"testing"

	runtimehost "m31labs.dev/gosx/client/runtime/host"
)

const shapeHead = `<script defer data-gosx-script="host-compat" src="/gosx/host.js"></script>` +
	`<script data-gosx-navigation="true" defer src="/gosx/nav.js" data-gosx-navigation-cues-url="/gosx/cues.js"></script>` +
	`<link rel="preload" href="/gosx/bootstrap-feature-islands.js" as="script"/>` +
	`<script id="gosx-manifest" type="application/json">{"version":"0.1.0","islands":[{"id":"a","programRef":"/a.wasm","programFormat":"aot"}],"bundles":{},"runtime":{"path":""}}</script>` +
	`<script defer data-gosx-script="patch" src="/gosx/patch.js"></script>` + "\n" +
	`<script defer data-gosx-script="bootstrap" data-gosx-bootstrap-mode="full" src="/gosx/runtime.js"></script>`

// The attributes a real server-rendered island page carries.
const shapeBody = `<html data-gosx-document="true" data-gosx-document-id="d" data-gosx-navigation-state="idle" data-gosx-bootstrap-mode="full">` +
	`<body data-gosx-document-body="true" data-gosx-enhancement-layer="html" data-gosx-bootstrap-mode="full">` +
	`<a href="/" data-gosx-link="">Home</a><div id="a" data-gosx-island="Counter" data-gosx-enhance="island" data-gosx-enhance-layer="runtime" data-gosx-fallback="server"><button data-gosx-path="0" data-gosx-on-click="x">0</button></div></body>`

func TestShapeDocumentScriptsUsesTheCoreAndTheLoader(t *testing.T) {
	got := ShapeDocumentScripts(shapeHead, "", "", shapeBody)
	for _, want := range []string{
		`data-gosx-bootstrap-mode="islands"`, `src="` + runtimehost.IslandCoreAsset.Path + `"`,
		`data-gosx-navigation-patch-url="/gosx/patch.js"`, `src="` + runtimehost.NavigationLoaderAsset.Path + `"`,
		`data-gosx-navigation-runtime-url="/gosx/nav.js"`, `data-gosx-navigation-cues-url="/gosx/cues.js"`,
	} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %s in\n%s", want, got)
		}
	}
	for _, unwanted := range []string{"/gosx/runtime.js", `data-gosx-script="patch"`, "bootstrap-feature-islands"} {
		if strings.Contains(got, unwanted) {
			t.Errorf("still has %s in\n%s", unwanted, got)
		}
	}
}

// Each of these needs something only the full bootstrap or the navigation
// runtime does, so the page keeps it.
func TestShapeDocumentScriptsKeepsWhatAPageUses(t *testing.T) {
	vm := strings.Replace(shapeHead, `"programFormat":"aot"`, `"programFormat":"json"`, 1)
	engine := strings.Replace(shapeHead, `"bundles":{}`, `"engines":[{"id":"e"}]`, 1)
	asked := strings.Replace(shapeHead, `data-gosx-bootstrap-mode="full"`, `data-gosx-bootstrap-mode="full" data-gosx-full-runtime`, 1)
	for name, test := range map[string]struct {
		head, body string
		full, live bool
	}{
		"VM island":           {head: vm, body: shapeBody, full: true, live: true},
		"engine":              {head: engine, body: shapeBody, full: true, live: true},
		"EnableBootstrap":     {head: asked, body: shapeBody, full: true},
		"region":              {head: shapeHead, body: `<div data-gosx-region="r"></div>`, full: true, live: true},
		"action":              {head: shapeHead, body: `<div data-gosx-action="/x"></div>`, full: true, live: true},
		"deferred slot":       {head: shapeHead, body: `<div id="d" data-gosx-deferred></div>`, full: true, live: true},
		"application script":  {head: shapeHead, body: `<script src="/app.js"></script>`, full: true, live: true},
		"inline runtime call": {head: shapeHead, body: `<script>window.__gosx.navigation</script>`, full: true, live: true},
		"watch":               {head: shapeHead, body: `<form data-gosx-watch="x"></form>`, full: true, live: true},
		"live":                {head: shapeHead, body: `<div data-gosx-live-src="/x"></div>`, full: true, live: true},
		"filter":              {head: shapeHead, body: `<input data-gosx-filter="x">`, full: true, live: true},
		"heartbeat":           {head: shapeHead, body: `<div data-gosx-heartbeat="/x"></div>`, live: true},
		"revalidate":          {head: shapeHead, body: `<div data-gosx-revalidate-src="/x"></div>`, live: true},
		"countdown":           {head: shapeHead, body: `<time data-gosx-countdown="x"></time>`, live: true},
		"beacon":              {head: shapeHead + `<script type="application/json" data-gosx-navigation-beacon>{}</script>`, body: shapeBody, live: true},
	} {
		got := ShapeDocumentScripts(test.head, "", "", test.body)
		if full := !strings.Contains(got, runtimehost.IslandCoreAsset.Path); full != test.full {
			t.Errorf("%s: full bootstrap = %v, want %v", name, full, test.full)
		}
		if live := !strings.Contains(got, runtimehost.NavigationLoaderAsset.Path); live != test.live {
			t.Errorf("%s: eager navigation = %v, want %v", name, live, test.live)
		}
	}
}

const navHead = `<script defer data-gosx-script="host-compat" src="/gosx/host.js"></script>` +
	`<script data-gosx-navigation="true" defer src="/gosx/nav.js"></script>`

// The loader is only for a page that certainly has nothing to run before the
// visitor navigates. Anything else keeps the runtime.
func TestShapeDocumentScriptsKeepsTheRuntimeWhenInDoubt(t *testing.T) {
	bootstrap := func(mode string) string {
		return navHead + `<script defer data-gosx-script="bootstrap" data-gosx-bootstrap-mode="` + mode + `" src="/gosx/b.js"></script>`
	}
	for name, test := range map[string]struct {
		head, body string
		eager      bool
	}{
		"plain links":        {navHead, `<body data-gosx-navigation-state="idle"><a href="/x" data-gosx-link>x</a></body>`, false},
		"a form":             {navHead, `<form action="/x" data-gosx-form><input name="on"></form>`, false},
		"names in text":      {navHead, `<p>data-gosx-countdown onclick="x" &lt;script src=x&gt;</p>`, false},
		"names in a comment": {navHead, `<!-- <div data-gosx-live-src="/x" onclick="y"> --><p>x</p>`, false},
		"names in CSS":       {navHead + `<style>[data-gosx-countdown]{color:red}/* <script> */</style>`, `<p>x</p>`, false},
		"data script":        {navHead, `<script type="application/ld+json">{"a":"onclick="}</script>`, false},
		"telemetry consent":  {navHead + `<script>window.__gosx_telemetry_config=Object.assign({},window.__gosx_telemetry_config||{},{"enabled":false});</script>`, `<p>x</p>`, false},

		"cue toggle":              {navHead, `<button data-gosx-cue-toggle>m</button>`, true},
		"reorder":                 {navHead, `<ul data-gosx-reorder="/x"></ul>`, true},
		"transfer":                {navHead, `<ul data-gosx-transfer="/x"></ul>`, true},
		"toast host":              {navHead, `<div data-gosx-toast-host></div>`, true},
		"countdown":               {navHead, `<time data-gosx-countdown="x">x</time>`, true},
		"revalidate":              {navHead, `<div data-gosx-revalidate-src="/x"></div>`, true},
		"heartbeat":               {navHead, `<div data-gosx-heartbeat="/x"></div>`, true},
		"live":                    {navHead, `<div data-gosx-live-src="/x"></div>`, true},
		"filter":                  {navHead, `<input data-gosx-filter="x">`, true},
		"watch":                   {navHead, `<form data-gosx-watch="x"></form>`, true},
		"action":                  {navHead, `<button data-gosx-action="/x">x</button>`, true},
		"render prefetch":         {navHead, `<a href="/x" data-gosx-prefetch="render">x</a>`, true},
		"forced prefetch":         {navHead, `<a href="/x" data-gosx-prefetch="force">x</a>`, true},
		"beacon":                  {navHead + `<script type="application/json" data-gosx-navigation-beacon>{}</script>`, `<p>x</p>`, true},
		"disclosure":              {navHead, `<button data-gosx-disclosure-target="#m">M</button><div id="m" data-gosx-disclosure hidden></div>`, true},
		"deferred slot":           {navHead, `<div id="d" data-gosx-deferred>loading</div>`, true},
		"region":                  {navHead, `<div data-gosx-region="r">x</div>`, true},
		"full bootstrap":          {bootstrap("full"), `<p>x</p>`, true},
		"external script":         {navHead + `<script defer src="/app.js"></script>`, `<p>x</p>`, true},
		"managed script":          {navHead + `<script data-gosx-script="managed" src="/app.js"></script>`, `<p>x</p>`, true},
		"inline script":           {navHead, `<script>fetch("/x").then(show)</script>`, true},
		"inline handler":          {navHead, `<button onclick="window.__gosx.cues.toggle()">m</button>`, true},
		"inline handler, caps":    {navHead, `<img src=x ONERROR = 'f()'>`, true},
		"script URL":              {navHead, `<a href="javascript:window.__gosx.cues.toggle()">m</a>`, true},
		"upper-case attribute":    {navHead, `<time DATA-GOSX-COUNTDOWN="2027-01-01T00:00:00Z">x</time>`, true},
		"upper-case prefetch":     {navHead, `<a href="/x" Data-Gosx-Prefetch="Render">x</a>`, true},
		"companion":               {navHead + `<script defer data-gosx-navigation-companion="countdown" src="/c.js"></script>`, `<p>x</p>`, true},
		"unterminated markup":     {navHead, `<div title="`, true},
		"feature after a raw tag": {navHead, `<textarea></p></textarea><i data-gosx-toast-host></i>`, true},
		"standalone script":       {navHead, `<script data-gosx-standalone>paint()</script>`, false},
		"standalone file":         {navHead + `<script data-gosx-standalone defer src="/count.js"></script>`, `<p>x</p>`, false},
		"standalone and live":     {navHead, `<script data-gosx-standalone>paint()</script><time data-gosx-countdown="x">x</time>`, true},
	} {
		got := ShapeDocumentScripts(test.head, "", "", test.body)
		if eager := !strings.Contains(got, runtimehost.NavigationLoaderAsset.Path); eager != test.eager {
			t.Errorf("%s: eager navigation = %v, want %v", name, eager, test.eager)
		}
		// The lite bootstrap serves disclosures. Everything else that keeps the
		// runtime without a bootstrap keeps it with a lite one too.
		if !strings.HasPrefix(test.head, navHead) || strings.Contains(test.head, `data-gosx-script="bootstrap"`) {
			continue
		}
		lite := bootstrap("lite") + strings.TrimPrefix(test.head, navHead)
		want := test.eager && name != "disclosure"
		got = ShapeDocumentScripts(lite, "", "", test.body)
		if eager := !strings.Contains(got, runtimehost.NavigationLoaderAsset.Path); eager != want {
			t.Errorf("%s with a lite bootstrap: eager navigation = %v, want %v", name, eager, want)
		}
		if !strings.Contains(got, `src="/gosx/b.js"`) {
			t.Errorf("%s: the lite bootstrap is gone:\n%s", name, got)
		}
	}
	// A heartbeat page keeps the runtime but still runs its islands on the core,
	// unless an inline handler could call an API the core does not have.
	handler := strings.Replace(shapeBody, `<a href="/"`, `<a onclick="window.__gosx.cues.toggle()" href="/"`, 1)
	if got := ShapeDocumentScripts(shapeHead, "", "", handler); strings.Contains(got, runtimehost.IslandCoreAsset.Path) {
		t.Errorf("an inline handler kept the core:\n%s", got)
	}
}

// The server passes the attributes of <html> and <body> apart from the body.
func TestShapeDocumentScriptsReadsTheOuterTags(t *testing.T) {
	for name, test := range map[string]struct {
		html, body string
		loader     bool
	}{
		"plain":            {` lang="en"`, ` class="page" data-gosx-main="true"`, true},
		"watcher on body":  {` lang="en"`, ` data-gosx-watch="cart"`, false},
		"handler on html":  {` onclick="open()"`, ``, false},
		"unfinished value": {` lang="en`, ``, false},
	} {
		got := ShapeDocumentScripts(navHead, test.html, test.body, `<a href="/" data-gosx-link>Home</a>`)
		if strings.Contains(got, runtimehost.NavigationLoaderAsset.Path) != test.loader {
			t.Errorf("%s: loader = %v, want %v\n%s", name, !test.loader, test.loader, got)
		}
	}
}

// Every request makes this choice, so reading a large page must not allocate in
// proportion to it.
func TestShapeDocumentScriptsDoesNotAllocateWithPageSize(t *testing.T) {
	rows := strings.Repeat(`<li class="row"><a href="/x" data-gosx-link>row</a></li>`, 400)
	vm := strings.Replace(shapeHead, `"programRef":"/a.wasm","programFormat":"aot"`, `"programRef":"/a.gxi","programFormat":"json"`, 1)
	for name, test := range map[string]struct {
		head string
		want float64
	}{
		"loader page":    {navHead, 1},
		"VM island page": {vm, 0},
		// These islands-only pages get the loader: one allocation, for the head.
		"full bootstrap page": {strings.Replace(shapeHead, `data-gosx-bootstrap-mode="full"`, `data-gosx-bootstrap-mode="full" data-gosx-full-runtime`, 1), 1},
		// An application script keeps every script, so nothing is rewritten.
		"full bootstrap, kept": {shapeHead + `<script defer src="/app.js"></script>`, 0},
	} {
		if got := testing.AllocsPerRun(20, func() { ShapeDocumentScripts(test.head, ` lang="en"`, ` class="page" data-gosx-main="true"`, rows) }); got > test.want {
			t.Errorf("%s: %v allocations, want at most %v", name, got, test.want)
		}
	}
}

// The documentation pages as a production build serves them: a guide with copy
// buttons on the lite bootstrap, and a guide with a live island on the full one.
func TestShapeDocumentScriptsDocumentationPagesGetTheLoader(t *testing.T) {
	copyButton := `<figure data-gosx-copy-scope><button data-gosx-copy-button data-gosx-copy-label="Copy">Copy</button><span data-gosx-copy-status></span></figure>`
	lite := navHead + `<script defer data-gosx-script="bootstrap" data-gosx-bootstrap-mode="lite" src="/gosx/lite.js"></script>`
	asked := strings.Replace(shapeHead, `data-gosx-bootstrap-mode="full"`, `data-gosx-bootstrap-mode="full" data-gosx-full-runtime`, 1)
	for name, test := range map[string]struct{ head, body, bootstrap string }{
		"getting started": {lite, copyButton, "/gosx/lite.js"},
		"islands":         {asked, shapeBody + copyButton, "/gosx/runtime.js"},
	} {
		got := ShapeDocumentScripts(test.head, "", "", test.body)
		if !strings.Contains(got, runtimehost.NavigationLoaderAsset.Path) {
			t.Errorf("%s: the page does not get the loader:\n%s", name, got)
		}
		if !strings.Contains(got, `src="`+test.bootstrap+`"`) {
			t.Errorf("%s: the bootstrap its copy buttons need is gone:\n%s", name, got)
		}
	}
}

func TestAOTOnlyManifest(t *testing.T) {
	aot := `{"id":"a","programRef":"/a.wasm","programFormat":"aot"}`
	for text, want := range map[string]bool{
		`{"version":"0.1.0","islands":[` + aot + `],"bundles":{},"runtime":{"path":""}}`:     true,
		"{\n  \"islands\": [\n    " + aot + ",\n    " + aot + "\n  ],\n  \"engines\": []\n}": true,
		`{"islands":[{"programRef":"/a.wasm","props":{"s":"],}\"{"}}],"hubs":null}`:          true,
		`{"islands":[{"static":true},` + aot + `]}`:                                          true,
		`{"islands":[` + aot + `],"engines":[{"id":"e"}]}`:                                   false,
		`{"islands":[` + aot + `],"hubs":[{"id":"h"}]}`:                                      false,
		`{"islands":[` + aot + `,{"programRef":"/b.gxi","programFormat":"json"}]}`:           false,
		`{"islands":[{"static":true}]}`:                                                      false,
		`{"islands":[]}`:                                                                     false,
		`{"islands":[` + aot + `]`:                                                           false,
		`{"islands":[` + aot + `]} extra`:                                                    false,
		``:                                                                                   false,
	} {
		if got := aotOnlyManifest(text); got != want {
			t.Errorf("aotOnlyManifest(%s) = %v, want %v", text, got, want)
		}
	}
}
