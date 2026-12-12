//go:build e2e

package e2e

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"m31labs.dev/gosx/runtimetest"

	cdpruntime "github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
)

// leb128 appends v as an unsigned LEB128 number.
func leb128(dst []byte, v uint32) []byte {
	for {
		b := byte(v & 0x7f)
		v >>= 7
		if v == 0 {
			return append(dst, b)
		}
		dst = append(dst, b|0x80)
	}
}

func wasmSection(id byte, body []byte) []byte {
	out := []byte{id}
	out = leb128(out, uint32(len(body)))
	return append(out, body...)
}

func wasmName(s string) []byte { return append(leb128(nil, uint32(len(s))), s...) }

// testReactorWASM assembles a minimal gosx_audio reactor with prefix "test_".
// Each render writes the number of committed commands into the first sample of
// channel 0; every other sample of both channels is 0.5 (a data segment). That
// is enough to prove the browser runs the processor, the reactor and the
// command path with no synthesis code.
func testReactorWASM() []byte {
	i32, noParam := byte(0x7f), []byte{}
	functype := func(params []byte, results []byte) []byte {
		b := []byte{0x60}
		b = leb128(b, uint32(len(params)))
		b = append(b, params...)
		b = leb128(b, uint32(len(results)))
		return append(b, results...)
	}
	types := [][]byte{
		functype(noParam, noParam),                   // 0: () -> ()
		functype([]byte{i32, i32, i32}, []byte{i32}), // 1: init
		functype([]byte{i32}, noParam),               // 2: (i32) -> ()
		functype(noParam, []byte{i32}),               // 3: () -> i32
	}
	typeBody := leb128(nil, uint32(len(types)))
	for _, t := range types {
		typeBody = append(typeBody, t...)
	}
	// Functions: _initialize, init, render, out_ptr, cmd_ptr, cmd_cap, cmd_commit, msg_ptr, msg_drain
	funcTypes := []byte{0, 1, 2, 3, 3, 3, 2, 3, 3}
	funcBody := append(leb128(nil, uint32(len(funcTypes))), funcTypes...)

	memBody := []byte{1, 0, 1} // one memory, no max, min 1 page
	globalBody := []byte{1, i32, 1, 0x41, 0, 0x0b}

	names := []string{"_initialize", "test_init", "test_render", "test_out_ptr", "test_cmd_ptr", "test_cmd_cap", "test_cmd_commit", "test_msg_ptr", "test_msg_drain"}
	exportBody := leb128(nil, uint32(len(names)+1))
	exportBody = append(exportBody, wasmName("memory")...)
	exportBody = append(exportBody, 2, 0)
	for i, n := range names {
		exportBody = append(exportBody, wasmName(n)...)
		exportBody = append(exportBody, 0, byte(i))
	}

	constBody := func(v uint32) []byte {
		b := []byte{0x41}
		b = leb128(b, v) // i32.const is signed LEB; every value here is below 8192
		if v >= 64 && v < 8192 && b[len(b)-1]&0x40 != 0 {
			// A positive value whose final 7-bit group has bit 6 set needs one more byte for the sign.
			b[len(b)-1] |= 0x80
			b = append(b, 0)
		}
		return append(b, 0x0b)
	}
	bodies := [][]byte{
		{0x0b},
		{0x41, 0x00, 0x0b},
		append(append(append([]byte{}, constBody(4096)[:len(constBody(4096))-1]...), 0x23, 0x00, 0xb3, 0x38, 0x02, 0x00), 0x0b),
		constBody(4096),
		constBody(1024),
		constBody(8),
		{0x23, 0x00, 0x20, 0x00, 0x6a, 0x24, 0x00, 0x0b},
		constBody(3072),
		constBody(0),
	}
	codeBody := leb128(nil, uint32(len(bodies)))
	for _, b := range bodies {
		full := append([]byte{0}, b...) // zero local declarations
		codeBody = leb128(codeBody, uint32(len(full)))
		codeBody = append(codeBody, full...)
	}

	half := []byte{0, 0, 0, 0x3f} // float32 0.5, little-endian
	data := make([]byte, 0, 1024)
	for i := 0; i < 256; i++ {
		data = append(data, half...)
	}
	dataBody := []byte{1, 0}
	dataBody = append(dataBody, constBody(4096)...)
	dataBody = leb128(dataBody, uint32(len(data)))
	dataBody = append(dataBody, data...)

	out := []byte{0, 'a', 's', 'm', 1, 0, 0, 0}
	for _, s := range [][]byte{wasmSection(1, typeBody), wasmSection(3, funcBody), wasmSection(5, memBody),
		wasmSection(6, globalBody), wasmSection(7, exportBody), wasmSection(10, codeBody), wasmSection(11, dataBody)} {
		out = append(out, s...)
	}
	return out
}

