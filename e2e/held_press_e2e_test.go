//go:build e2e

package e2e

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/cdproto/input"
)

// A button held on a page that writes new markup into its panel while the
// finger is down: the hold goes on at the new button of the same name, and the
// action reads one press and one release, a second apart. The page program is
// e2e/testdata/holdbrowser (built for js/wasm here); the page rewrites the
// panel every 100 ms with a timer. Pointer input is a real mouse press from the
// browser's input layer; touch is real touch input on a touch-emulating tab.
// Run it on a real browser, for example:
//
//	/home/draco/work/.runtime/tools/gpu/gpu-chrome.sh run -- go test -tags e2e -timeout 20m -run TestHeldPress ./e2e/

const holdPage = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0} #panel{position:absolute;left:20px;top:20px}
button{width:200px;height:120px;touch-action:none;font-size:24px}
</style></head><body><div id="panel"></div><script>
window.holdEvents=[]; window.rewrites=0;
const markup='<button data-gosx-hold="throw">Throw</button>';
const panel=document.getElementById('panel');
panel.innerHTML=markup;
let timer=setInterval(()=>{panel.innerHTML=markup;window.rewrites++;},100);
window.stopRewriting=(emptyIt)=>{clearInterval(timer);if(emptyIt)panel.innerHTML='';};
</script>
<script src="/wasm_exec.js"></script><script>
const go=new Go();WebAssembly.instantiateStreaming(fetch('/main.wasm'),go.importObject).then(r=>go.run(r.instance)).catch(e=>{window.wasmError=String(e)});</script>
</body></html>`

type holdEvent struct {
	Kind     string
	At       float64
	HeldMS   int64
	Canceled bool
}

func startHoldServer(t *testing.T) string {
	t.Helper()
	root := e2eRepoRoot(t)
	dir := t.TempDir()
	wasm := filepath.Join(dir, "main.wasm")
	cmd := exec.Command("go", "build", "-o", wasm, "./e2e/testdata/holdbrowser")
	cmd.Dir = root
	cmd.Env = append(os.Environ(), "GOOS=js", "GOARCH=wasm", "GOWORK=off")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build holdbrowser: %v\n%s", err, out)
	}
	out, err := exec.Command("go", "env", "GOROOT").Output()
	if err != nil {
		t.Fatal(err)
	}
	wasmExec := ""
	for _, rel := range []string{"lib/wasm/wasm_exec.js", "misc/wasm/wasm_exec.js"} {
		if p := filepath.Join(strings.TrimSpace(string(out)), rel); fileExists(p) {
			wasmExec = p
			break
		}
	}
	if wasmExec == "" {
		t.Fatal("wasm_exec.js not found")
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/main.wasm", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/wasm")
		http.ServeFile(w, r, wasm)
	})
	mux.HandleFunc("/wasm_exec.js", func(w http.ResponseWriter, r *http.Request) { http.ServeFile(w, r, wasmExec) })
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprint(w, holdPage)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	url := srv.URL
	if e2eWindowsRelay() {
		url = e2eExposeToWindows(t, srv.URL)
	}
	return url
}

func fileExists(p string) bool { _, err := os.Stat(p); return err == nil }

func holdTab(t *testing.T, url string, touch bool) *browserPage {
	t.Helper()
	p := newBrowserPage(t, e2eChromePath(t), nil, 800, 600, "", 3*time.Minute)
	if touch {
		p.run(t, emulation.SetTouchEmulationEnabled(true).WithMaxTouchPoints(5))
	}
	p.navigate(t, url)
	p.waitFor(t, `window.holdReady === true || window.wasmError !== undefined`, 60*time.Second, "hold page program start")
	var failed string
	p.eval(t, `window.wasmError || ''`, &failed)
	if failed != "" {
		t.Fatalf("wasm: %s\n%s", failed, p.Console())
	}
	return p
}

func (p *browserPage) holdEvents(t *testing.T) []holdEvent {
	t.Helper()
	var ev []holdEvent
	p.eval(t, `window.holdEvents`, &ev)
	return ev
}

func checkOneHold(t *testing.T, p *browserPage, wantMS int64) {
	t.Helper()
	var rewrites int
	p.eval(t, `window.rewrites`, &rewrites)
	ev := p.holdEvents(t)
	if len(ev) != 2 || ev[0].Kind != "press" || ev[1].Kind != "release" || ev[1].Canceled {
		t.Fatalf("want one press then one release (not cancelled), got %+v (the page rewrote its panel %d times)", ev, rewrites)
	}
	if rewrites < 8 {
		t.Fatalf("the page rewrote its panel only %d times during the hold", rewrites)
	}
	if got := ev[1].At - ev[0].At; got < float64(wantMS)-60 || got > float64(wantMS)+300 {
		t.Fatalf("press to release took %.0f ms, want about %d", got, wantMS)
	}
	if ev[1].HeldMS < wantMS-60 || ev[1].HeldMS > wantMS+300 {
		t.Fatalf("the release reports %d ms held, want about %d", ev[1].HeldMS, wantMS)
	}
	t.Logf("one press and one release, %.0f ms apart, held %d ms, %d rewrites", ev[1].At-ev[0].At, ev[1].HeldMS, rewrites)
}

func TestHeldPressSurvivesRewriteWithPointer(t *testing.T) {
	url := startHoldServer(t)
	p := holdTab(t, url, false)
	p.run(t,
		input.DispatchMouseEvent(input.MouseMoved, 100, 80),
		input.DispatchMouseEvent(input.MousePressed, 100, 80).WithButton(input.Left).WithClickCount(1),
	)
	time.Sleep(time.Second)
	p.run(t, input.DispatchMouseEvent(input.MouseReleased, 100, 80).WithButton(input.Left).WithClickCount(1))
	time.Sleep(300 * time.Millisecond)
	checkOneHold(t, p, 1000)
}

func TestHeldPressSurvivesRewriteWithTouch(t *testing.T) {
	url := startHoldServer(t)
	p := holdTab(t, url, true)
	p.run(t, input.DispatchTouchEvent(input.TouchStart, []*input.TouchPoint{{X: 100, Y: 80, ID: 1, Force: 1}}))
	time.Sleep(time.Second)
	p.run(t, input.DispatchTouchEvent(input.TouchEnd, nil))
	time.Sleep(300 * time.Millisecond)
	checkOneHold(t, p, 1000)
}

// The control goes for good while the finger is down: one cancel, and no
// release as if the player had let go.
func TestHeldPressIsCancelledWhenTheControlGoes(t *testing.T) {
	url := startHoldServer(t)
	p := holdTab(t, url, true)
	p.run(t, input.DispatchTouchEvent(input.TouchStart, []*input.TouchPoint{{X: 100, Y: 80, ID: 1, Force: 1}}))
	time.Sleep(400 * time.Millisecond)
	var stopped bool
	p.eval(t, `(window.stopRewriting(true), true)`, &stopped)
	time.Sleep(500 * time.Millisecond)
	p.run(t, input.DispatchTouchEvent(input.TouchEnd, nil))
	time.Sleep(200 * time.Millisecond)
	ev := p.holdEvents(t)
	if len(ev) != 2 || ev[0].Kind != "press" || ev[1].Kind != "release" || !ev[1].Canceled {
		t.Fatalf("want one press then one cancelled release, got %+v", ev)
	}
}

