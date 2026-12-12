// Command audioinput is the Go/WASM host fixture for the audio input e2e
// tests. The page selects a mode with ?mode=synthetic|live|denied. In
// synthetic mode it installs a getUserMedia backed by a MediaStreamDestination
// fed with a controlled looping pulse pattern, so the processor's synchronous
// input tap can be compared sample for sample. In live mode it opens the
// browser's own (fake) device. In denied mode getUserMedia rejects with
// NotAllowedError. The result is reported as JSON through
// window.__audioResolve, which the page set up before this program ran.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"sync"
	"syscall/js"
	"time"

	audiohost "m31labs.dev/gosx/game/audio/host"
	"m31labs.dev/gosx/game/audio/worklet"
)

const (
	fixtureRate     = 48000
	patternPeriod   = 480
	patternFrames   = 48000
	sessionDuration = 450 * time.Millisecond
)

// patternSample is the controlled pulse source, looped: one period of
// distinct, nonzero values. 263 is coprime with the prime 479, so (r*263)%479
// takes 479 different values for r in 0..478; the one zero becomes 0.4985,
// a value the sequence never takes, and r = 479 gets 0.499. A captured run of
// any length is therefore located against the period exactly.
func patternSample(i int) float32 {
	r := i % patternPeriod
	if r == patternPeriod-1 {
		return 0.499
	}
	v := (r*263)%479 - 239 // -239..239, each once
	if v == 0 {
		return 0.4985
	}
	return float32(v) / 500
}

// exactAgainstPattern reports whether every run of nonzero frames in samples
// is a contiguous run of the pattern, checking every channel of every frame
// (a browser may deliver the mono source duplicated across a stereo track),
// and how many silent frames lie between the runs. The source plays in a
// second AudioContext, and the MediaStream between two contexts may insert
// silence when the source context runs late; the browser does not promise a
// gapless path. It never alters, reorders or repeats a sample, and neither may
// the capture path, so a copy error in the host still fails this check. A
// frame that is silent on some channels and not others fails it too.
func exactAgainstPattern(samples []float32, channels int) (exact bool, silentFrames int) {
	if len(samples) == 0 || channels < 1 {
		return false, 0
	}
	frames := len(samples) / channels
	silent := func(f int) bool {
		zeros := 0
		for c := 0; c < channels; c++ {
			if samples[f*channels+c] == 0 {
				zeros++
			}
		}
		if zeros != 0 && zeros != channels {
			return false
		}
		return zeros == channels
	}
	runs := 0
	for f := 0; f < frames; {
		if silent(f) {
			silentFrames++
			f++
			continue
		}
		end := f
		for end < frames && !silent(end) {
			end++
		}
		if !runMatchesPattern(samples, channels, f, end) {
			return false, silentFrames
		}
		runs++
		f = end
	}
	return runs > 0, silentFrames
}

// runMatchesPattern reports whether frames [from, to) are a contiguous run of
// the pattern at some offset.
func runMatchesPattern(samples []float32, channels, from, to int) bool {
	for offset := 0; offset < patternPeriod; offset++ {
		ok := true
		for f := from; f < to && ok; f++ {
			want := patternSample(offset + f - from)
			for c := 0; c < channels; c++ {
				if samples[f*channels+c] != want {
					ok = false
					break
				}
			}
		}
		if ok {
			return true
		}
	}
	return false
}