type offlineResult struct {
	Error    string    `json:"error"`
	Rate     float64   `json:"rate"`
	Channel0 []float64 `json:"ch0"`
	Channel1 []float64 `json:"ch1"`
	Messages []string  `json:"messages"`
}

const offlineWorkletHTML = `<!doctype html><meta charset="utf-8"><title>wasm worklet</title>
<script>
window.runOffline = async function(wasmBase64, commandRecords) {
  const out = { messages: [] };
  try {
    const bytes = Uint8Array.from(atob(wasmBase64), c => c.charCodeAt(0));
    const module = await WebAssembly.compile(bytes);
    const quanta = 16, rate = 48000;
    const ctx = new OfflineAudioContext(2, 128 * quanta, rate);
    await ctx.audioWorklet.addModule('/processor.js');
    const backend = { prefix: 'test_', maxFrames: 128, channels: 2, commandBytes: 16, messageBytes: 4,
      messageCapacity: 8, supportedCapabilities: 0 };
    const node = new AudioWorkletNode(ctx, 'gosx-wasm-audio', { numberOfInputs: 0, numberOfOutputs: 1,
      channelCount: 2, channelCountMode: 'explicit', outputChannelCount: [2],
      processorOptions: { m: module, backend, info: { tempoMilli: 0, requiredCapabilities: 0 }, r: 'offline', l: 0 } });
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('processor never reported ready')), 5000);
      node.port.onmessage = ({ data }) => {
        out.messages.push(data.t);
        if (data.t === 'r') { clearTimeout(timer); resolve(); }
        if (data.t === 'e' || data.t === 'x') { clearTimeout(timer); reject(new Error(data.e)); }
      };
    });
    await ready;
    if (commandRecords) node.port.postMessage({ t: 'c', bytes: new Uint8Array(commandRecords * 16) });
    // A bus-like gain proves the node connects to ordinary graph nodes.
    const bus = ctx.createGain();
    bus.gain.value = 0.5;
    node.connect(bus).connect(ctx.destination);
    const buffer = await ctx.startRendering();
    out.rate = buffer.sampleRate;
    out.ch0 = Array.from(buffer.getChannelData(0));
    out.ch1 = Array.from(buffer.getChannelData(1));
  } catch (error) {
    out.error = String(error && error.message || error);
  }
  return JSON.stringify(out);
};
window.runOfflineCapture = async function(freeRun) {
  const out = { messages: [], headers: [], tap: [], out: [] };
  try {
    const total = 2048, rate = 48000;
    const expected = [];
    for (let i = 0; i < total; i++) expected.push(((i * 37) % 251 - 125) / 250 * 0.5);
    const ctx = new OfflineAudioContext(2, total, rate);
    await ctx.audioWorklet.addModule('/processor.js');
    const node = new AudioWorkletNode(ctx, 'gosx-wasm-audio', { numberOfInputs: 1, numberOfOutputs: 1,
      channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'discrete', outputChannelCount: [1],
      processorOptions: { captureOnly: true } });
    const ch = new MessageChannel();
    // waitFor resolves when the processor posts a message of type t, and
    // rejects on its 'error' message or after 5 s. Register before posting.
    const waiters = {};
    const waitFor = (t) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for ' + t)), 5000);
      waiters[t] = { resolve: () => { clearTimeout(timer); resolve(); }, reject: (e) => { clearTimeout(timer); reject(e); } };
    });
    const decode64 = (lo, hi) => { let v = BigInt(hi) * 4294967296n + BigInt(lo); if (v >= 9223372036854775808n) v -= 18446744073709551616n; return Number(v); };
    ch.port1.onmessage = ({ data }) => {
      out.messages.push(data.t);
      if (data.t === 'chunk') {
        const h = new Uint32Array(data.header);
        out.headers.push({ seq: decode64(h[0], h[1]), engine: decode64(h[6], h[7]), device: decode64(h[8], h[9]),
          gap: h[10], rate: h[12], period: h[13], frames: h[14], channels: h[15], flags: h[16] });
        out.tap.push(...Array.from(new Float32Array(data.pcm).subarray(0, h[14] * h[15])));
        ch.port1.postMessage({ t: 'return', id: data.id, seq: data.seq, pcm: data.pcm }, [data.pcm]);
      }
      if (data.t === 'end') { out.endReason = data.reason; out.endSeq = data.seq; out.trailingGap = data.trailingGap; }
      if (data.t === 'error') {
        out.captureError = data.message;
        for (const k of Object.keys(waiters)) { waiters[k].reject(new Error(data.message)); delete waiters[k]; }
      }
      const w = waiters[data.t];
      if (w) { delete waiters[data.t]; w.resolve(); }
    };
    const armed = waitFor('armed');
    node.port.postMessage({ t: 'input.attach', v: 1, id: 7, channels: 1, port: ch.port2 }, [ch.port2]);
    await armed;
    const lead = freeRun ? 0 : 200;
    const clicks = freeRun ? [] : [{ frame: -200, amplitude: 0.5, pulseFrames: 16 }];
    const started = waitFor('started');
    ch.port1.postMessage({ t: 'begin', v: 1, id: 7, seq: 1, maxFrames: 0, leadFrames: lead,
      freeRun: !!freeRun, clicks, commands: new Uint8Array(0) });
    await started;
    if (out.captureError) throw new Error(out.captureError);
    const buffer = ctx.createBuffer(1, total, rate);
    const d = buffer.getChannelData(0);
    for (let i = 0; i < total; i++) d[i] = expected[i];
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(node);
    node.connect(ctx.destination);
    src.start();
    const rendered = await ctx.startRendering();
    const ended = waitFor('end');
    ch.port1.postMessage({ t: 'stop', id: 7, seq: 2 });
    await ended;
    out.out = Array.from(rendered.getChannelData(0));
  } catch (error) {
    out.error = String(error && error.message || error);
  }
  return JSON.stringify(out);
};
window.pageReady = true;
</script>`

