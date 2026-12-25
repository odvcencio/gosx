//go:build e2e

package e2e

import (
	"crypto/sha256"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/chromedp/cdproto/input"
	"m31labs.dev/gosx"
	"m31labs.dev/gosx/island"
	"m31labs.dev/gosx/island/program"
	"m31labs.dev/gosx/runtimetest"
	"m31labs.dev/gosx/server"
)

// The example shows 20 by 5 rectangles of 44 by 32, 60 and 50 apart, with the
// center of the board in the middle of the canvas.
const boardGap = "#0f1720"

var boardPalette = []string{"#ff8866", "#88ddff", "#ffd866", "#a0ff88", "#ff88dd"}

func boardColor(row, col int) string { return boardPalette[(row+col)%len(boardPalette)] }

// boardView is the size of the canvas in CSS pixels and where the board stands in it: a
// drag moves it and the wheel scales it.
type boardView struct{ width, height, panX, panY, zoom float64 }

// rect returns the middle of a rectangle in canvas pixels.
func (v boardView) rect(row, col int) (x, y float64) {
	return v.point(float64(col-10)*60+22, float64(row-2)*50+16)
}

func (v boardView) point(worldX, worldY float64) (x, y float64) {
	return (worldX-v.panX)*v.zoom + v.width/2, v.height/2 - (worldY-v.panY)*v.zoom
}

// canvasBoardPage returns the page that examples/canvasboard serves, with the client
// runtime added to it. The board has no manifest entry of its own, so an island next to
// it brings the runtime, and the page asks for the engines feature by name.
func canvasBoardPage(t *testing.T, root string, runtime []byte) string {
	t.Helper()
	binary := filepath.Join(t.TempDir(), "canvasboard")
	build := exec.Command("go", "build", "-o", binary, "./examples/canvasboard")
	build.Dir = root
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build the example: %v\n%s", err, out)
	}
	port := freeE2EPort(t)
	logs := &logBuffer{}
	example := exec.Command(binary)
	example.Env = append(os.Environ(), "PORT="+strconv.Itoa(port))
	example.Stdout, example.Stderr = logs, logs
	example.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := example.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = example.Process.Kill()
		_ = example.Wait()
	}()
	url := fmt.Sprintf("http://127.0.0.1:%d", port)
	if err := waitForHealthy(url+"/readyz", 30*time.Second); err != nil {
		t.Fatalf("%v\n%s", err, logs)
	}
	resp, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	page, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}

	renderer := island.NewRenderer("canvas-board")
	renderer.SetRuntime("/gosx/runtime.wasm", fmt.Sprintf("%x", sha256.Sum256(runtime)), int64(len(runtime)))
	renderer.SetProgramAsset("Counter", "/counter.json", "json", "")
	counter := gosx.RenderHTML(renderer.RenderIslandFromProgram(program.CounterProgram(), nil))
	if err := renderer.RequireFeature("engines"); err != nil {
		t.Fatal(err)
	}
	body, tail, ok := strings.Cut(string(page), "</body>")
	if !ok {
		t.Fatalf("the example's page has no body:\n%s", page)
	}
	return body + counter + gosx.RenderHTML(renderer.PageHead()) + "</body>" + tail
}

func openCanvasBoard(t *testing.T) *browserPage {
	t.Helper()
	root := e2eRepoRoot(t)
	wasm := filepath.Join(t.TempDir(), "runtime.wasm")
	build := exec.Command("go", "build", "-o", wasm, "./client/wasm")
	build.Dir = root
	build.Env = append(os.Environ(), "GOOS=js", "GOARCH=wasm", "GOWORK=off")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build the runtime: %v\n%s", err, out)
	}
	runtime, err := os.ReadFile(wasm)
	if err != nil {
		t.Fatal(err)
	}
	page := canvasBoardPage(t, root, runtime)
	goroot, err := exec.Command("go", "env", "GOROOT").Output()
	if err != nil {
		t.Fatal(err)
	}
	counter, err := program.EncodeJSON(program.CounterProgram())
	if err != nil {
		t.Fatal(err)
	}
	app := server.New()
	app.SetRuntimeRoot(runtimetest.Root(t))
	scripts := app.Build()
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = io.WriteString(w, page)
		case "/counter.json":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(counter)
		case "/gosx/runtime.wasm":
			w.Header().Set("Content-Type", "application/wasm")
			_, _ = w.Write(runtime)
		case "/gosx/wasm_exec.js":
			http.ServeFile(w, r, filepath.Join(strings.TrimSpace(string(goroot)), "lib", "wasm", "wasm_exec.js"))
		default:
			scripts.ServeHTTP(w, r)
		}
	}))
	t.Cleanup(host.Close)
	url := host.URL
	if e2eWindowsRelay() {
		url = e2eExposeToWindows(t, url)
	}
	p := newBrowserPage(t, e2eChromePath(t), map[string]any{"force-device-scale-factor": "1"}, 1400, 1100, "", 2*time.Minute)
	p.navigate(t, url)
	p.waitFor(t, `document.querySelector('#board[data-gosx-surface-id]') !== null`, 60*time.Second, "the board to start")
	return p
}