type sessionResult struct {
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

type fixtureResult struct {
	Error                string          `json:"error"`
	Mode                 string          `json:"mode"`
	SampleRate           float64         `json:"sampleRate"`
	ProcessorURL         string          `json:"processorURL"`
	ProcessorLoaded      bool            `json:"processorLoaded"`
	Devices              int             `json:"devices"`
	DeviceID             string          `json:"deviceID"`
	SettingsChannels     int             `json:"settingsChannels"`
	SettingsRate         int             `json:"settingsRate"`
	States               []string        `json:"states"`
	ZeroInputRejected    bool            `json:"zeroInputRejected"`
	ConnectInputOK       bool            `json:"connectInputOK"`
	FaultSeen            bool            `json:"faultSeen"`
	Fault                string          `json:"fault"`
	InvalidBeginRejected bool            `json:"invalidBeginRejected"`
	Sessions             []sessionResult `json:"sessions"`
	DeniedCode           string          `json:"deniedCode"`
	FinalState           string          `json:"finalState"`
	CloseInputOK         bool            `json:"closeInputOK"`
	CloseNodeOK          bool            `json:"closeNodeOK"`
	SecondCloseOK        bool            `json:"secondCloseOK"`
	Messages             []string        `json:"messages"`
}

// keepAlive roots js.FuncOf callbacks installed on navigator.mediaDevices;
// releasing one would let the GC collect the callback while the browser can
// still invoke it.
var keepAlive []js.Func

func mediaDevices() js.Value {
	return js.Global().Get("navigator").Get("mediaDevices")
}

func installSynthetic() {
	g := js.Global()
	ctor := g.Get("AudioContext")
	srcCtx := ctor.New(map[string]any{"sampleRate": fixtureRate, "latencyHint": "interactive"})
	_ = srcCtx.Call("resume")
	dest := srcCtx.Call("createMediaStreamDestination", 1)
	buffer := srcCtx.Call("createBuffer", 1, patternFrames, fixtureRate)
	data := buffer.Call("getChannelData", 0)
	for i := 0; i < patternFrames; i++ {
		data.SetIndex(i, float64(patternSample(i)))
	}
	source := srcCtx.Call("createBufferSource")
	source.Set("buffer", buffer)
	source.Set("loop", true)
	source.Call("connect", dest)
	source.Call("start")

	stream := dest.Get("stream")
	gum := js.FuncOf(func(js.Value, []js.Value) any {
		return g.Get("Promise").Call("resolve", stream)
	})
	keepAlive = append(keepAlive, gum)
	mediaDevices().Set("getUserMedia", gum)

	device := g.Get("Object").New()
	device.Set("kind", "audioinput")
	device.Set("deviceId", "synthetic-1")
	device.Set("label", "Synthetic Pulse")
	device.Set("groupId", "synthetic-group")
	devices := g.Get("Array").New()
	devices.Call("push", device)
	enumerate := js.FuncOf(func(js.Value, []js.Value) any {
		return g.Get("Promise").Call("resolve", devices)
	})
	keepAlive = append(keepAlive, enumerate)
	mediaDevices().Set("enumerateDevices", enumerate)
}

func installDenied() {
	g := js.Global()
	errObj := g.Get("Object").New()
	errObj.Set("name", "NotAllowedError")
	errObj.Set("message", "permission denied by the audio input fixture")
	gum := js.FuncOf(func(js.Value, []js.Value) any {
		return g.Get("Promise").Call("reject", errObj)
	})
	keepAlive = append(keepAlive, gum)
	mediaDevices().Set("getUserMedia", gum)
}

type collector struct {
	mu      sync.Mutex
	samples []float32
	headers []audiohost.Chunk
}

func (c *collector) onChunk(chunk audiohost.Chunk) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.headers = append(c.headers, audiohost.Chunk{
		Seq: chunk.Seq, EngineEpoch: chunk.EngineEpoch, DeviceEpoch: chunk.DeviceEpoch,
		EngineFrame: chunk.EngineFrame, DeviceFrame: chunk.DeviceFrame,
		Rate: chunk.Rate, Period: chunk.Period, Frames: chunk.Frames,
		Channels: chunk.Channels, Flags: chunk.Flags, GapFrames: chunk.GapFrames,
	})
	pcm := make([]float32, len(chunk.PCM)/4)
	if err := audiohost.DecodeCapturePCM(chunk.PCM, pcm); err == nil {
		c.samples = append(c.samples, pcm...)
	}
}

func (c *collector) snapshot() ([]float32, []audiohost.Chunk) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]float32(nil), c.samples...), append([]audiohost.Chunk(nil), c.headers...)
}

