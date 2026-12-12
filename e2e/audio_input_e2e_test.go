//go:build e2e

package e2e

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/browsertest"
	"m31labs.dev/gosx/runtimetest"
)

// audioInputPageHTML loads the real generated processor from /processor.js
// and the Go/WASM host fixture from /main.wasm. The fixture installs its
// synthetic or denied mediaDevices behaviour from the ?mode= query before it
// opens any input, and resolves window.__audioPromise with a JSON result.
const audioInputPageHTML = `<!doctype html><meta charset="utf-8"><title>audio input fixture</title>
<script>
window.__audioPromise = new Promise(resolve => { window.__audioResolve = resolve; });
window.__audioErrors = [];
window.addEventListener('error', e => window.__audioErrors.push(String(e.message || e.error || e)));
</script>
<script src="/wasm_exec.js"></script>
<script>
const go = new Go();
WebAssembly.instantiateStreaming(fetch('/main.wasm'), go.importObject)
  .then(r => go.run(r.instance))
  .catch(e => window.__audioResolve(JSON.stringify({error: 'wasm start: ' + e})));
</script>`

type audioInputSession struct {
	Frames           int    `json:"frames"`
	Chunks           int    `json:"chunks"`
	FirstSeq         uint64 `json:"firstSeq"`
	LastSeq          uint64 `json:"lastSeq"`
	SeqContiguous    bool   `json:"seqContiguous"`
	Exact            bool   `json:"exact"`
	SilentFrames     int    `json:"silentFrames"`
	LeadingSilent    int    `json:"leadingSilent"`
	SilentRuns       []int  `json:"silentRuns"`
	Nonzero          int    `json:"nonzero"`
	Rate             int    `json:"rate"`
	Period           int    `json:"period"`
	Channels         int    `json:"channels"`
	FirstEngineFrame int64  `json:"firstEngineFrame"`
	LeadChunks       int    `json:"leadChunks"`
	GapChunks        int    `json:"gapChunks"`
	EndError         string `json:"endError"`
	BeginError       string `json:"beginError"`
}

type audioInputResult struct {
	Error                string              `json:"error"`
	Mode                 string              `json:"mode"`
	SampleRate           float64             `json:"sampleRate"`
	ProcessorURL         string              `json:"processorURL"`
	ProcessorLoaded      bool                `json:"processorLoaded"`
	Devices              int                 `json:"devices"`
	DeviceID             string              `json:"deviceID"`
	SettingsChannels     int                 `json:"settingsChannels"`
	SettingsRate         int                 `json:"settingsRate"`
	States               []string            `json:"states"`
	ZeroInputRejected    bool                `json:"zeroInputRejected"`
	ConnectInputOK       bool                `json:"connectInputOK"`
	FaultSeen            bool                `json:"faultSeen"`
	Fault                string              `json:"fault"`
	InvalidBeginRejected bool                `json:"invalidBeginRejected"`
	Sessions             []audioInputSession `json:"sessions"`
	DeniedCode           string              `json:"deniedCode"`
	FinalState           string              `json:"finalState"`
	CloseInputOK         bool                `json:"closeInputOK"`
	CloseNodeOK          bool                `json:"closeNodeOK"`
	SecondCloseOK        bool                `json:"secondCloseOK"`
	Messages             []string            `json:"messages"`
}

func buildAudioInputWasm(t *testing.T) (wasmPath, wasmExec string) {
	t.Helper()
	root := e2eRepoRoot(t)
	dir := t.TempDir()
	wasmPath = filepath.Join(dir, "main.wasm")
	cmd := exec.Command("go", "build", "-o", wasmPath, "./e2e/testdata/audioinput")
	cmd.Dir = root
	cmd.Env = append(os.Environ(), "GOOS=js", "GOARCH=wasm", "GOWORK=off")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build audioinput fixture: %v\n%s", err, out)
	}
	out, err := exec.Command("go", "env", "GOROOT").Output()
	if err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{"lib/wasm/wasm_exec.js", "misc/wasm/wasm_exec.js"} {
		p := filepath.Join(strings.TrimSpace(string(out)), rel)
		if _, err := os.Stat(p); err == nil {
			return wasmPath, p
		}
	}
	t.Fatal("wasm_exec.js not found")
	return "", ""
}

