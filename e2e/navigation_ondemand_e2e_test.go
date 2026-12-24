//go:build e2e

package e2e

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const onDemandPlainPage = `package plain

func Page() Node {
	return <main>
		<h1 id="plain">Plain</h1>
		<a id="self" href="/plain" data-gosx-link>Plain</a>
		<a id="to-counter" href="/counter">Counter</a>
		<form id="search" action="/counter" method="get">
			<input name="q" value="go" />
			<button id="send" type="submit">Send</button>
		</form>
	</main>
}
`

const onDemandVMPage = `package vmcounter

import "m31labs.dev/gosx/signal"

//gosx:island
func VMCounter() Node {
	count := signal.New(0)
	increment := func() { count.Set(count.Get() + 1) }
	return <div>
		<button id="vm-button" onClick={increment}>{count.Get()}</button>
		<If when={count.Get() > 2}><span>high</span></If>
	</div>
}

func Page() Node {
	return <main>
		<VMCounter />
	</main>
}
`

// TestProductionBuildLoadsNavigationAndRuntimeOnDemand drives the two smaller
// payloads in a real browser: a page without an island loads no navigation
// runtime until it is used, an ahead-of-time island page runs on the
// island-only core, and a later VM island page replaces the core with the full
// runtime without reloading the document.
func TestProductionBuildLoadsNavigationAndRuntimeOnDemand(t *testing.T) {
	chrome := e2eChromePath(t)
	root := e2eRepoRoot(t)
	work := t.TempDir()
	gosxBin := gosxDevBinary(t, root)
	app := filepath.Join(work, "app")
	run := func(dir, name string, args ...string) string {
		command := exec.Command(name, args...)
		command.Dir = dir
		command.Env = append(os.Environ(), "GOWORK=off")
		output, err := command.CombinedOutput()
		if err != nil {
			t.Fatalf("%s %s: %v\n%s", name, strings.Join(args, " "), err, output)
		}
		return string(output)
	}
	run(work, gosxBin, "init", app, "--module", "example.com/ondemand")
	run(app, "go", "mod", "edit", "-replace", "m31labs.dev/gosx="+root)
	write := func(rel string, body []byte) {
		path := filepath.Join(app, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, body, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"page.gsx", "page.server.go"} {
		body, err := os.ReadFile(filepath.Join(root, "perf", "wire", "testdata", "counter", name))
		if err != nil {
			t.Fatal(err)
		}
		write("app/counter/"+name, body)
	}
	write("app/plain/page.gsx", []byte(onDemandPlainPage))
	write("app/vmcounter/page.gsx", []byte(onDemandVMPage))
	if output, err := productionBuild(t, app, ".").CombinedOutput(); err != nil {
		t.Fatalf("gosx build --prod: %v\n%s", err, output)
	}

	port := freeE2EPort(t)
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
	logs := startBuiltFixture(t, filepath.Join(app, "dist"), port)
	if err := waitForHealthy(baseURL+"/", 45*time.Second); err != nil {
		t.Fatalf("%v\n%s", err, logs.String())
	}

	open := func(t *testing.T, path string) *browserPage {
		page := newBrowserPage(t, chrome, nil, 1024, 768, "", 60*time.Second)
		page.navigate(t, baseURL+path)
		page.waitFor(t, `document.readyState === "complete"`, 10*time.Second, "page load")
		page.eval(t, `window.__sameDocument = true`, nil)
		return page
	}
	requested := func(page *browserPage, part string) bool {
		return page.anyRequest(func(url string) bool { return strings.Contains(url, part) })
	}
	const sameDocument = `window.__sameDocument === true`
	wait := func(t *testing.T, page *browserPage, expr, what string) {
		if !page.pollFor(expr, 15*time.Second) {
			t.Fatalf("waiting for %s\nconsole:\n%s\npage errors: %v\nrequests: %v", what, page.Console(), page.PageErrors(), page.Requests())
		}
	}
	// The island is interactive once a click changes its text.
	counts := func(t *testing.T, page *browserPage, selector string) {
		wait(t, page, `(() => { const i = document.querySelector("[data-gosx-island]"); return !!i && !!window.__gosx.islands && window.__gosx.islands.has(i.id); })()`, "island hydration")
		var before string
		page.eval(t, `document.querySelector("`+selector+`").textContent`, &before)
		page.eval(t, `document.querySelector("`+selector+`").click()`, nil)
		wait(t, page, fmt.Sprintf(`document.querySelector(%q).textContent !== %q`, selector, before), "island patch")
	}

	t.Run("first click and Back", func(t *testing.T) {
		page := open(t, "/plain")
		if requested(page, "/navigation-managed.") {
			t.Fatal("the navigation runtime loaded before anything asked for it")
		}
		var current string
		page.eval(t, `document.querySelector("#self").getAttribute("aria-current")`, &current)
		if current != "page" {
			t.Fatalf("the link to this page is not marked current: %q", current)
		}
		// The starter home page links to itself twice.
		home := open(t, "/")
		if requested(home, "/navigation-managed.") || requested(home, "/bootstrap") {
			t.Fatalf("the starter home page must open with the loader alone: %v", home.Requests())
		}
		page.eval(t, `document.querySelector("#to-counter").click()`, nil)
		wait(t, page, sameDocument+` && location.pathname.replace(/\/$/, "") === "/counter" && !!document.querySelector("[data-gosx-island] button")`, "soft navigation to the counter")
		counts(t, page, "[data-gosx-island] button")
		if !requested(page, "/islands-managed.") || requested(page, "/bootstrap-runtime.") {
			t.Fatalf("an ahead-of-time island page must run on the core: %v", page.Requests())
		}
		page.eval(t, `history.back()`, nil)
		wait(t, page, sameDocument+` && location.pathname.replace(/\/$/, "") === "/plain" && !!document.querySelector("#plain")`, "Back")
	})

	t.Run("first form submit", func(t *testing.T) {
		page := open(t, "/plain")
		page.eval(t, `document.querySelector("#send").click()`, nil)
		wait(t, page, sameDocument+` && location.search === "?q=go" && !!document.querySelector("[data-gosx-island]")`, "soft form submit")
	})

	t.Run("core upgrades to the full runtime", func(t *testing.T) {
		page := open(t, "/counter")
		counts(t, page, "[data-gosx-island] button")
		if requested(page, "/bootstrap-runtime.") || requested(page, "/navigation-managed.") {
			t.Fatalf("a first island view must load neither full runtime: %v", page.Requests())
		}
		page.eval(t, `window.__gosx.navigation.navigate("/vmcounter")`, nil)
		wait(t, page, sameDocument+` && location.pathname.replace(/\/$/, "") === "/vmcounter" && !!document.querySelector("#vm-button")`, "soft navigation to the VM island")
		counts(t, page, "#vm-button")
		page.eval(t, `history.back()`, nil)
		// The URL changes before the document does, so wait for both.
		wait(t, page, sameDocument+` && location.pathname.replace(/\/$/, "") === "/counter" && !document.querySelector("#vm-button") && !!document.querySelector("[data-gosx-island] button")`, "Back to the AOT island")
		counts(t, page, "[data-gosx-island] button")
	})
}
