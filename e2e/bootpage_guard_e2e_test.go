//go:build e2e

package e2e

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"m31labs.dev/gosx/game/boot/bootpage"
)

// TestBootpageGuardBrowser drives the embedded watchdog in real Chrome:
// spec-conformant MutationObservers either loop forever (the callback
// counter in the init script caps delivery so the tab stays measurable and
// the count itself is the failure) or settle. Document hits on the test
// server count watchdog-triggered reloads.
func TestBootpageGuardBrowser(t *testing.T) {
	chrome := e2eChromePath(t)
	script := bootpage.WatchdogSource()
	if strings.Contains(script, "</script") {
		t.Fatal("watchdog source would close its own script tag")
	}

	var mu sync.Mutex
	hits := map[string]*atomic.Int32{}
	count := func(path string) int32 {
		mu.Lock()
		c := hits[path]
		mu.Unlock()
		if c == nil {
			return 0
		}
		return c.Load()
	}
	pages := map[string]string{
		"/loop-label":                 `<div data-boot-root data-boot="loading" data-boot-budget-ms="80" data-boot-manual-title="Manual" data-boot-retry-label="Retry now"><button data-boot-retry>Retry</button></div>`,
		"/loop-error":                 `<div data-boot-root data-boot="loading" data-boot-budget-ms="80" data-boot-error-selector="#err"><div data-boot-title>Loading</div><div id="err"></div></div>`,
		"/loop-draft":                 `<div data-boot-root data-boot="loading" data-boot-budget-ms="80" data-boot-draft-selector="textarea"><textarea></textarea><button data-boot-retry>Retry</button></div>`,
		"/loop-blocked":               `<div data-boot-root data-boot="loading" data-boot-budget-ms="80" data-boot-blocked-selector="[data-boot-blocked]"><div data-boot-blocked></div><button data-boot-retry>Retry</button></div>`,
		"/draft":                      `<div data-boot-root data-boot="loading" data-boot-budget-ms="120" data-boot-draft-selector="textarea" data-boot-failed-title="Failed"><textarea id="draft"></textarea><button data-boot-retry>Retry</button></div>`,
		"/outside":                    `<div data-boot-root data-boot="loading" data-boot-budget-ms="120" data-boot-draft-selector="textarea" data-boot-failed-title="Failed"><button data-boot-retry>Retry</button></div><textarea id="outside"></textarea>`,
		"/replace-root":               `<div data-boot-root id="root" data-boot="loading" data-boot-budget-ms="400" data-boot-draft-selector="textarea" data-boot-failed-title="Failed"><textarea id="draft"></textarea><button data-boot-retry>Retry</button></div>`,
		"/replace-field":              `<div data-boot-root data-boot="loading" data-boot-budget-ms="400" data-boot-draft-selector="textarea" data-boot-failed-title="Failed"><textarea id="draft"></textarea><button data-boot-retry>Retry</button></div>`,
		"/busy":                       `<div data-boot-root data-boot="loading" data-boot-budget-ms="120" data-boot-busy-selector="#rec"><button data-boot-retry>Retry</button></div><div id="rec" aria-busy="true"></div>`,
		"/ready-after":                `<div data-boot-root data-boot="loading" data-boot-budget-ms="100" data-boot-recovery="manual" data-boot-ready-selector="#app"><div data-boot-title>Loading</div></div>`,
		"/replace-root-no-retry":      `<div data-boot-root id="root" data-boot="loading" data-boot-budget-ms="400" data-boot-draft-selector="textarea" data-boot-failed-title="Failed"><textarea id="draft"></textarea></div>`,
		"/replace-field-no-retry":     `<div data-boot-root data-boot="loading" data-boot-budget-ms="400" data-boot-draft-selector="textarea" data-boot-failed-title="Failed"><textarea id="draft"></textarea></div>`,
		"/ready-outside-manual":       `<div data-boot-root data-boot="loading" data-boot-budget-ms="100" data-boot-recovery="manual" data-boot-ready-selector="#app"><div data-boot-title>Loading</div></div>`,
		"/ready-outside-failed":       `<div data-boot-root data-boot="loading" data-boot-budget-ms="100" data-boot-busy-selector="#rec" data-boot-ready-selector="#app"><button data-boot-retry>Retry</button></div><div id="rec" aria-busy="true"></div>`,
		"/draft-clear":                `<div data-boot-root data-boot="loading" data-boot-budget-ms="150" data-boot-draft-selector="textarea" data-boot-failed-title="Failed"><textarea id="draft"></textarea><button data-boot-retry>Retry</button></div>`,
		"/editable-late":              `<div data-boot-root data-boot="loading" data-boot-budget-ms="300" data-boot-draft-selector="[contenteditable]" data-boot-failed-title="Failed"><div data-boot-title>Loading</div></div>`,
		"/default":                    `<div data-boot-root data-boot="loading" data-boot-budget-ms="100" data-boot-recovering-title="Recovering" data-boot-failed-title="Failed"><div data-boot-title>Loading</div></div>`,
		"/draft-outside-replace-root": `<div data-boot-root id="root" data-boot="loading" data-boot-budget-ms="1500" data-boot-draft-selector="textarea" data-boot-failed-title="Failed"><button data-boot-retry>Retry</button></div><textarea id="outside"></textarea>`,
		"/draft-moved-replace-root":   `<div data-boot-root id="root" data-boot="loading" data-boot-budget-ms="1500" data-boot-draft-selector="textarea" data-boot-failed-title="Failed"><textarea id="draft"></textarea><button data-boot-retry>Retry</button></div>`,
		"/editable-served":            `<div data-boot-root data-boot="loading" data-boot-budget-ms="1500" data-boot-draft-selector="[contenteditable]" data-boot-failed-title="Failed"><button data-boot-retry>Retry</button></div>`,
		"/readd":                      `<div data-boot-root data-boot="loading" data-boot-budget-ms="1500" data-boot-draft-selector="textarea" data-boot-failed-title="Failed"><textarea id="draft"></textarea><button data-boot-retry>Retry</button></div>`,
		"/readd-out":                  `<div data-boot-root data-boot="loading" data-boot-budget-ms="1500" data-boot-draft-selector="textarea" data-boot-failed-title="Failed"><button data-boot-retry>Retry</button></div><textarea id="outside"></textarea>`,
		"/save-newroot":               `<div data-boot-root id="root" data-boot="loading" data-boot-budget-ms="800" data-boot-draft-selector="textarea" data-boot-draft-reset="v1" data-boot-failed-title="Failed"><textarea id="draft"></textarea><button data-boot-retry>Retry</button></div>`,
		"/save-sameroot":              `<div data-boot-root id="root" data-boot="loading" data-boot-budget-ms="800" data-boot-draft-selector="textarea" data-boot-draft-reset="v1" data-boot-failed-title="Failed"><textarea id="draft"></textarea><button data-boot-retry>Retry</button></div>`,
		"/reset-remove":               `<div data-boot-root data-boot="loading" data-boot-budget-ms="800" data-boot-draft-selector="textarea" data-boot-failed-title="Failed"><button data-boot-retry>Retry</button></div><form id="f"><textarea id="draft"></textarea></form>`,
		"/reset-stay":                 `<div data-boot-root data-boot="loading" data-boot-budget-ms="800" data-boot-draft-selector="textarea" data-boot-failed-title="Failed"><button data-boot-retry>Retry</button></div><form id="f"><textarea id="draft"></textarea></form>`,
		"/gap-typing":                 `<div data-boot-root id="root" data-boot="loading" data-boot-budget-ms="1500" data-boot-recovery="manual" data-boot-draft-selector="textarea" data-boot-manual-title="Manual" data-boot-failed-title="Failed"><button data-boot-retry>Retry</button></div><textarea id="outside">Hello</textarea>`,
		"/gap-lost":                   `<div data-boot-root id="root" data-boot="loading" data-boot-budget-ms="1500" data-boot-recovery="manual" data-boot-draft-selector="textarea" data-boot-manual-title="Manual" data-boot-failed-title="Failed"><button data-boot-retry>Retry</button></div><textarea id="outside"></textarea>`,
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		c := hits[r.URL.Path]
		if c == nil {
			c = &atomic.Int32{}
			hits[r.URL.Path] = c
		}
		mu.Unlock()
		c.Add(1)
		body, ok := pages[r.URL.Path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprintf(w, "<!doctype html><html><head><script>%s</script></head><body>%s</body></html>", script, body)
	}))
	defer server.Close()

	// Cap MutationObserver delivery so a self-triggering loop is recorded
	// instead of wedging the tab beyond recovery.
	initScript := `
window.__moCallbacks = 0;
const OrigMO = window.MutationObserver;
window.MutationObserver = class extends OrigMO {
  constructor(cb) { super((m, o) => { window.__moCallbacks++; if (window.__moCallbacks < 10000) cb(m, o); }); }
};`
	page := newBrowserPage(t, chrome, nil, 1280, 720, initScript, 60*time.Second)

	status := func(t *testing.T) string {
		t.Helper()
		var s string
		page.eval(t, `document.querySelector('[data-boot-root]')?.getAttribute('data-boot') ?? ''`, &s)
		return s
	}
	moCallbacks := func(t *testing.T) int {
		t.Helper()
		var n int
		page.eval(t, `window.__moCallbacks ?? -1`, &n)
		return n
	}
	waitStatus := func(t *testing.T, want string) {
		t.Helper()
		page.waitFor(t, fmt.Sprintf(`document.querySelector('[data-boot-root]')?.getAttribute('data-boot') === %q`, want), 8*time.Second, "status "+want)
	}
	waitHits := func(t *testing.T, path string, want int32) {
		t.Helper()
		deadline := time.Now().Add(8 * time.Second)
		for time.Now().Before(deadline) {
			if count(path) >= want {
				return
			}
			time.Sleep(50 * time.Millisecond)
		}
		t.Fatalf("%s: %d document hits, want at least %d", path, count(path), want)
	}

	// waitRecovery requires a way out once no draft exists: an automatic
	// reload (a new document hit) or, if already failed, an enabled retry
	// whose click reloads.
	// confirmRetry proves the typed-draft way out: failed state, retry
	// enabled, first click only confirms, second click reloads.
	confirmRetry := func(t *testing.T, path string, start int32) {
		t.Helper()
		waitStatus(t, "failed")
		var disabled bool
		page.eval(t, `document.querySelector('[data-boot-retry]')?.disabled ?? true`, &disabled)
		if disabled {
			t.Fatalf("%s: retry disabled in failed state, want enabled", path)
		}
		page.eval(t, `document.querySelector('[data-boot-retry]').click()`, nil)
		time.Sleep(350 * time.Millisecond)
		if got := count(path); got != start {
			t.Fatalf("%s: first click reloaded (hits %d, start %d), want confirm only", path, got, start)
		}
		var labelText string
		page.eval(t, `document.querySelector('[data-boot-retry]')?.textContent ?? ''`, &labelText)
		if !strings.Contains(labelText, "discards typed text") {
			t.Fatalf("%s: retry text after first click = %q, want a discard warning", path, labelText)
		}
		page.eval(t, `document.querySelector('[data-boot-retry]').click()`, nil)
		waitHits(t, path, start+1)
	}
	settle := func() { time.Sleep(350 * time.Millisecond) }

	t.Run("no observer loop for any guard", func(t *testing.T) {
		for _, path := range []string{"/loop-label", "/loop-error", "/loop-draft", "/loop-blocked"} {
			page.navigate(t, server.URL+path)
			if path == "/loop-draft" {
				page.eval(t, `(() => { const ta = document.querySelector('textarea'); ta.value = 'typed'; ta.dispatchEvent(new Event('input', { bubbles: true })); })()`, nil)
			}
			settle()
			if n := moCallbacks(t); n > 100 {
				t.Errorf("%s: %d MutationObserver callbacks (self-trigger loop)", path, n)
			}
			var alive int
			page.eval(t, `1 + 1`, &alive)
			if alive != 2 {
				t.Errorf("%s: page not responsive", path)
			}
		}
	})

	t.Run("typing in a guarded draft then expiry does not reload", func(t *testing.T) {
		page.navigate(t, server.URL+"/draft")
		page.eval(t, `(() => { const ta = document.querySelector('#draft'); ta.value = 'my draft'; ta.dispatchEvent(new Event('input', { bubbles: true })); })()`, nil)
		waitStatus(t, "failed")
		settle()
		if got := count("/draft"); got != 1 {
			t.Fatalf("document hits = %d, want 1 (no reload)", got)
		}
	})

	t.Run("draft field outside the root is guarded", func(t *testing.T) {
		page.navigate(t, server.URL+"/outside")
		page.eval(t, `(() => { const ta = document.querySelector('#outside'); ta.value = 'side draft'; ta.dispatchEvent(new Event('input', { bubbles: true })); })()`, nil)
		waitStatus(t, "failed")
		settle()
		if got := count("/outside"); got != 1 {
			t.Fatalf("document hits = %d, want 1 (no reload)", got)
		}
	})

	t.Run("replaced root and re-rendered field keep the draft", func(t *testing.T) {
		page.navigate(t, server.URL+"/replace-root")
		page.eval(t, `(() => {
			const ta = document.querySelector('#draft');
			ta.value = 'typed text'; ta.dispatchEvent(new Event('input', { bubbles: true }));
			const old = document.querySelector('[data-boot-root]');
			const fresh = document.createElement('div');
			for (const a of old.getAttributeNames()) fresh.setAttribute(a, old.getAttribute(a));
			fresh.innerHTML = '<textarea id="draft">typed text</textarea><button data-boot-retry>Retry</button>';
			old.replaceWith(fresh);
		})()`, nil)
		waitStatus(t, "failed")
		settle()
		if got := count("/replace-root"); got != 1 {
			t.Fatalf("replaced root: document hits = %d, want 1 (no reload)", got)
		}

		page.navigate(t, server.URL+"/replace-field")
		page.eval(t, `(() => {
			const ta = document.querySelector('#draft');
			ta.value = 'typed text'; ta.dispatchEvent(new Event('input', { bubbles: true }));
			const fresh = document.createElement('textarea');
			fresh.id = 'draft'; fresh.textContent = 'typed text';
			ta.replaceWith(fresh);
		})()`, nil)
		waitStatus(t, "failed")
		settle()
		if got := count("/replace-field"); got != 1 {
			t.Fatalf("re-rendered field: document hits = %d, want 1 (no reload)", got)
		}
	})

	t.Run("busy element outside the root never disables retry", func(t *testing.T) {
		page.navigate(t, server.URL+"/busy")
		waitStatus(t, "failed")
		var disabled bool
		page.eval(t, `document.querySelector('[data-boot-retry]').disabled`, &disabled)
		if disabled {
			t.Fatal("retry must never be disabled, even while busy")
		}
		page.eval(t, `document.querySelector('#rec').setAttribute('aria-busy', 'false')`, nil)
		page.waitFor(t, `document.querySelector('[data-boot-retry]').disabled === false`, 5*time.Second, "retry re-enabled")
		page.eval(t, `document.querySelector('[data-boot-retry]').click()`, nil)
		waitHits(t, "/busy", 2)
	})

	t.Run("ready selector after failed resets the status", func(t *testing.T) {
		page.navigate(t, server.URL+"/ready-after")
		waitStatus(t, "manual")
		page.eval(t, `(() => { const m = document.createElement('main'); m.id = 'app'; document.querySelector('[data-boot-root]').appendChild(m); })()`, nil)
		page.waitFor(t, `document.querySelector('[data-boot-root]')?.getAttribute('data-boot') === 'ready'`, 5*time.Second, "ready status")
		if got := status(t); got != "ready" {
			t.Fatalf("status = %q, want ready", got)
		}
	})

	t.Run("replaced root without retry control keeps the draft", func(t *testing.T) {
		page.navigate(t, server.URL+"/replace-root-no-retry")
		page.eval(t, `(() => {
			const ta = document.querySelector('#draft');
			ta.value = 'typed text'; ta.dispatchEvent(new Event('input', { bubbles: true }));
			const old = document.querySelector('[data-boot-root]');
			const fresh = document.createElement('div');
			for (const a of old.getAttributeNames()) fresh.setAttribute(a, old.getAttribute(a));
			fresh.innerHTML = '<textarea id="draft">typed text</textarea>';
			old.replaceWith(fresh);
		})()`, nil)
		waitStatus(t, "failed")
		settle()
		if got := count("/replace-root-no-retry"); got != 1 {
			t.Fatalf("replaced root without retry: document hits = %d, want 1 (no reload)", got)
		}
		var v string
		page.eval(t, `document.querySelector('#draft')?.value ?? ''`, &v)
		if v != "typed text" {
			t.Fatalf("draft value = %q, want typed text", v)
		}

		page.navigate(t, server.URL+"/replace-field-no-retry")
		page.eval(t, `(() => {
			const ta = document.querySelector('#draft');
			ta.value = 'typed text'; ta.dispatchEvent(new Event('input', { bubbles: true }));
			const fresh = document.createElement('textarea');
			fresh.id = 'draft'; fresh.textContent = 'typed text';
			ta.replaceWith(fresh);
		})()`, nil)
		waitStatus(t, "failed")
		settle()
		if got := count("/replace-field-no-retry"); got != 1 {
			t.Fatalf("re-rendered field without retry: document hits = %d, want 1 (no reload)", got)
		}
	})

	t.Run("ready selector appended to body after manual becomes ready", func(t *testing.T) {
		page.navigate(t, server.URL+"/ready-outside-manual")
		waitStatus(t, "manual")
		page.eval(t, `(() => { const m = document.createElement('main'); m.id = 'app'; document.body.appendChild(m); })()`, nil)
		page.waitFor(t, `document.querySelector('[data-boot-root]')?.getAttribute('data-boot') === 'ready'`, 5*time.Second, "ready status")
	})

	t.Run("ready selector appended to body after failed becomes ready", func(t *testing.T) {
		page.navigate(t, server.URL+"/ready-outside-failed")
		waitStatus(t, "failed")
		page.eval(t, `(() => { const m = document.createElement('main'); m.id = 'app'; document.body.appendChild(m); })()`, nil)
		page.waitFor(t, `document.querySelector('[data-boot-root]')?.getAttribute('data-boot') === 'ready'`, 5*time.Second, "ready status")
	})

	t.Run("typing then clearing the field keeps the flag and offers a confirm retry", func(t *testing.T) {
		page.navigate(t, server.URL+"/draft-clear")
		start := count("/draft-clear")
		page.eval(t, `(() => { const ta = document.querySelector('#draft'); ta.value = 'x'; ta.dispatchEvent(new Event('input', { bubbles: true })); ta.value = ''; ta.dispatchEvent(new Event('input', { bubbles: true })); })()`, nil)
		confirmRetry(t, "/draft-clear", start)
	})

	t.Run("contenteditable added after attach and pasted into once does not reload", func(t *testing.T) {
		page.navigate(t, server.URL+"/editable-late")
		page.eval(t, `(() => { const ed = document.createElement('div'); ed.setAttribute('contenteditable', ''); ed.id = 'ed'; document.body.appendChild(ed); })()`, nil)
		page.eval(t, `(() => { const ed = document.querySelector('#ed'); ed.dispatchEvent(new InputEvent('beforeinput', { bubbles: true })); ed.textContent = 'pasted paragraph'; ed.dispatchEvent(new InputEvent('input', { bubbles: true })); })()`, nil)
		waitStatus(t, "failed")
		settle()
		if got := count("/editable-late"); got != 1 {
			t.Fatalf("document hits = %d, want 1 (no reload)", got)
		}
	})

	t.Run("served contenteditable with a no-change input sets the flag", func(t *testing.T) {
		page.navigate(t, server.URL+"/editable-served")
		start := count("/editable-served")
		page.eval(t, `(() => { const ed = document.createElement('div'); ed.setAttribute('contenteditable', ''); ed.id = 'ed'; ed.textContent = 'Hello'; document.body.appendChild(ed); })()`, nil)
		page.eval(t, `(() => { const ed = document.querySelector('#ed'); ed.focus(); ed.dispatchEvent(new Event('input', { bubbles: true })); })()`, nil)
		confirmRetry(t, "/editable-served", start)
	})

	t.Run("served contenteditable edited back to served text by execCommand keeps the flag", func(t *testing.T) {
		page.navigate(t, server.URL+"/editable-served")
		start := count("/editable-served")
		page.eval(t, `(() => { const ed = document.createElement('div'); ed.setAttribute('contenteditable', ''); ed.id = 'ed'; ed.textContent = 'Hello'; document.body.appendChild(ed); })()`, nil)
		var afterInsert string
		page.eval(t, `(() => {
			const ed = document.querySelector('#ed');
			ed.focus();
			const sel = getSelection(); const range = document.createRange();
			range.selectNodeContents(ed); range.collapse(false);
			sel.removeAllRanges(); sel.addRange(range);
			document.execCommand('insertText', false, 'Z');
			return ed.textContent;
		})()`, &afterInsert)
		if afterInsert != "HelloZ" {
			t.Fatalf("after execCommand insert: text = %q, want HelloZ", afterInsert)
		}
		var afterDelete string
		page.eval(t, `(() => {
			const ed = document.querySelector('#ed');
			const sel = getSelection(); const range = document.createRange();
			range.setStart(ed.firstChild, 5); range.setEnd(ed.firstChild, 6);
			sel.removeAllRanges(); sel.addRange(range);
			document.execCommand('delete', false);
			return ed.textContent;
		})()`, &afterDelete)
		if afterDelete != "Hello" {
			t.Fatalf("after execCommand delete: text = %q, want Hello", afterDelete)
		}
		confirmRetry(t, "/editable-served", start)
	})

	t.Run("field node moved into a replacement root keeps the flag once cleared", func(t *testing.T) {
		page.navigate(t, server.URL+"/draft-moved-replace-root")
		start := count("/draft-moved-replace-root")
		page.eval(t, `(() => { const ta = document.querySelector('#draft'); ta.value = 'x'; ta.dispatchEvent(new Event('input', { bubbles: true })); })()`, nil)
		page.eval(t, `(() => {
			const old = document.querySelector('[data-boot-root]');
			const fresh = document.createElement('div');
			for (const a of old.getAttributeNames()) fresh.setAttribute(a, old.getAttribute(a));
			fresh.appendChild(document.querySelector('#draft'));
			const btn = document.createElement('button');
			btn.setAttribute('data-boot-retry', '');
			btn.textContent = 'Retry';
			fresh.appendChild(btn);
			old.replaceWith(fresh);
		})()`, nil)
		page.eval(t, `(() => { const ta = document.querySelector('#draft'); ta.value = ''; ta.dispatchEvent(new Event('input', { bubbles: true })); })()`, nil)
		confirmRetry(t, "/draft-moved-replace-root", start)
	})

	t.Run("draft outside a replaced root keeps the flag once cleared", func(t *testing.T) {
		page.navigate(t, server.URL+"/draft-outside-replace-root")
		start := count("/draft-outside-replace-root")
		page.eval(t, `(() => { const ta = document.querySelector('#outside'); ta.value = 'x'; ta.dispatchEvent(new Event('input', { bubbles: true })); })()`, nil)
		page.eval(t, `(() => {
			const old = document.querySelector('[data-boot-root]');
			const fresh = document.createElement('div');
			for (const a of old.getAttributeNames()) fresh.setAttribute(a, old.getAttribute(a));
			fresh.innerHTML = '<button data-boot-retry>Retry</button>';
			old.replaceWith(fresh);
		})()`, nil)
		page.eval(t, `(() => { const ta = document.querySelector('#outside'); ta.value = ''; ta.dispatchEvent(new Event('input', { bubbles: true })); })()`, nil)
		confirmRetry(t, "/draft-outside-replace-root", start)
	})

	t.Run("default page reloads once then fails", func(t *testing.T) {
		page.navigate(t, server.URL+"/default")
		waitHits(t, "/default", 2)
		waitStatus(t, "failed")
		settle()
		if got := count("/default"); got != 2 {
			t.Fatalf("document hits = %d, want 2 (one automatic reload)", got)
		}
	})

	t.Run("dirty field removed and re-added then cleared offers a confirm retry", func(t *testing.T) {
		for _, tc := range []struct{ path, sel, spot string }{
			{"/readd", "#draft", "root"},
			{"/readd-out", "#outside", "body"},
		} {
			page.navigate(t, server.URL+tc.path)
			start := count(tc.path)
			page.eval(t, fmt.Sprintf(`(() => { const ta = document.querySelector(%q); ta.value = 'x'; ta.dispatchEvent(new Event('input', { bubbles: true })); window.__saved = ta; ta.remove(); })()`, tc.sel), nil)
			time.Sleep(80 * time.Millisecond)
			page.eval(t, fmt.Sprintf(`(() => { const ta = window.__saved; document.querySelector(%q).appendChild(ta); ta.value = ''; ta.dispatchEvent(new Event('input', { bubbles: true })); })()`, map[string]string{"root": "[data-boot-root]", "body": "body"}[tc.spot]), nil)
			confirmRetry(t, tc.path, start)
		}
	})

	t.Run("save signalled by a replacement root token allows automatic reload", func(t *testing.T) {
		page.navigate(t, server.URL+"/save-newroot")
		start := count("/save-newroot")
		page.eval(t, `(() => {
			const ta = document.querySelector('#draft'); ta.value = 'x'; ta.dispatchEvent(new Event('input', { bubbles: true }));
			const old = document.querySelector('[data-boot-root]');
			const fresh = document.createElement('div');
			for (const a of old.getAttributeNames()) fresh.setAttribute(a, old.getAttribute(a));
			fresh.setAttribute('data-boot-draft-reset', 'v2');
			fresh.setAttribute('data-boot', 'loading');
			fresh.innerHTML = '<textarea id="draft"></textarea><button data-boot-retry>Retry</button>';
			old.replaceWith(fresh);
		})()`, nil)
		waitHits(t, "/save-newroot", start+1)
	})

	t.Run("save signalled by a same-root token change allows automatic reload", func(t *testing.T) {
		page.navigate(t, server.URL+"/save-sameroot")
		start := count("/save-sameroot")
		page.eval(t, `(() => { const ta = document.querySelector('#draft'); ta.value = 'x'; ta.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('[data-boot-root]').setAttribute('data-boot-draft-reset', 'v2'); })()`, nil)
		waitHits(t, "/save-sameroot", start+1)
	})

	t.Run("form reset without an event then form removed offers a confirm retry", func(t *testing.T) {
		page.navigate(t, server.URL+"/reset-remove")
		start := count("/reset-remove")
		page.eval(t, `(() => { const ta = document.querySelector('#draft'); ta.value = 'x'; ta.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#f').reset(); document.querySelector('#f').remove(); })()`, nil)
		confirmRetry(t, "/reset-remove", start)
	})

	t.Run("form reset without an event offers a confirm retry", func(t *testing.T) {
		page.navigate(t, server.URL+"/reset-stay")
		start := count("/reset-stay")
		page.eval(t, `(() => { const ta = document.querySelector('#draft'); ta.value = 'x'; ta.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#f').reset(); })()`, nil)
		confirmRetry(t, "/reset-stay", start)
	})

	t.Run("served editor appended, focused and execCommand-edited in one task offers a confirm retry", func(t *testing.T) {
		page.navigate(t, server.URL+"/editable-served")
		start := count("/editable-served")
		var after string
		page.eval(t, `(() => {
			const ed = document.createElement('div'); ed.setAttribute('contenteditable', ''); ed.id = 'ed'; ed.textContent = 'Hello'; document.body.appendChild(ed);
			ed.focus();
			const sel = getSelection(); const range = document.createRange();
			range.selectNodeContents(ed); range.collapse(false);
			sel.removeAllRanges(); sel.addRange(range);
			document.execCommand('insertText', false, 'Z');
			const r2 = document.createRange(); r2.setStart(ed.firstChild, 5); r2.setEnd(ed.firstChild, 6);
			sel.removeAllRanges(); sel.addRange(r2);
			document.execCommand('delete', false);
			return ed.textContent;
		})()`, &after)
		if after != "Hello" {
			t.Fatalf("r5 editor text = %q, want Hello", after)
		}
		confirmRetry(t, "/editable-served", start)
	})

	t.Run("served editor appended with a no-change input in one task offers a confirm retry", func(t *testing.T) {
		page.navigate(t, server.URL+"/editable-served")
		start := count("/editable-served")
		page.eval(t, `(() => { const ed = document.createElement('div'); ed.setAttribute('contenteditable', ''); ed.id = 'ed'; ed.textContent = 'Hello'; document.body.appendChild(ed); ed.dispatchEvent(new Event('input', { bubbles: true })); })()`, nil)
		confirmRetry(t, "/editable-served", start)
	})

	t.Run("contenteditable attribute set after attach with an execCommand round trip offers a confirm retry", func(t *testing.T) {
		page.navigate(t, server.URL+"/editable-served")
		start := count("/editable-served")
		var after string
		page.eval(t, `(() => {
			const ed = document.createElement('div'); ed.id = 'ed'; ed.textContent = 'Hello'; document.body.appendChild(ed);
			ed.setAttribute('contenteditable', '');
			ed.focus();
			const sel = getSelection(); const range = document.createRange();
			range.selectNodeContents(ed); range.collapse(false);
			sel.removeAllRanges(); sel.addRange(range);
			document.execCommand('insertText', false, 'Z');
			return ed.textContent;
		})()`, &after)
		if after != "HelloZ" {
			t.Fatalf("ce-attr-late editor text = %q, want HelloZ", after)
		}
		confirmRetry(t, "/editable-served", start)
	})

	t.Run("typing during a root gap offers a confirm retry on the new root", func(t *testing.T) {
		page.navigate(t, server.URL+"/gap-typing")
		start := count("/gap-typing")
		waitStatus(t, "manual")
		page.eval(t, `(() => {
			const old = document.querySelector('[data-boot-root]');
			const attrs = old.getAttributeNames().map((a) => [a, old.getAttribute(a)]);
			old.remove();
			const ta = document.querySelector('#outside'); ta.value = 'Hello world'; ta.dispatchEvent(new Event('input', { bubbles: true }));
			const fresh = document.createElement('div');
			for (const [a, v] of attrs) fresh.setAttribute(a, v);
			fresh.setAttribute('data-boot', 'loading');
			fresh.innerHTML = '<button data-boot-retry>Retry</button>';
			document.body.appendChild(fresh);
		})()`, nil)
		var v string
		page.eval(t, `document.querySelector('#outside')?.value ?? ''`, &v)
		if v != "Hello world" {
			t.Fatalf("gap editor value = %q, want Hello world", v)
		}
		confirmRetry(t, "/gap-typing", start)
	})

	t.Run("typing then replacing a field during a root gap offers a confirm retry", func(t *testing.T) {
		page.navigate(t, server.URL+"/gap-lost")
		start := count("/gap-lost")
		waitStatus(t, "manual")
		page.eval(t, `(() => {
			const old = document.querySelector('[data-boot-root]');
			const attrs = old.getAttributeNames().map((a) => [a, old.getAttribute(a)]);
			old.remove();
			const ta = document.querySelector('#outside'); ta.value = 'x'; ta.dispatchEvent(new Event('input', { bubbles: true }));
			const freshField = document.createElement('textarea'); freshField.id = 'outside'; freshField.value = 'x';
			ta.replaceWith(freshField);
			const fresh = document.createElement('div');
			for (const [a, v] of attrs) fresh.setAttribute(a, v);
			fresh.setAttribute('data-boot', 'loading');
			fresh.innerHTML = '<button data-boot-retry>Retry</button>';
			document.body.appendChild(fresh);
		})()`, nil)
		confirmRetry(t, "/gap-lost", start)
	})
}
