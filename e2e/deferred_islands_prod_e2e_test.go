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

	"github.com/chromedp/chromedp"

	"m31labs.dev/gosx"
)

// An island registered inside a streamed ctx.SuspenseState block reaches the
// browser as a manifest delta and becomes interactive. The fixture is
// e2e/testdata/deferred-islands, built with `gosx build --prod`.
func TestDeferredIslandsHydrate(t *testing.T) {
	chrome := e2eChromePath(t)
	root := e2eRepoRoot(t)
	fixture := filepath.Join(t.TempDir(), "deferred-islands")
	copyFixtureTree(t, filepath.Join(root, "e2e", "testdata", "deferred-islands"), fixture)
	module := fmt.Sprintf("module example.com/gosx-deferred-islands\n\ngo %s\n\nrequire m31labs.dev/gosx v0.0.0\n\nreplace m31labs.dev/gosx => %s\n", gosx.MinGoVersion, filepath.ToSlash(root))
	if err := os.WriteFile(filepath.Join(fixture, "go.mod"), []byte(module), 0644); err != nil {
		t.Fatal(err)
	}
	build := exec.Command("go", "run", "./cmd/gosx", "build", "--prod", fixture)
	build.Dir = root
	build.Env = append(os.Environ(), "GOWORK=off")
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("production fixture build: %v\n%s", err, output)
	}
	port := freeE2EPort(t)
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
	logs := startBuiltFixture(t, filepath.Join(fixture, "dist"), port)
	if err := waitForHealthy(baseURL+"/after-boot", 45*time.Second); err != nil {
		t.Fatalf("%v\n%s", err, logs.String())
	}

	for _, tc := range []struct {
		path, name string
		shell      bool
		link       bool
	}{
		{"/after-boot", "delta applies to a running runtime", true, false},
		{"/before-boot", "delta arrives before the runtime boots", true, false},
		{"/bare", "delta loads the island runtime itself", false, false},
		{"/before-boot", "a link brings the delta in with the page", true, true},
		{"/bare", "a link brings the delta and its scripts", false, true},
	} {
		name := strings.TrimPrefix(tc.path, "/")
		if tc.link {
			name += "-by-link"
		}
		t.Run(name, func(t *testing.T) {
			page := newBrowserPage(t, chrome, nil, 800, 600, "", 90*time.Second)
			if tc.link {
				page.navigate(t, baseURL+"/links")
				page.waitFor(t, `!!window.__gosx?.ready || !!window.__gosx_page_nav`, 30*time.Second, "navigation runtime")
				var ignored any
				page.eval(t, `window.__stay = true`, &ignored)
				if err := chromedp.Run(page.ctx, chromedp.Click("#to-"+strings.TrimPrefix(tc.path, "/"), chromedp.ByQuery)); err != nil {
					t.Fatal(err)
				}
			} else {
				page.navigate(t, baseURL+tc.path)
			}
			page.waitFor(t, `!!document.querySelector('#late-counter')`, 30*time.Second, "streamed island markup")
			if tc.shell {
				page.waitFor(t, `!!window.__gosx?.islands?.get(document.querySelector('#shell-counter')?.closest('[data-gosx-island]')?.id)`, 30*time.Second, "shell island hydrated")
			}
			// Hydrated means the runtime owns the island root, not only that the
			// server markup is present.
			page.waitFor(t, `(()=>{const root=document.querySelector('#late-counter')?.closest('[data-gosx-island]');const island=window.__gosx?.islands?.get(root?.id);return !!island&&island.root===root&&island.listeners.some(e=>e.type==='click'&&e.target===root);})()`, 45*time.Second, "streamed island hydrated")
			if err := chromedp.Run(page.ctx, chromedp.Click("#late-inc", chromedp.ByQuery)); err != nil {
				t.Fatal(err)
			}
			page.waitFor(t, `document.querySelector('#late-count').textContent==='1'`, 10*time.Second, "streamed island click changes its text")
			if tc.link {
				var stayed bool
				if page.eval(t, `window.__stay === true`, &stayed); !stayed {
					t.Fatal("the link loaded the page in full, so this case shows nothing")
				}
			}
			if tc.shell {
				if err := chromedp.Run(page.ctx, chromedp.Click("#shell-inc", chromedp.ByQuery)); err != nil {
					t.Fatal(err)
				}
				page.waitFor(t, `document.querySelector('#shell-count').textContent==='1'`, 10*time.Second, "shell island still works")
			}
			if errors := page.PageErrors(); len(errors) > 0 {
				t.Fatalf("page errors: %v\n%s", errors, logs.String())
			}
		})
	}
}