func runSession(input *audiohost.InputJS, col *collector, synthetic bool) sessionResult {
	out := sessionResult{SeqContiguous: true}
	progress("session-begin")
	if err := input.Begin(audiohost.Start{FreeRun: true}); err != nil {
		out.BeginError = err.Error()
		progress("begin-failed:" + err.Error())
		return out
	}
	progress("begin-ok")
	progress("session-sleep")
	time.Sleep(sessionDuration)
	progress("session-stop")
	stopCtx, stopCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer stopCancel()
	end, err := input.Stop(stopCtx)
	progress("stop-returned")
	if err != nil {
		out.EndError = err.Error()
	}
	_ = end
	samples, headers := col.snapshot()
	out.Chunks = len(headers)
	for _, h := range headers {
		out.Frames += h.Frames
	}
	channels := 1
	if len(headers) > 0 {
		channels = headers[0].Channels
	}
	if synthetic {
		out.Exact, out.SilentFrames = exactAgainstPattern(samples, channels)
		for f := 0; f*channels < len(samples) && samples[f*channels] == 0; f++ {
			out.LeadingSilent++
		}
		for f, run := 0, 0; f*channels <= len(samples); f++ {
			if f*channels < len(samples) && samples[f*channels] == 0 {
				run++
				continue
			}
			if run > 0 {
				out.SilentRuns = append(out.SilentRuns, f-run, run)
				run = 0
			}
		}
	}
	for i, h := range headers {
		if i == 0 {
			out.FirstSeq = h.Seq
			out.FirstEngineFrame = h.EngineFrame
			out.Rate = h.Rate
			out.Period = h.Period
			out.Channels = h.Channels
		}
		if h.Seq != out.FirstSeq+uint64(i) {
			out.SeqContiguous = false
		}
		out.LastSeq = h.Seq
		if h.Flags&audiohost.CaptureFlagLeadIn != 0 {
			out.LeadChunks++
		}
		if h.Flags&audiohost.CaptureFlagGap != 0 {
			out.GapChunks++
		}
	}
	for _, v := range samples {
		if v != 0 {
			out.Nonzero++
		}
	}
	return out
}

func errorString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func progress(stage string) {
	js.Global().Set("__audioProgress", stage)
}

