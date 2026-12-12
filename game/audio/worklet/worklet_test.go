package worklet

import (
	"encoding/json"
	"reflect"
	"testing"
)

func TestBackendValidation(t *testing.T) {
	valid := Backend{MaxFrames: 64, Channels: 1, CommandBytes: 4, MessageBytes: 4, MessageCapacity: 8}
	if _, err := valid.Options(); err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*Backend){
		func(b *Backend) { b.Channels = 0 },
		func(b *Backend) { b.MaxFrames = 4097 },
		func(b *Backend) { b.CommandBytes = 0 },
		func(b *Backend) { b.MessageCapacity = -1 },
		func(b *Backend) { b.FaultOpcode = 7; b.FaultArgumentOffset = 3 },
		func(b *Backend) { b.OpcodeCapabilities = []OpcodeCapability{{Opcode: 9, Mask: 1}} },
		func(b *Backend) { b.Transport = &Transport{Play: 1, Stop: 2, Seek: 3, TicksPerBeat: 1, TicksPerBar: 4} },
	} {
		b := valid
		change(&b)
		if _, err := b.Options(); err == nil {
			t.Fatalf("accepted invalid backend %+v", b)
		}
	}
	if err := valid.ValidateImage(ImageInfo{RequiredCapabilities: 1}); err == nil {
		t.Fatal("accepted unsupported image capability")
	}
}

func TestImageInfoOptionsCarryNeeds(t *testing.T) {
	info := ImageInfo{TempoMilli: 120000, RequiredCapabilities: 1 << 24, Needs: []SampleNeed{{ID: 0xab, Rate: 48000, Frames: 100, Stereo: true}}}
	got := info.Options()
	need := got["needs"].([]any)[0].(map[string]any)
	if got["tempoMilli"] != 120000 || got["requiredCapabilities"] != float64(1<<24) || need["id"] != "00000000000000ab" || need["frames"] != 100 || need["stereo"] != true {
		t.Fatalf("options = %+v", got)
	}
	b := Backend{MaxFrames: 64, Channels: 1, CommandBytes: 4, MessageBytes: 4, MessageCapacity: 8, SupportedCapabilities: 1 << 24}
	if err := b.ValidateImage(info); err == nil {
		t.Fatal("an image with needs was accepted by a backend with no sample pool")
	}
	b.SamplePool = true
	if err := b.ValidateImage(info); err != nil {
		t.Fatal(err)
	}
	info.Needs[0].Frames = 0
	if err := b.ValidateImage(info); err == nil {
		t.Fatal("an empty recording was accepted")
	}
}

func legacyTransportBackend() Backend {
	return Backend{
		MaxFrames: 128, Channels: 2, CommandBytes: 24, MessageBytes: 16, MessageCapacity: 512,
		Transport: &Transport{
			Play: 1, Stop: 2, Seek: 3, Target: 255,
			TicksPerBeat: 960, TicksPerBar: 3840,
			SeekBarOffset: 4, SeekTickOffset: 8, BoundaryTickOffset: 16,
			QuantizedOpcodes: []uint8{9, 10},
		},
	}
}

func exportTransportBackend() Backend {
	b := legacyTransportBackend()
	tr := *b.Transport
	tr.Clock = "exports-v1"
	tr.SeekUnit = 3840
	tr.TicksPerBar = 0
	tr.BarMatch = &CommandMatch{Offset: 4, Value: 2}
	b.Transport = &tr
	return b
}

func transportOptions(t *testing.T, b Backend) map[string]any {
	t.Helper()
	opts, err := b.Options()
	if err != nil {
		t.Fatal(err)
	}
	tr, ok := opts["transport"].(map[string]any)
	if !ok {
		t.Fatalf("transport option = %T (%+v)", opts["transport"], opts)
	}
	return tr
}

