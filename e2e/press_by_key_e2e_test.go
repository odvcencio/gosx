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

// A press on a control of a panel that the page rewrites while the pointer is
// down acts once, on the control of the same name: client/browser/press. The
// page program is e2e/testdata/pressbrowser. Run it on a real browser, for
// example:
//
//	GOSX_E2E_CHROME=$HOME/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome local-heavy go test -tags e2e -timeout 20m -run TestPressByKey ./e2e/

const pressPage = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0} #panel{position:absolute;left:20px;top:20px}
button{width:160px;height:100px;touch-action:none;font-size:24px;margin-right:10px}
</style></head><body><div id="panel"></div><script>
window.pressActs=[]; window.rewrites=0;
const markup='<button data-control="snap">Snap</button><button data-control="kick">Kick</button>';
const panel=document.getElementById('panel');
panel.innerHTML=markup;
let timer=setInterval(()=>{panel.innerHTML=markup;window.rewrites++;},100);
window.stopRewriting=()=>clearInterval(timer);
</script>
<script src="/wasm_exec.js"></script><script>
const go=new Go();WebAssembly.instantiateStreaming(fetch('/main.wasm'),go.importObject).then(r=>go.run(r.instance)).catch(e=>{window.wasmError=String(e)});</script>
</body></html>`

type pressAct struct {
	Key      string
	Replaced bool
	Element  string // data-control of the connected element Press.Element returned
}

func startPressServer(t *testing.T) string {
	t.Helper()
	root := e2eRepoRoot(t)
	wasm := filepath.Join(t.TempDir(), "main.wasm")
	cmd := exec.Command("go", "build", "-o", wasm, "./e2e/testdata/pressbrowser")
	cmd.Dir = root
	cmd.Env = append(os.Environ(), "GOOS=js", "GOARCH=wasm", "GOWORK=off")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build pressbrowser: %v\n%s", err, out)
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
		fmt.Fprint(w, pressPage)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	if e2eWindowsRelay() {
		return e2eExposeToWindows(t, srv.URL)
	}
	return srv.URL
}

func pressTab(t *testing.T, touch bool) *browserPage {
	t.Helper()
	url := startPressServer(t)
	p := newBrowserPage(t, e2eChromePath(t), nil, 800, 600, "", 3*time.Minute)
	if touch {
		p.run(t, emulation.SetTouchEmulationEnabled(true).WithMaxTouchPoints(5))
	}
	p.navigate(t, url)
	p.waitFor(t, `window.pressReady === true || window.wasmError !== undefined`, 60*time.Second, "press page program start")
	var failed string
	p.eval(t, `window.wasmError || ''`, &failed)
	if failed != "" {
		t.Fatalf("wasm: %s\n%s", failed, p.Console())
	}
	return p
}

func (p *browserPage) pressActs(t *testing.T) []pressAct {
	t.Helper()
	time.Sleep(300 * time.Millisecond)
	var acts []pressAct
	p.eval(t, `window.pressActs`, &acts)
	return acts
}

// Snap is the first button (x 20..180), Kick the second (x 190..350).
func mouseDown(x, y float64) *input.DispatchMouseEventParams {
	return input.DispatchMouseEvent(input.MousePressed, x, y).WithButton(input.Left).WithClickCount(1)
}
func mouseUp(x, y float64) *input.DispatchMouseEventParams {
	return input.DispatchMouseEvent(input.MouseReleased, x, y).WithButton(input.Left).WithClickCount(1)
}

func TestPressByKeyActsAcrossRewrite(t *testing.T) {
	p := pressTab(t, false)
	p.run(t, input.DispatchMouseEvent(input.MouseMoved, 100, 70), mouseDown(100, 70))
	time.Sleep(450 * time.Millisecond) // several rewrites while down
	p.run(t, mouseUp(100, 70))
	acts := p.pressActs(t)
	if len(acts) != 1 || acts[0].Key != "data-control=snap" || !acts[0].Replaced || acts[0].Element != "snap" {
		t.Fatalf("want one action on snap by the release, on a connected element, got %+v", acts)
	}
}

func TestPressByKeyActsOnceWithoutRewrite(t *testing.T) {
	p := pressTab(t, false)
	p.eval(t, `(window.stopRewriting(), true)`, new(bool))
	p.run(t, input.DispatchMouseEvent(input.MouseMoved, 100, 70), mouseDown(100, 70))
	time.Sleep(200 * time.Millisecond)
	p.run(t, mouseUp(100, 70))
	acts := p.pressActs(t)
	if len(acts) != 1 || acts[0].Key != "data-control=snap" || acts[0].Replaced || acts[0].Element != "snap" {
		t.Fatalf("want one action on snap by the click, on a connected element, got %+v", acts)
	}
}

func TestPressByKeyReleaseElsewhereDoesNothing(t *testing.T) {
	p := pressTab(t, false)
	p.run(t, input.DispatchMouseEvent(input.MouseMoved, 100, 70), mouseDown(100, 70))
	time.Sleep(450 * time.Millisecond)
	p.run(t, input.DispatchMouseEvent(input.MouseMoved, 600, 500), mouseUp(600, 500))
	if acts := p.pressActs(t); len(acts) != 0 {
		t.Fatalf("a release away from the control acted: %+v", acts)
	}
}

func TestPressByKeyTwoTouchesAcrossRewrite(t *testing.T) {
	p := pressTab(t, true)
	p.run(t, input.DispatchTouchEvent(input.TouchStart, []*input.TouchPoint{
		{X: 100, Y: 70, ID: 1, Force: 1}, {X: 270, Y: 70, ID: 2, Force: 1},
	}))
	time.Sleep(450 * time.Millisecond)
	p.run(t, input.DispatchTouchEvent(input.TouchEnd, nil))
	acts := p.pressActs(t)
	got := map[string]int{}
	for _, a := range acts {
		got[a.Key]++
	}
	if len(acts) != 2 || got["data-control=snap"] != 1 || got["data-control=kick"] != 1 {
		t.Fatalf("want one action each on snap and kick, got %+v", acts)
	}
}