func run(mode string) (result fixtureResult) {
	defer func() {
		if r := recover(); r != nil {
			result.Error = fmt.Sprintf("panic: %v", r)
		}
	}()
	result = fixtureResult{
		Mode:         mode,
		ProcessorURL: "/processor.js",
		States:       []string{},
		Messages:     []string{},
		Sessions:     []sessionResult{},
	}
	fail := func(err error) fixtureResult {
		result.Error = err.Error()
		return result
	}

	progress("install")
	if mode == "denied" {
		installDenied()
	} else if mode == "synthetic" {
		installSynthetic()
	} else if mode != "live" {
		result.Error = "unknown mode " + mode
		return result
	}

	progress("host")
	host, err := audiohost.NewHostJSWithOptions(audiohost.HostOptions{SampleRate: fixtureRate, Private: true})
	if err != nil {
		return fail(err)
	}
	defer func() { progress("host-close"); _ = host.Close(); progress("host-closed") }()
	progress("resume")
	if err := host.ResumeAndWait(); err != nil {
		return fail(err)
	}
	result.SampleRate = host.SampleRate()

	var stateMu sync.Mutex
	recordState := func(state audiohost.InputState) {
		stateMu.Lock()
		result.States = append(result.States, string(state))
		stateMu.Unlock()
	}

	ctx := context.Background()
	progress("enumerate")
	devices, err := host.EnumerateInputs(ctx)
	if err != nil && mode != "denied" {
		return fail(err)
	}
	result.Devices = len(devices)
	if len(devices) > 0 {
		result.DeviceID = devices[0].DeviceID
	}

	deviceID := ""
	if len(devices) > 0 {
		deviceID = devices[0].DeviceID
	}
	if mode == "live" {
		deviceID = ""
	}
	progress("open")
	input, err := host.OpenInput(ctx, audiohost.InputOptions{
		DeviceID: deviceID,
		Channels: 1,
		Raw:      true,
		OnState:  recordState,
	})
	if mode == "denied" {
		var inputErr *audiohost.InputError
		if errors.As(err, &inputErr) {
			result.DeniedCode = string(inputErr.Code)
		} else if err != nil {
			result.DeniedCode = err.Error()
		}
		return result
	}
	if err != nil {
		return fail(err)
	}
	settings := input.Settings()
	result.SettingsChannels = settings.ChannelCount
	result.SettingsRate = settings.SampleRate
	if mode == "synthetic" && result.DeviceID == "" {
		result.DeviceID = settings.DeviceID
	}

	progress("module")
	if err := host.AddWorkletModule("/processor.js"); err != nil {
		return fail(err)
	}
	result.ProcessorLoaded = true

	col := &collector{}
	active := col
	var colMu sync.Mutex
	input.OnChunk(func(chunk audiohost.Chunk) {
		colMu.Lock()
		c := active
		colMu.Unlock()
		c.onChunk(chunk)
	})

	recordMessage := func(v js.Value) {
		stateMu.Lock()
		kind := ""
		if v.Get("t").Type() == js.TypeString {
			kind = v.Get("t").String()
		}
		result.Messages = append(result.Messages, kind)
		if kind == "e" || kind == "f" || kind == "x" {
			result.FaultSeen = true
			detail := v.Get("e").String()
			if detail == "" || detail == "undefined" {
				detail = v.Get("a").String()
			}
			result.Fault = kind + ": " + detail
		}
		stateMu.Unlock()
	}

	// A zero-input node must refuse ConnectInput.
	delivered := result.SettingsChannels
	if delivered == 0 {
		delivered = 1
	}
	zeroNode, err := host.NewWorklet(worklet.ProcessorName, workletOptions(0, delivered))
	if err != nil {
		return fail(err)
	}
	if err := zeroNode.ConnectInput(input); err != nil {
		result.ZeroInputRejected = true
	}
	_ = zeroNode.Close()

	progress("node")
	node, err := host.NewWorklet(worklet.ProcessorName, workletOptions(1, delivered))
	if err != nil {
		return fail(err)
	}
	node.OnMessage(recordMessage)
	result.ConnectInputOK = node.ConnectInput(input) == nil
	node.Connect(host.Destination())

	// Fault delivery: an image load on a capture-only node is refused by the
	// real processor and reported back on the node's port.
	if err := node.PostMessage(map[string]any{"t": "i", "r": "fixture-fault"}); err == nil {
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			stateMu.Lock()
			seen := result.FaultSeen
			stateMu.Unlock()
			if seen {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
	}

	result.InvalidBeginRejected = input.Begin(audiohost.Start{
		LeadFrames: 128,
		FreeRun:    true,
		Clicks:     []audiohost.Click{{Frame: -256, Amplitude: 0.5, PulseFrames: 16}},
	}) != nil

	synthetic := mode == "synthetic"
	progress("session1")
	result.Sessions = append(result.Sessions, runSession(input, active, synthetic))

	// GC pressure between sessions: the rearm must still deliver a clean,
	// contiguous, exact tap.
	for i := 0; i < 5; i++ {
		churn := make([]byte, 4<<20)
		for j := range churn {
			churn[j] = byte(j)
		}
		runtime.GC()
		_ = churn
	}
	second := &collector{}
	colMu.Lock()
	active = second
	colMu.Unlock()
	result.Sessions = append(result.Sessions, runSession(input, second, synthetic))

	progress("closing")
	result.CloseInputOK = input.Close() == nil
	result.FinalState = string(input.State())
	result.CloseNodeOK = node.Close() == nil
	result.SecondCloseOK = input.Close() == nil && node.Close() == nil
	return result
}

func workletOptions(inputs, channels int) audiohost.WorkletOptions {
	return audiohost.WorkletOptions{
		NumberOfInputs:        inputs,
		NumberOfOutputs:       1,
		ChannelCount:          channels,
		ChannelCountMode:      "explicit",
		ChannelInterpretation: "discrete",
		OutputChannelCount:    []int{channels},
	}
}

func jsString(v js.Value) string {
	if v.Type() == js.TypeString {
		return v.String()
	}
	return ""
}

func main() {
	search := jsString(js.Global().Get("location").Get("search"))
	mode := "synthetic"
	for _, part := range strings.Split(strings.TrimPrefix(search, "?"), "&") {
		if strings.HasPrefix(part, "mode=") {
			mode = strings.TrimPrefix(part, "mode=")
		}
	}
	go func() {
		defer func() {
			if r := recover(); r != nil {
				js.Global().Set("__audioPanic", fmt.Sprintf("%v", r))
				progress("panic")
			}
		}()
		progress("run-start")
		result := run(mode)
		progress("resolving")
		raw, err := json.Marshal(result)
		if err != nil {
			raw = []byte(`{"error":"marshal result"}`)
		}
		resolve := js.Global().Get("__audioResolve")
		resolve.Invoke(string(raw))
	}()
	select {}
}