func TestWASMWorkletRendersInOfflineAudioContext(t *testing.T) {
	chrome := e2eChromePath(t)
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(offlineWorkletHTML))
	})
	mux.HandleFunc("/processor.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		_, _ = w.Write(runtimetest.ReadFile(t, "processor.js"))
	})
	server := httptest.NewServer(mux)
	defer server.Close()

	ctx, cancel := newChromeContext(t, chrome)
	defer cancel()
	if err := chromedp.Run(ctx, chromedp.Navigate(server.URL), chromedp.WaitReady("body")); err != nil {
		if browserUnavailable(err) {
			skipOrFailChrome(t, chromeRequired(), "chrome could not start in this environment: %v", err)
		}
		t.Fatalf("navigate: %v", err)
	}

	encoded := base64.StdEncoding.EncodeToString(testReactorWASM())
	run := func(commands int) offlineResult {
		t.Helper()
		var raw string
		call := `window.runOffline(` + jsString(encoded) + `, ` + jsNumber(commands) + `)`
		evalCtx, evalCancel := context.WithTimeout(ctx, 12*time.Second)
		defer evalCancel()
		if err := chromedp.Run(evalCtx, chromedp.Evaluate(call, &raw, awaitPromise)); err != nil {
			t.Fatalf("run offline render: %v", err)
		}
		var result offlineResult
		if err := json.Unmarshal([]byte(raw), &result); err != nil {
			t.Fatalf("decode result %q: %v", raw, err)
		}
		if result.Error != "" {
			t.Fatalf("browser error: %s (messages %v)", result.Error, result.Messages)
		}
		return result
	}

	// With no commands the kernel counts 0; every other sample is 0.5 * bus gain 0.5.
	idle := run(0)
	if len(idle.Channel0) != 128*16 || len(idle.Channel1) != 128*16 {
		t.Fatalf("rendered %d/%d frames, want %d", len(idle.Channel0), len(idle.Channel1), 128*16)
	}
	for i, v := range idle.Channel0 {
		want := 0.25
		if i%128 == 0 {
			want = 0
		}
		if v != want {
			t.Fatalf("idle ch0[%d] = %v, want %v", i, v, want)
		}
	}
	for i, v := range idle.Channel1 {
		if v != 0.25 {
			t.Fatalf("idle ch1[%d] = %v, want 0.25", i, v)
		}
	}

	// Three posted command records reach the reactor's cmd_commit, so the first
	// sample of every quantum reads 3 * 0.5 after the bus gain.
	driven := run(3)
	for q := 0; q < 16; q++ {
		if got := driven.Channel0[q*128]; got != 1.5 {
			t.Fatalf("quantum %d first sample = %v, want 1.5 (3 commands through a 0.5 gain)", q, got)
		}
		if got := driven.Channel0[q*128+1]; got != 0.25 {
			t.Fatalf("quantum %d second sample = %v, want 0.25", q, got)
		}
	}
}