// boardAt reads the color of one canvas pixel.
func (p *browserPage) boardAt(t *testing.T, x, y float64) string {
	t.Helper()
	var color string
	p.eval(t, fmt.Sprintf(`(() => {
		const board = document.querySelector('#board'), scale = devicePixelRatio;
		const pixel = board.getContext('2d').getImageData(Math.round(%g * scale), Math.round(%g * scale), 1, 1).data;
		return '#' + Array.from(pixel.slice(0, 3), v => v.toString(16).padStart(2, '0')).join('');
	})()`, x, y), &color)
	return color
}

// waitForBoard waits until the canvas shows want at a point.
func (p *browserPage) waitForBoard(t *testing.T, x, y float64, want, what string) {
	t.Helper()
	got := ""
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if got = p.boardAt(t, x, y); got == want {
			return
		}
	}
	t.Fatalf("%s: the board shows %s at (%.0f, %.0f), want %s\n%s", what, got, x, y, want, p.Console())
}

// boardClick clicks a point of the canvas with the mouse and returns the picked node.
func (p *browserPage) boardClick(t *testing.T, x, y float64) string {
	t.Helper()
	const revision = `String(window.__gosx_get_shared_signal('$surface.event.revision'))`
	var before string
	p.eval(t, revision, &before)
	left, top, _ := p.boardCorner(t)
	p.run(t, mouseDown(left+x, top+y), mouseUp(left+x, top+y))
	p.waitFor(t, fmt.Sprintf(`%s !== %q`, revision, before), 10*time.Second, "the click to reach the board")
	var picked string
	p.eval(t, `JSON.parse(window.__gosx_get_shared_signal('$surface.event.selectedID'))`, &picked)
	return picked
}

// boardCorner returns where the canvas starts in the page, inside its border, and the
// view before anyone touches the board.
func (p *browserPage) boardCorner(t *testing.T) (left, top float64, view boardView) {
	t.Helper()
	var box []float64
	p.eval(t, `(board => {
		const r = board.getBoundingClientRect();
		return [r.left + board.clientLeft, r.top + board.clientTop, board.clientWidth, board.clientHeight];
	})(document.querySelector('#board'))`, &box)
	return box[0], box[1], boardView{width: box[2], height: box[3], zoom: 1}
}

// checkBoard compares the middle of rectangles all over the board, the gaps beside them
// and a click with the view that the board should have.
func (p *browserPage) checkBoard(t *testing.T, view boardView, what string) {
	t.Helper()
	for _, cell := range [][2]int{{2, 10}, {0, 9}, {4, 11}, {1, 8}, {3, 12}} {
		row, col := cell[0], cell[1]
		x, y := view.rect(row, col)
		p.waitForBoard(t, x, y, boardColor(row, col), fmt.Sprintf("%s, rect-%d-%d", what, row, col))
		// The gaps start 22 and 16 units from the middle, and are 16 and 18 wide.
		p.waitForBoard(t, x+30*view.zoom, y, boardGap, what+", the gap to the right")
		p.waitForBoard(t, x, y-25*view.zoom, boardGap, what+", the gap above")
		if got, want := p.boardClick(t, x, y), fmt.Sprintf("rect-%d-%d", row, col); got != want {
			t.Errorf("%s: a click on %s picks %q", what, want, got)
		}
	}
	x, y := view.rect(2, 10)
	if got := p.boardClick(t, x+30*view.zoom, y); got != "" {
		t.Errorf("%s: a click between the rectangles picks %q, want nothing", what, got)
	}
}

// TestCanvasBoardDrawsDragsZoomsAndPicks runs examples/canvasboard with the client
// runtime in a real browser, and works on the board with the mouse.
func TestCanvasBoardDrawsDragsZoomsAndPicks(t *testing.T) {
	p := openCanvasBoard(t)
	left, top, view := p.boardCorner(t)
	p.checkBoard(t, view, "at the start")

	x, y := view.rect(2, 10)
	move := func(dx, dy float64) *input.DispatchMouseEventParams {
		return input.DispatchMouseEvent(input.MouseMoved, left+x+dx, top+y+dy).WithButton(input.Left).WithButtons(1)
	}
	p.run(t, mouseDown(left+x, top+y), move(40, -10), move(95, 35), mouseUp(left+x+95, top+y+35))
	view.panX, view.panY = -95, 35
	p.checkBoard(t, view, "after a drag")

	// The wheel zooms around the cursor, here far from the center, so the point under
	// it stays.
	cursorX, cursorY := view.rect(0, 5)
	const notch = 400
	p.run(t, input.DispatchMouseEvent(input.MouseWheel, left+cursorX, top+cursorY).WithDeltaX(0).WithDeltaY(-notch))
	zoomed := view
	zoomed.zoom = math.Exp(notch * 0.0015)
	zoomed.panX = (cursorX-view.width/2)/view.zoom + view.panX - (cursorX-view.width/2)/zoomed.zoom
	zoomed.panY = view.panY - (cursorY-view.height/2)/view.zoom + (cursorY-view.height/2)/zoomed.zoom
	p.checkBoard(t, zoomed, "after zooming in")

	if errors := p.PageErrors(); len(errors) > 0 {
		t.Errorf("the page threw: %v", errors)
	}
}