func startAudioInputServer(t *testing.T) string {
	t.Helper()
	wasm, wasmExec := buildAudioInputWasm(t)
	processor := runtimetest.ReadFile(t, "processor.js")
	if len(processor) == 0 {
		t.Fatal("generated processor.js is empty")
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(audioInputPageHTML))
	})
	mux.HandleFunc("/main.wasm", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/wasm")
		http.ServeFile(w, r, wasm)
	})
	mux.HandleFunc("/wasm_exec.js", func(w http.ResponseWriter, r *http.Request) {
		http.ServeContent(w, r, "wasm_exec.js", time.Now(), bytes.NewReader(mustReadFile(t, wasmExec)))
	})
	mux.HandleFunc("/processor.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		_, _ = w.Write(processor)
	})
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	return server.URL
}

func mustReadFile(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func runAudioInputMode(t *testing.T, ctx context.Context, url, mode string) audioInputResult {
	t.Helper()
	if err := chromedp.Run(ctx, chromedp.Navigate(url+"/?mode="+mode), chromedp.WaitReady("body")); err != nil {
		t.Fatalf("navigate %s: %v", mode, err)
	}
	var raw string
	evalCtx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	if err := chromedp.Run(evalCtx, chromedp.Evaluate(`window.__audioPromise`, &raw, awaitPromise)); err != nil {
		var diag string
		diagCtx, diagCancel := context.WithTimeout(ctx, 5*time.Second)
		_ = chromedp.Run(diagCtx, chromedp.Evaluate(`JSON.stringify({progress: window.__audioProgress, errors: window.__audioErrors, panic: window.__audioPanic})`, &diag))
		diagCancel()
		t.Fatalf("run audio input mode %s: %v (fixture diagnostics %s)", mode, err, diag)
	}
	var result audioInputResult
	if err := json.Unmarshal([]byte(raw), &result); err != nil {
		t.Fatalf("decode %s result %q: %v", mode, raw, err)
	}
	if result.Error != "" {
		t.Fatalf("audio input mode %s: %s", mode, result.Error)
	}
	if mode != "denied" && (result.ProcessorURL != "/processor.js" || !result.ProcessorLoaded) {
		t.Fatalf("mode %s did not load the real processor from /processor.js: %+v", mode, result)
	}
	return result
}

func startAudioInputChrome(t *testing.T, extra ...string) (context.Context, context.CancelFunc) {
	t.Helper()
	chrome := e2eChromePath(t)
	args := append([]string{"--no-sandbox", "--autoplay-policy=no-user-gesture-required",
		"--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"}, extra...)
	browser, err := browsertest.Start(t.Context(), chrome, args...)
	if err != nil {
		if browserUnavailable(err) {
			skipOrFailChrome(t, chromeRequired(), "chrome could not start: %v", err)
		}
		t.Fatalf("start Chrome: %v", err)
	}
	ctx, cancel := context.WithTimeout(browser.Context, 4*time.Minute)
	return ctx, func() {
		cancel()
		browser.Close()
	}
}

// toneWAV is seconds of a 16-bit stereo 440 Hz square wave at half scale, a
// PCM WAV file for the browser's fake capture device.
func toneWAV(rate, seconds int) []byte {
	frames := rate * seconds
	data := make([]byte, frames*4)
	half := rate / 880
	for i := 0; i < frames; i++ {
		v := int16(16384)
		if (i/half)%2 == 1 {
			v = -16384
		}
		binary.LittleEndian.PutUint16(data[i*4:], uint16(v))
		binary.LittleEndian.PutUint16(data[i*4+2:], uint16(v))
	}
	out := make([]byte, 44, 44+len(data))
	copy(out[0:], "RIFF")
	binary.LittleEndian.PutUint32(out[4:], uint32(36+len(data)))
	copy(out[8:], "WAVEfmt ")
	binary.LittleEndian.PutUint32(out[16:], 16)
	binary.LittleEndian.PutUint16(out[20:], 1)
	binary.LittleEndian.PutUint16(out[22:], 2)
	binary.LittleEndian.PutUint32(out[24:], uint32(rate))
	binary.LittleEndian.PutUint32(out[28:], uint32(rate*4))
	binary.LittleEndian.PutUint16(out[32:], 4)
	binary.LittleEndian.PutUint16(out[34:], 16)
	copy(out[36:], "data")
	binary.LittleEndian.PutUint32(out[40:], uint32(len(data)))
	return append(out, data...)
}

func hasString(values []string, want string) bool {
	for _, v := range values {
		if v == want {
			return true
		}
	}
	return false
}

// TestAudioInputSyntheticTapExactLive drives the served Go/WASM host fixture
// with a synthetic MediaStream fed by a controlled pulse source. The exact
// synchronous input tap (the processor's capture of input 0) must be a
// contiguous, frame-exact subsequence of the source pattern, across a fault,
// an invalid begin, GC pressure and a rearm in a second session.
func TestAudioInputSyntheticTapExactLive(t *testing.T) {
	url := startAudioInputServer(t)
	ctx, cancel := startAudioInputChrome(t)
	defer cancel()

	r := runAudioInputMode(t, ctx, url, "synthetic")
	if r.SampleRate != 48000 {
		t.Fatalf("host sample rate = %v, want 48000", r.SampleRate)
	}
	if r.Devices != 1 || r.DeviceID != "synthetic-1" {
		t.Fatalf("enumerated devices = %d (%q), want the one synthetic device", r.Devices, r.DeviceID)
	}
	if r.SettingsChannels != 1 && r.SettingsChannels != 2 {
		t.Fatalf("settings channels = %d, want the delivered 1 or 2", r.SettingsChannels)
	}
	if !hasString(r.States, "requesting") || !hasString(r.States, "armed") {
		t.Fatalf("open states = %v, want requesting then armed", r.States)
	}
	if !r.ZeroInputRejected {
		t.Fatal("ConnectInput on a zero-input node was accepted, want rejection")
	}
	if !r.ConnectInputOK {
		t.Fatal("Node.ConnectInput to the one-input capture node failed")
	}
	if !r.FaultSeen || !strings.Contains(r.Fault, "capture-only") {
		t.Fatalf("processor fault delivery = %q (seen %v), want the capture-only image refusal", r.Fault, r.FaultSeen)
	}
	if !r.InvalidBeginRejected {
		t.Fatal("capture Begin with a click outside the lead was accepted, want rejection")
	}
	if len(r.Sessions) != 2 {
		t.Fatalf("sessions = %d, want 2 (initial plus rearm after GC pressure)", len(r.Sessions))
	}
	for i, s := range r.Sessions {
		if s.BeginError != "" || s.EndError != "" {
			t.Fatalf("session %d begin/end error: %q / %q", i, s.BeginError, s.EndError)
		}
		if s.Frames <= 0 || s.Chunks <= 0 {
			t.Fatalf("session %d captured no frames: %+v", i, s)
		}
		if !s.SeqContiguous || s.FirstSeq == 0 || s.LastSeq < s.FirstSeq {
			t.Fatalf("session %d sequence not contiguous from a nonzero start: %+v", i, s)
		}
		if !s.Exact {
			t.Fatalf("session %d tap is not frame-exact against the controlled pulse source: %+v", i, s)
		}
		// Silence the browser inserted between the two contexts is allowed,
		// up to a tenth of the session; the frames around it are exact.
		if s.SilentFrames > s.Frames/10 {
			t.Fatalf("session %d tap held %d silent frames of %d, more than a tenth: %+v", i, s.SilentFrames, s.Frames, s)
		}
		if s.SilentFrames > 0 {
			t.Logf("session %d: the browser inserted %d silent frames of %d (%d before the first sample; runs as start,length: %v) between the source and capture contexts", i, s.SilentFrames, s.Frames, s.LeadingSilent, s.SilentRuns)
		}
		if s.Nonzero == 0 {
			t.Fatalf("session %d tap PCM is all zero", i)
		}
		if s.Rate != 48000 || (s.Channels != 1 && s.Channels != 2) || s.Period < 1 {
			t.Fatalf("session %d header rate/period/channels = %d/%d/%d, want 48000/<period>/1-or-2", i, s.Rate, s.Period, s.Channels)
		}
		if r.SettingsChannels != 0 && s.Channels != r.SettingsChannels {
			t.Fatalf("session %d channels = %d, want the delivered %d", i, s.Channels, r.SettingsChannels)
		}
		if s.FirstEngineFrame != 0 {
			t.Fatalf("session %d first engine frame = %d, want 0 for a zero-lead free-run", i, s.FirstEngineFrame)
		}
	}
	if !r.CloseInputOK || !r.CloseNodeOK || !r.SecondCloseOK {
		t.Fatalf("close results input/node/second = %v/%v/%v, want all true", r.CloseInputOK, r.CloseNodeOK, r.SecondCloseOK)
	}
	if r.FinalState != "closed" {
		t.Fatalf("final input state = %q, want closed", r.FinalState)
	}
}

// TestAudioInputGrantedLiveStream opens the browser's fake media device with
// no synthetic override. Permission, enumeration and capture must deliver
// real (nonzero) frames through the same processor; no sample identity is
// claimed for a physical-style device.
func TestAudioInputGrantedLiveStream(t *testing.T) {
	url := startAudioInputServer(t)
	// The fake device's default source beeps only now and then, so a short
	// session can hold only silence; a looping tone file is never silent.
	tone := filepath.Join(t.TempDir(), "tone.wav")
	if err := os.WriteFile(tone, toneWAV(48000, 1), 0o644); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := startAudioInputChrome(t, "--use-file-for-fake-audio-capture="+tone)
	defer cancel()

	r := runAudioInputMode(t, ctx, url, "live")
	if r.Devices == 0 {
		t.Fatal("fake-device browser enumerated no audio inputs")
	}
	if !hasString(r.States, "armed") {
		t.Fatalf("live open states = %v, want armed after a grant", r.States)
	}
	if len(r.Sessions) != 2 {
		t.Fatalf("live sessions = %d, want 2", len(r.Sessions))
	}
	for i, s := range r.Sessions {
		if s.Frames <= 0 || s.Nonzero == 0 {
			t.Fatalf("live session %d delivered no nonzero PCM: %+v", i, s)
		}
		if s.EndError != "" {
			t.Fatalf("live session %d end error %q", i, s.EndError)
		}
	}
	if !r.CloseInputOK || r.FinalState != "closed" {
		t.Fatalf("live close = %v, final state %q; want clean close", r.CloseInputOK, r.FinalState)
	}
}

// TestAudioInputDeniedLiveStream makes getUserMedia reject NotAllowedError
// and checks the host surfaces the denied state and code, opens nothing, and
// never reaches for a processor.
func TestAudioInputDeniedLiveStream(t *testing.T) {
	url := startAudioInputServer(t)
	ctx, cancel := startAudioInputChrome(t)
	defer cancel()

	r := runAudioInputMode(t, ctx, url, "denied")
	if r.DeniedCode != "denied" {
		t.Fatalf("denied error code = %q, want denied", r.DeniedCode)
	}
	if !hasString(r.States, "denied") {
		t.Fatalf("denied states = %v, want a denied state", r.States)
	}
	if len(r.Sessions) != 0 {
		t.Fatalf("denied mode captured sessions %+v, want none", r.Sessions)
	}
}