func jsString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func jsNumber(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func awaitPromise(p *cdpruntime.EvaluateParams) *cdpruntime.EvaluateParams {
	return p.WithAwaitPromise(true)
}

type offlineCaptureHeader struct {
	Seq      int64  `json:"seq"`
	Engine   int64  `json:"engine"`
	Device   int64  `json:"device"`
	Gap      uint32 `json:"gap"`
	Rate     uint32 `json:"rate"`
	Period   uint32 `json:"period"`
	Frames   uint32 `json:"frames"`
	Channels uint32 `json:"channels"`
	Flags    uint32 `json:"flags"`
}

type offlineCaptureResult struct {
	Error        string                 `json:"error"`
	CaptureError string                 `json:"captureError"`
	Headers      []offlineCaptureHeader `json:"headers"`
	Tap          []float64              `json:"tap"`
	Out          []float64              `json:"out"`
	EndReason    string                 `json:"endReason"`
	EndSeq       int64                  `json:"endSeq"`
	TrailingGap  uint32                 `json:"trailingGap"`
}

func offlineExpectedSample(i int) float64 {
	return float64(float32(float64((i*37)%251-125) / 250 * 0.5))
}

// TestAudioInputOfflineTapAndSplit is the deterministic offline capture
// check: a buffer source with known samples feeds the real generated
// processor's input in an OfflineAudioContext. The synchronous tap must
// reproduce the source frame for frame. With a 200-frame lead the tap splits
// at engine frame 0 (128 + 72 lead-in frames, then a 56-frame chunk opening
// at 0 inside the second quantum), the count-in click sounds only in the
// first 16 output frames, and the input itself is never echoed to playback.
// In free-run there is no lead split and the output stays silent.
func TestAudioInputOfflineTapAndSplit(t *testing.T) {
	chrome := e2eChromePath(t)
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(offlineWorkletHTML))
	})
	mux.HandleFunc("/processor.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		_, _ = w.Write(runtimetest.ReadFile(t, "processor.js"))
	})
	server := httptest.NewServer(mux)
	defer server.Close()

	ctx, cancel := newChromeContext(t, chrome)
	defer cancel()
	if err := chromedp.Run(ctx, chromedp.Navigate(server.URL), chromedp.WaitReady("body")); err != nil {
		if browserUnavailable(err) {
			skipOrFailChrome(t, chromeRequired(), "chrome could not start in this environment: %v", err)
		}
		t.Fatalf("navigate: %v", err)
	}

	run := func(freeRun bool) offlineCaptureResult {
		t.Helper()
		var raw string
		call := `window.runOfflineCapture(` + map[bool]string{true: "true", false: "false"}[freeRun] + `)`
		evalCtx, evalCancel := context.WithTimeout(ctx, 20*time.Second)
		defer evalCancel()
		if err := chromedp.Run(evalCtx, chromedp.Evaluate(call, &raw, awaitPromise)); err != nil {
			t.Fatalf("run offline capture (freeRun=%v): %v", freeRun, err)
		}
		var result offlineCaptureResult
		if err := json.Unmarshal([]byte(raw), &result); err != nil {
			t.Fatalf("decode result %q: %v", raw, err)
		}
		if result.Error != "" || result.CaptureError != "" {
			t.Fatalf("offline capture (freeRun=%v): error %q capture %q", freeRun, result.Error, result.CaptureError)
		}
		return result
	}

	checkTap := func(r offlineCaptureResult) {
		t.Helper()
		if len(r.Tap) != 2048 {
			t.Fatalf("tap has %d frames, want exactly 2048", len(r.Tap))
		}
		for i, v := range r.Tap {
			if want := offlineExpectedSample(i); v != want {
				t.Fatalf("tap[%d] = %v, want exact source sample %v", i, v, want)
			}
		}
		var total uint32
		for i, h := range r.Headers {
			if h.Seq != int64(i+1) {
				t.Fatalf("header %d seq = %d, want %d", i, h.Seq, i+1)
			}
			if h.Rate != 48000 || h.Period != 128 || h.Channels != 1 || h.Gap != 0 {
				t.Fatalf("header %d = rate %d period %d channels %d gap %d, want 48000/128/1/0", i, h.Rate, h.Period, h.Channels, h.Gap)
			}
			total += h.Frames
		}
		if total != 2048 {
			t.Fatalf("headers sum to %d frames, want 2048", total)
		}
		if r.EndReason != "stop" {
			t.Fatalf("capture end reason = %q, want stop", r.EndReason)
		}
	}

	lead := run(false)
	checkTap(lead)
	if len(lead.Headers) != 17 {
		t.Fatalf("lead-in capture has %d chunks, want 17 (128+72 split at frame 0, then 56+14*128)", len(lead.Headers))
	}
	wantEngine := []int64{-200, -72, 0}
	wantFrames := []uint32{128, 72, 56}
	for i := range wantEngine {
		h := lead.Headers[i]
		if h.Engine != wantEngine[i] || h.Frames != wantFrames[i] {
			t.Fatalf("boundary chunk %d = engine %d frames %d, want %d/%d", i, h.Engine, h.Frames, wantEngine[i], wantFrames[i])
		}
	}
	for i, h := range lead.Headers[:2] {
		if h.Flags&4 == 0 {
			t.Fatalf("lead chunk %d flags = %d, want the lead-in flag (4)", i, h.Flags)
		}
	}
	if lead.Headers[2].Flags&4 != 0 {
		t.Fatalf("chunk at engine 0 flags = %d, want no lead-in flag", lead.Headers[2].Flags)
	}
	if len(lead.Out) != 2048 {
		t.Fatalf("rendered output has %d frames, want 2048", len(lead.Out))
	}
	for i, v := range lead.Out {
		want := 0.0
		if i < 16 {
			want = 0.5
		}
		if v != want {
			t.Fatalf("lead output[%d] = %v, want %v (click only, input never echoed)", i, v, want)
		}
	}

	free := run(true)
	checkTap(free)
	if len(free.Headers) != 16 {
		t.Fatalf("free-run capture has %d chunks, want 16", len(free.Headers))
	}
	for i, h := range free.Headers {
		if h.Engine != int64(i*128) || h.Flags&4 != 0 {
			t.Fatalf("free-run chunk %d = engine %d flags %d, want engine %d without lead-in", i, h.Engine, h.Flags, i*128)
		}
	}
	for i, v := range free.Out {
		if v != 0 {
			t.Fatalf("free-run output[%d] = %v, want silence (input never echoed)", i, v)
		}
	}
}