func TestClockOptions(t *testing.T) {
	// Legacy mode: the new fields are omitted and the quantized opcodes are a
	// numeric array, not the base64 string encoding/json makes of []uint8.
	legacy := legacyTransportBackend()
	tr := transportOptions(t, legacy)
	for _, key := range []string{"clock", "seekUnit", "barMatch"} {
		if _, present := tr[key]; present {
			t.Errorf("legacy transport carries %q: %+v", key, tr)
		}
	}
	if got, want := tr["quantizedOpcodes"], []any{float64(9), float64(10)}; !reflect.DeepEqual(got, want) {
		t.Errorf("legacy quantizedOpcodes = %#v, want %#v", got, want)
	}
	if tr["ticksPerBar"] != float64(3840) {
		t.Errorf("legacy ticksPerBar = %#v, want 3840", tr["ticksPerBar"])
	}

	// Export mode carries the paired clock fields.
	exported := exportTransportBackend()
	tr = transportOptions(t, exported)
	if tr["clock"] != "exports-v1" || tr["seekUnit"] != float64(3840) || tr["ticksPerBar"] != float64(0) {
		t.Errorf("export transport = %+v", tr)
	}
	if match, ok := tr["barMatch"].(map[string]any); !ok || match["offset"] != float64(4) || match["value"] != float64(2) {
		t.Errorf("export barMatch = %#v", tr["barMatch"])
	}
	if got, want := tr["quantizedOpcodes"], []any{float64(9), float64(10)}; !reflect.DeepEqual(got, want) {
		t.Errorf("export quantizedOpcodes = %#v, want %#v", got, want)
	}

	// Both modes round-trip through Options JSON back into a Backend.
	for name, b := range map[string]Backend{"legacy": legacy, "exports": exported} {
		opts, err := b.Options()
		if err != nil {
			t.Fatal(err)
		}
		raw, err := json.Marshal(opts)
		if err != nil {
			t.Fatal(err)
		}
		var back Backend
		if err := json.Unmarshal(raw, &back); err != nil {
			t.Fatalf("%s: decode options: %v", name, err)
		}
		if err := back.Validate(); err != nil {
			t.Fatalf("%s: decoded backend invalid: %v", name, err)
		}
		if back.Transport == nil || !reflect.DeepEqual(back.Transport.QuantizedOpcodes, []uint8{9, 10}) {
			t.Fatalf("%s: decoded quantizedOpcodes = %+v", name, back.Transport)
		}
		if back.Transport.Clock != b.Transport.Clock || back.Transport.SeekUnit != b.Transport.SeekUnit {
			t.Fatalf("%s: decoded clock/unit = %q/%d", name, back.Transport.Clock, back.Transport.SeekUnit)
		}
	}

	// A descriptor written by old Go code carries quantizedOpcodes as the
	// base64 string "CQo="; Go still decodes it into []uint8.
	var old Backend
	oldJSON := `{"maxFrames":128,"channels":2,"commandBytes":24,"messageBytes":16,"messageCapacity":512,` +
		`"supportedCapabilities":0,"transport":{"play":1,"stop":2,"seek":3,"target":255,` +
		`"ticksPerBeat":960,"ticksPerBar":3840,"seekBarOffset":4,"seekTickOffset":8,` +
		`"boundaryTickOffset":16,"quantizedOpcodes":"CQo="}}`
	if err := json.Unmarshal([]byte(oldJSON), &old); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(old.Transport.QuantizedOpcodes, []uint8{9, 10}) {
		t.Fatalf("old descriptor quantizedOpcodes = %v", old.Transport.QuantizedOpcodes)
	}
	if got := transportOptions(t, old)["quantizedOpcodes"]; !reflect.DeepEqual(got, []any{float64(9), float64(10)}) {
		t.Fatalf("old descriptor options quantizedOpcodes = %#v", got)
	}

	rejects := []struct {
		name   string
		mutate func(b *Backend)
	}{
		{"unknown clock", func(b *Backend) {
			b.Transport.Clock = "exports-v2"
			b.Transport.SeekUnit = 3840
			b.Transport.TicksPerBar = 0
		}},
		{"export clock without seek unit", func(b *Backend) {
			b.Transport.Clock = "exports-v1"
			b.Transport.SeekUnit = 0
			b.Transport.TicksPerBar = 0
		}},
		{"seek unit without export clock", func(b *Backend) { b.Transport.Clock = ""; b.Transport.TicksPerBar = 3840 }},
		{"export clock with fixed bar length", func(b *Backend) { b.Transport.TicksPerBar = 3840 }},
		{"legacy clock without fixed bar length", func(b *Backend) { b.Transport.Clock = ""; b.Transport.SeekUnit = 0; b.Transport.BarMatch = nil }},
		{"bar match in legacy mode", func(b *Backend) { b.Transport.Clock = ""; b.Transport.SeekUnit = 0; b.Transport.TicksPerBar = 3840 }},
		{"bar match past command", func(b *Backend) { b.Transport.BarMatch.Offset = 21 }},
		{"bar match before command fields", func(b *Backend) { b.Transport.BarMatch.Offset = 1 }},
		{"bar match over boundary tick", func(b *Backend) { b.Transport.BarMatch.Offset = 16 }},
		{"seek fields overlap", func(b *Backend) { b.Transport.SeekTickOffset = b.Transport.SeekBarOffset }},
		{"seek field over boundary tick", func(b *Backend) { b.Transport.BoundaryTickOffset = 8 }},
		{"seek field past command", func(b *Backend) { b.Transport.SeekBarOffset = 21 }},
		{"duplicate quantized opcode", func(b *Backend) { b.Transport.QuantizedOpcodes = []uint8{9, 9} }},
		{"quantized transport opcode", func(b *Backend) { b.Transport.QuantizedOpcodes = []uint8{9, b.Transport.Play} }},
	}
	for _, tc := range rejects {
		b := exportTransportBackend()
		tc.mutate(&b)
		if _, err := b.Options(); err == nil {
			t.Errorf("%s: accepted %+v", tc.name, b.Transport)
		}
	}
	// The legacy-only rejects above also fail on a legacy backend.
	b := legacyTransportBackend()
	b.Transport.SeekUnit = 3840
	if _, err := b.Options(); err == nil {
		t.Error("seek unit without export clock accepted on legacy backend")
	}
}
