//go:build e2e

package e2e

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"m31labs.dev/gosx/browsertest"
	"m31labs.dev/gosx/runtimetest"

	cdpruntime "github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
)

const cicadaCPUPageHTML = `<!doctype html><meta charset="utf-8"><script src="/host-compat.js"></script>
<script>
const b64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
window.runCPU = async function(seconds) {
  const out = { steps: [] };
  try {
    const fx = await (await fetch('/fixture.json')).json();
    const ctx = new AudioContext({ sampleRate: fx.rate });
    await ctx.resume();
    await ctx.audioWorklet.addModule('/processor.js');
    const module = await WebAssembly.compile(await (await fetch('/kernel.wasm')).arrayBuffer());
    const image = b64(fx.image);
    const node = new AudioWorkletNode(ctx, 'gosx-wasm-audio', { numberOfInputs: 0, numberOfOutputs: 1,
      channelCount: 2, channelCountMode: 'explicit', outputChannelCount: [2],
      processorOptions: { m: module, i: image.buffer, r: 'k', l: 0, backend: fx.backend,
        info: { tempoMilli: fx.tempoMilli, requiredCapabilities: fx.requiredCapabilities } } });
    let timing = null;
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('kernel never became ready')), 10000);
      node.port.onmessage = ({ data }) => {
        if (data.t === 'r') { clearTimeout(timer); resolve(); }
        if (data.t === 'e' || data.t === 'f' || data.t === 'x') out.steps.push('processor ' + JSON.stringify(data.e || data.a || data.r));
        if (data.t === 'q') timing = data;
        if (data.t === 'm') node.port.postMessage({ t: 'b', bytes: data.bytes }, [data.bytes]);
      };
    });
    await ready;
    const analyser = ctx.createAnalyser();
    node.connect(analyser);
    node.connect(ctx.destination);
    node.port.postMessage({ t: 'c', bytes: b64(fx.batches.start) });
    await new Promise(r => setTimeout(r, 1500));
    node.port.postMessage({ t: 'p' });
    const t0 = performance.now();
    let peak = 0; const samples = new Float32Array(analyser.fftSize);
    while (performance.now() - t0 < seconds * 1000) {
      analyser.getFloatTimeDomainData(samples);
      for (const s of samples) peak = Math.max(peak, Math.abs(s));
      await new Promise(r => setTimeout(r, 50));
    }
    node.port.postMessage({ t: 'q', l: 0 });
    for (let i = 0; i < 100 && !timing; i++) await new Promise(r => setTimeout(r, 20));
    if (!timing) throw new Error('no timing reply');
    out.peak = peak; out.underruns = timing.u; out.memory = timing.m; out.histogram = Array.from(timing.d);
    out.durationLimit = timing.dl; out.rate = fx.rate; out.kernel = fx.kernel;
  } catch (error) { out.error = String(error && error.message || error); }
  return JSON.stringify(out);
};
</script>`

// TestCicadaKernelCPUInRealBrowser measures the CPU time of one render quantum
// of a Cicada score in a real AudioWorklet and logs the mean, the 99th
// percentile, the worst bin and the share of the real-time budget.
func TestCicadaKernelCPUInRealBrowser(t *testing.T) {
	dir := os.Getenv("GOSX_CICADA_FIXTURE")
	if dir == "" {
		t.Skip("set GOSX_CICADA_FIXTURE")
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(cicadaCPUPageHTML))
	})
	mux.HandleFunc("/processor.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		_, _ = w.Write(runtimetest.ReadFile(t, "processor.js"))
	})
	for _, name := range []string{"fixture.json", "kernel.wasm"} {
		data, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		mime := "application/json"
		if filepath.Ext(name) == ".wasm" {
			mime = "application/wasm"
		}
		mux.HandleFunc("/"+name, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", mime)
			_, _ = w.Write(data)
		})
	}
	server := httptest.NewServer(withHostCompat(t, e2eRepoRoot(t), mux.ServeHTTP))
	defer server.Close()
	url := server.URL
	if e2eWindowsRelay() {
		url = e2eExposeToWindows(t, server.URL)
	}
	browser, err := browsertest.Start(t.Context(), e2eChromePath(t), "--no-sandbox", "--autoplay-policy=no-user-gesture-required")
	if err != nil {
		t.Fatalf("start Chrome: %v", err)
	}
	defer browser.Close()
	ctx, cancel := context.WithTimeout(browser.Context, 90*time.Second)
	defer cancel()
	var navErr error
	for attempt := 0; attempt < 8; attempt++ {
		if navErr = chromedp.Run(ctx, chromedp.Navigate(url), chromedp.WaitReady("body")); navErr == nil {
			break
		}
		time.Sleep(time.Second)
	}
	if navErr != nil {
		t.Fatalf("navigate: %v", navErr)
	}
	var raw string
	if err := chromedp.Run(ctx, chromedp.Evaluate(`window.runCPU(12)`, &raw, func(p *cdpruntime.EvaluateParams) *cdpruntime.EvaluateParams {
		return p.WithAwaitPromise(true).WithUserGesture(true)
	})); err != nil {
		t.Fatalf("run: %v", err)
	}
	var r struct {
		Error         string   `json:"error"`
		Peak          float64  `json:"peak"`
		Underruns     int      `json:"underruns"`
		Memory        int      `json:"memory"`
		Histogram     []uint32 `json:"histogram"`
		DurationLimit float64  `json:"durationLimit"`
		Rate          float64  `json:"rate"`
		Kernel        string   `json:"kernel"`
		Steps         []string `json:"steps"`
	}
	if err := json.Unmarshal([]byte(raw), &r); err != nil {
		t.Fatalf("decode %q: %v", raw, err)
	}
	if r.Error != "" {
		t.Fatalf("browser error: %s %v", r.Error, r.Steps)
	}
	var total, sum, over uint64
	maxBin := 0
	for i := 0; i < 254; i++ {
		total += uint64(r.Histogram[i])
		sum += uint64(r.Histogram[i]) * uint64(i)
		if r.Histogram[i] > 0 {
			maxBin = i
		}
	}
	over = uint64(r.Histogram[254])
	var acc uint64
	p99 := 0
	for i := 0; i < 254; i++ {
		acc += uint64(r.Histogram[i])
		if float64(acc) >= .99*float64(total) {
			p99 = i
			break
		}
	}
	budget := 128 / r.Rate * 1000
	mean := (float64(sum)/float64(total) + .5) * .25
	t.Logf("kernel %s, %d quanta, budget %.3f ms (limit %.2f), mean %.3f ms (%.1f%%), p99 bin %.2f ms (%.1f%%), worst bin %.2f ms, over budget %d, late %d, underruns %d, kernel memory %d KiB, peak %.3f",
		r.Kernel, total, budget, r.DurationLimit, mean, 100*mean/budget, float64(p99)*.25+.125, 100*(float64(p99)*.25+.125)/budget, float64(maxBin)*.25+.125, over, r.Histogram[255], r.Underruns, r.Memory/1024, r.Peak)
}
