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
	got := ShapeDocumentScripts(shapeHead, shapeBody)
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
		"VM island":           {head: vm, body: shapeBody, full: true},
		"engine":              {head: engine, body: shapeBody, full: true},
		"EnableBootstrap":     {head: asked, body: shapeBody, full: true},
		"region":              {head: shapeHead, body: `<div data-gosx-region="r"></div>`, full: true},
		"action":              {head: shapeHead, body: `<div data-gosx-action="/x"></div>`, full: true},
		"deferred slot":       {head: shapeHead, body: `<div id="d" data-gosx-deferred></div>`, full: true},
		"application script":  {head: shapeHead, body: `<script src="/app.js"></script>`, full: true},
		"inline runtime call": {head: shapeHead, body: `<script>window.__gosx.navigation</script>`, full: true, live: true},
		"watch":               {head: shapeHead, body: `<form data-gosx-watch="x"></form>`, full: true, live: true},
		"live":                {head: shapeHead, body: `<div data-gosx-live-src="/x"></div>`, full: true, live: true},
		"filter":              {head: shapeHead, body: `<input data-gosx-filter="x">`, full: true, live: true},
		"heartbeat":           {head: shapeHead, body: `<div data-gosx-heartbeat="/x"></div>`, live: true},
		"revalidate":          {head: shapeHead, body: `<div data-gosx-revalidate-src="/x"></div>`, live: true},
		"countdown":           {head: shapeHead, body: `<time data-gosx-countdown="x"></time>`, live: true},
		"beacon":              {head: shapeHead + `<script type="application/json" data-gosx-navigation-beacon>{}</script>`, body: shapeBody, live: true},
	} {
		got := ShapeDocumentScripts(test.head, test.body)
		if full := !strings.Contains(got, runtimehost.IslandCoreAsset.Path); full != test.full {
			t.Errorf("%s: full bootstrap = %v, want %v", name, full, test.full)
		}
		if live := !strings.Contains(got, runtimehost.NavigationLoaderAsset.Path); live != test.live {
			t.Errorf("%s: eager navigation = %v, want %v", name, live, test.live)
		}
	}
}
