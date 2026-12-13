package bridge

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"go/parser"
	"go/token"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"m31labs.dev/gosx/client/vm"
	rootengine "m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/island/program"
)

func TestGSXRFileDoesNotImportJSON(t *testing.T) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "gsxr.go", nil, parser.ImportsOnly)
	if err != nil {
		t.Fatalf("parse gsxr.go: %v", err)
	}
	for _, imp := range file.Imports {
		path := strings.Trim(imp.Path.Value, `"`)
		if path == "encoding/json" {
			t.Fatal("client/bridge/gsxr.go must remain strictly zero-JSON")
		}
	}
}

func TestGSXRValueBinaryRoundTrip(t *testing.T) {
	cases := []struct {
		name string
		val  vm.Value
	}{
		{"null", vm.ZeroValue(program.TypeAny)},
		{"false", vm.BoolVal(false)},
		{"true", vm.BoolVal(true)},
		{"int", vm.Int64Val(-42)},
		{"wide_pos", vm.Int64Val((1 << 60) + 12345)},
		{"wide_neg", vm.Int64Val(-(1 << 59) - 99)},
		{"float", vm.FloatVal(3.141592653589793)},
		{"string", vm.StringVal("hello-gsxr-⚡")},
		{"array", vm.ArrayVal([]vm.Value{vm.IntVal(1), vm.StringVal("two"), vm.BoolVal(true)})},
		{"map", vm.ObjectVal(map[string]vm.Value{
			"hp":    vm.IntVal(100),
			"pos":   vm.ArrayVal([]vm.Value{vm.FloatVal(1.5), vm.FloatVal(-2.25)}),
			"alive": vm.BoolVal(true),
		})},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			enc, err := AppendValueBinary(nil, tc.val)
			if err != nil {
				t.Fatalf("AppendValueBinary: %v", err)
			}
			got, readLen, err := DecodeValueBinary(enc)
			if err != nil {
				t.Fatalf("DecodeValueBinary: %v", err)
			}
			if readLen != len(enc) {
				t.Fatalf("readLen=%d, want %d", readLen, len(enc))
			}
			if !vm.EqualJSON(got, tc.val) {
				t.Fatalf("round-trip mismatch: got %v, want %v", got, tc.val)
			}
		})
	}
}

func TestGSXRFrameEncodeDecodeAndBridgeApply(t *testing.T) {
	tbl := NewSignalTable()
	camID := tbl.Register("$gpu.camera")
	scoreID := tbl.Register("$hud.score")

	entries := []GSXREntry{
		{
			SignalID:   camID,
			Targets:    GSXRTargetGPU,
			Float32Vec: []float32{1.25, 2.5, -3.75, 1.0},
		},
		{
			SignalID: scoreID,
			Name:     "$hud.score",
			Targets:  GSXRTargetDOM,
			Value:    vm.Int64Val(9001),
		},
		{
			Name:    "$ui.banner",
			Targets: GSXRTargetAll,
			Value: vm.ObjectVal(map[string]vm.Value{
				"title": vm.StringVal("Wave Ready"),
				"wave":  vm.IntVal(1),
			}),
		},
	}

	raw, err := EncodeGSXRFrame(77, GSXRFrameFlagChangedOnly, entries)
	if err != nil {
		t.Fatalf("EncodeGSXRFrame: %v", err)
	}
	if string(raw[:4]) != "GSXR" {
		t.Fatalf("magic = %q, want GSXR", string(raw[:4]))
	}

	decoded, err := DecodeGSXRFrame(raw, tbl)
	if err != nil {
		t.Fatalf("DecodeGSXRFrame: %v", err)
	}
	if decoded.Sequence != 77 || decoded.Flags != GSXRFrameFlagChangedOnly || len(decoded.Entries) != 3 {
		t.Fatalf("unexpected decoded frame header: %+v", decoded)
	}
	if decoded.Entries[0].Name != "$gpu.camera" || !reflect.DeepEqual(decoded.Entries[0].Float32Vec, []float32{1.25, 2.5, -3.75, 1.0}) {
		t.Fatalf("entry 0 mismatch: %+v", decoded.Entries[0])
	}

	// Apply into Bridge and verify reactive updates + EncodeSharedSignalsGSXR round-trip.
	b := New()
	var notified []SignalUpdate
	b.SetSharedSignalBatchCallback(func(updates []SignalUpdate) {
		notified = append(notified, updates...)
	})
	if err := b.ApplyGSXRFrame(raw, tbl); err != nil {
		t.Fatalf("ApplyGSXRFrame: %v", err)
	}
	if len(notified) != 3 {
		t.Fatalf("expected 3 batch updates, got %d (%+v)", len(notified), notified)
	}
	scoreJSON, err := b.GetSharedSignalJSON("$hud.score")
	if err != nil || scoreJSON != "9001" {
		t.Fatalf("GetSharedSignalJSON($hud.score) = %q, err=%v", scoreJSON, err)
	}

	reencoded, err := b.EncodeSharedSignalsGSXR(78, []string{"$hud.score", "$ui.banner"}, tbl, GSXRTargetDOM)
	if err != nil {
		t.Fatalf("EncodeSharedSignalsGSXR: %v", err)
	}
	redecoded, err := DecodeGSXRFrame(reencoded, tbl)
	if err != nil {
		t.Fatalf("DecodeGSXRFrame reencoded: %v", err)
	}
	if redecoded.Sequence != 78 || len(redecoded.Entries) != 2 || redecoded.Entries[0].Value.Int64() != 9001 {
		t.Fatalf("unexpected redecoded frame: %+v", redecoded)
	}

	// Truncated frame must fail cleanly.
	if _, err := DecodeGSXRFrame(raw[:len(raw)-3], tbl); err == nil {
		t.Fatal("expected error on truncated GSXR frame")
	}
}

func TestGSXRSignalRingRoundTripWraparoundAndZeroAlloc(t *testing.T) {
	tbl := NewSignalTable()
	idBool := tbl.Register("$flag")
	idInt := tbl.Register("$tick")
	idF32 := tbl.Register("$dt")
	idF64 := tbl.Register("$clock")
	idVec := tbl.Register("$pose")
	idStr := tbl.Register("$status")

	ring, err := NewSignalRing(4, tbl)
	if err != nil {
		t.Fatalf("NewSignalRing: %v", err)
	}
	if string(ring.Bytes()[:4]) != "GSXR" {
		t.Fatalf("ring magic = %q", string(ring.Bytes()[:4]))
	}
	if binary.LittleEndian.Uint32(ring.Bytes()[4:8]) != GSXRRingVersion {
		t.Fatalf("ring version = %d, want %d", binary.LittleEndian.Uint32(ring.Bytes()[4:8]), GSXRRingVersion)
	}

	if !ring.PushBool(idBool, true, GSXRTargetDOM) {
		t.Fatal("PushBool failed")
	}
	if !ring.PushInt64(idInt, -99999999999, GSXRTargetAll) {
		t.Fatal("PushInt64 failed")
	}
	if !ring.PushFloat32(idF32, 0.016, GSXRTargetGPU) {
		t.Fatal("PushFloat32 failed")
	}
	if !ring.PushFloat64(idF64, 1234.5678, GSXRTargetAll) {
		t.Fatal("PushFloat64 failed")
	}
	// Ring capacity 4 is now full; 5th push drops and increments Dropped.
	if ring.PushString(idStr, "drop-me", GSXRTargetDOM) {
		t.Fatal("expected ring full on 5th push")
	}
	if ring.Ring().Dropped() != 1 {
		t.Fatalf("Dropped = %d, want 1", ring.Ring().Dropped())
	}

	b := New()
	drained, err := ring.DrainToBridge(b)
	if err != nil || drained != 4 {
		t.Fatalf("DrainToBridge = %d, err=%v", drained, err)
	}
	if got, _ := b.GetSharedSignalJSON("$flag"); got != "true" {
		t.Fatalf("$flag = %s, want true", got)
	}
	if got, _ := b.GetSharedSignalJSON("$tick"); got != "-99999999999" {
		t.Fatalf("$tick = %s, want -99999999999", got)
	}

	// Wraparound push of Vec32 + String.
	vec := []float32{1, 2, 3, 4}
	if !ring.PushVec32(idVec, vec, GSXRTargetGPU) {
		t.Fatal("PushVec32 failed")
	}
	if !ring.PushString(idStr, "ready-🚀", GSXRTargetDOM) {
		t.Fatal("PushString failed")
	}
	var recs []SignalRingRecord
	ring.Drain(func(r *SignalRingRecord) bool {
		recs = append(recs, *r)
		return true
	})
	if len(recs) != 2 || recs[0].Op != GSXROpSetVec32 || recs[0].Count != 4 || recs[0].Floats[3] != 4 {
		t.Fatalf("unexpected vec record: %+v", recs)
	}
	if recs[1].Op != GSXROpSetString || recs[1].Text != "ready-🚀" {
		t.Fatalf("unexpected string record: %+v", recs[1])
	}

	// Zero-allocation assertion on high-frequency scalar/vec push+pop.
	var dst SignalRingRecord
	allocs := testing.AllocsPerRun(100, func() {
		if !ring.PushVec32(idVec, vec, GSXRTargetGPU) {
			t.Fatal("PushVec32 alloc test failed")
		}
		if !ring.Pop(&dst) {
			t.Fatal("Pop alloc test failed")
		}
	})
	if allocs != 0 {
		t.Fatalf("expected 0 allocs for PushVec32+Pop, got %v", allocs)
	}
}

func TestGSXRCrossLanguageGoAndJSRoundTrip(t *testing.T) {
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not available in PATH")
	}

	tbl := NewSignalTable()
	idPose := tbl.Register("$gpu.pose")
	_ = tbl.Register("$hud.hp")

	frameBytes, err := EncodeGSXRFrame(99, 0, []GSXREntry{
		{SignalID: idPose, Name: "$gpu.pose", Targets: GSXRTargetGPU, Float32Vec: []float32{10.5, -2.25, 3.0}},
		{Name: "$hud.hp", Targets: GSXRTargetDOM, Value: vm.Int64Val(85)},
		{Name: "$hud.meta", Targets: GSXRTargetAll, Value: vm.ObjectVal(map[string]vm.Value{
			"name":  vm.StringVal("go-to-js"),
			"alive": vm.BoolVal(true),
		})},
	})
	if err != nil {
		t.Fatalf("EncodeGSXRFrame: %v", err)
	}

	ring, err := NewSignalRing(8, tbl)
	if err != nil {
		t.Fatalf("NewSignalRing: %v", err)
	}
	ring.PushVec32(idPose, []float32{7, 8, 9}, GSXRTargetGPU)
	ring.PushInt64(tbl.Register("$hud.hp"), 120, GSXRTargetDOM)

	gsxrTS, err := filepath.Abs(filepath.Join("..", "runtime", "host", "gsxr.ts"))
	if err != nil {
		t.Fatal(err)
	}

	script := `
const fs = require("node:fs");
const vm = require("node:vm");
const { stripTypeScriptTypes } = require("node:module");
const src = fs.readFileSync(process.argv[1], "utf8");
const frameHex = process.argv[2];
const ringHex = process.argv[3];
const ctx = { console, Uint8Array, Float32Array, Uint32Array, DataView, ArrayBuffer, Map, Set, TextEncoder, TextDecoder, Math, Number, Object, Array, String, Error };
ctx.globalThis = ctx;
ctx.window = ctx;
vm.createContext(ctx);
vm.runInContext(stripTypeScriptTypes(src), ctx);

const gsxr = ctx.window.__gosx.gsxr;
const gpuOut = new Float32Array(3);
const domSeen = [];
gsxr.bindGPUSink("$gpu.pose", gpuOut);
gsxr.table.registerID(1, "$gpu.pose");
gsxr.table.registerID(2, "$hud.hp");
ctx.window.__gosx.sharedSignals = {
  values: new Map(),
  subscribers: new Map([["$hud.hp", new Map([["s1", (v) => domSeen.push(v)]])]]),
  nextID: 1,
};

const frameBuf = Uint8Array.from(Buffer.from(frameHex, "hex"));
const applied = gsxr.applyBytes(frameBuf);
if (applied !== 3) throw new Error("applied=" + applied);
if (gpuOut[0] !== 10.5 || gpuOut[1] !== -2.25 || gpuOut[2] !== 3.0) throw new Error("gpuOut=" + Array.from(gpuOut));
if (domSeen[0] !== 85) throw new Error("domSeen=" + JSON.stringify(domSeen));
const meta = ctx.window.__gosx.sharedSignals.values.get("$hud.meta");
if (!meta || meta.name !== "go-to-js" || meta.alive !== true) throw new Error("meta mismatch");

const ringBuf = Uint8Array.from(Buffer.from(ringHex, "hex"));
const ringApplied = gsxr.applyBytes(ringBuf);
if (ringApplied !== 2) throw new Error("ringApplied=" + ringApplied);
if (gpuOut[0] !== 7 || gpuOut[1] !== 8 || gpuOut[2] !== 9) throw new Error("ring gpuOut=" + Array.from(gpuOut));
if (domSeen[1] !== 120) throw new Error("ring domSeen=" + JSON.stringify(domSeen));

// Encode a response frame in JS and print hex for Go to decode!
const reply = gsxr.encodeFrame([
  { id: 1, name: "$gpu.pose", targets: gsxr.TARGET_GPU, float32Vec: new Float32Array([4.5, 5.5, 6.5]) },
  { name: "$hud.hp", targets: gsxr.TARGET_DOM, value: 99 },
  { name: "$hud.tag", targets: gsxr.TARGET_ALL, value: "js-to-go" },
], { sequence: 100 });
process.stdout.write(Buffer.from(reply).toString("hex"));
`
	cmd := exec.Command(nodePath, "-e", script, gsxrTS, hex.EncodeToString(frameBytes), hex.EncodeToString(ring.Bytes()))
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("node round-trip failed: %v\nstderr: %s", err, stderr.String())
	}

	replyBytes, err := hex.DecodeString(strings.TrimSpace(stdout.String()))
	if err != nil {
		t.Fatalf("decode node hex: %v", err)
	}
	b := New()
	if err := b.ApplyGSXRFrame(replyBytes, tbl); err != nil {
		t.Fatalf("Go ApplyGSXRFrame from JS bytes: %v", err)
	}
	if got, _ := b.GetSharedSignalJSON("$hud.hp"); got != "99" {
		t.Fatalf("JS->Go $hud.hp = %s, want 99", got)
	}
	if got, _ := b.GetSharedSignalJSON("$hud.tag"); got != `"js-to-go"` {
		t.Fatalf("JS->Go $hud.tag = %s, want \"js-to-go\"", got)
	}
	if got, _ := b.GetSharedSignalJSON("$gpu.pose"); got != "[4.5,5.5,6.5]" {
		t.Fatalf("JS->Go $gpu.pose = %s, want [4.5,5.5,6.5]", got)
	}
}

// TestApplyGSXRFrameChangedOnlyRestoredValue verifies that a later entry
// restoring the pre-frame value wins over an earlier staged change.
func TestApplyGSXRFrameChangedOnlyRestoredValue(t *testing.T) {
	tbl := NewSignalTable()
	id := tbl.Register("x")
	b := New()
	raw, err := EncodeGSXRFrame(1, GSXRFrameFlagChangedOnly, []GSXREntry{
		{SignalID: id, Name: "x", Targets: GSXRTargetAll, Value: vm.Int64Val(1)},
		{SignalID: id, Name: "x", Targets: GSXRTargetAll, Value: vm.Int64Val(0)},
	})
	if err != nil {
		t.Fatalf("EncodeGSXRFrame: %v", err)
	}
	notified := 0
	b.SetSharedSignalBatchCallback(func(updates []SignalUpdate) { notified += len(updates) })
	// Seed x=0 without counting the seed as a frame notification.
	if err := b.ApplyGSXRFrame(mustEncodeGSXRFrame(t, GSXRFrameFlagChangedOnly, []GSXREntry{
		{SignalID: id, Name: "x", Targets: GSXRTargetAll, Value: vm.Int64Val(0)},
	}), tbl); err != nil {
		t.Fatalf("seed ApplyGSXRFrame: %v", err)
	}
	base := notified
	if err := b.ApplyGSXRFrame(raw, tbl); err != nil {
		t.Fatalf("ApplyGSXRFrame: %v", err)
	}
	if got, _ := b.GetSharedSignalJSON("x"); got != "0" {
		t.Fatalf("x = %s, want 0", got)
	}
	if notified != base {
		t.Fatalf("restored value notified %d updates, want none", notified-base)
	}
}

func mustEncodeGSXRFrame(t *testing.T, flags uint32, entries []GSXREntry) []byte {
	t.Helper()
	raw, err := EncodeGSXRFrame(0, flags, entries)
	if err != nil {
		t.Fatalf("EncodeGSXRFrame: %v", err)
	}
	return raw
}

// TestDrainToBridgeUnknownSignalPreservesQueue verifies that an unknown
// signal id fails the whole batch atomically: nothing is consumed or
// applied, and registering the id makes a retry deliver both records.
func TestDrainToBridgeUnknownSignalPreservesQueue(t *testing.T) {
	tbl := NewSignalTable()
	idKnown := tbl.Register("known")
	ring, err := NewSignalRing(4, tbl)
	if err != nil {
		t.Fatalf("NewSignalRing: %v", err)
	}
	if !ring.PushInt64(idKnown, 7, GSXRTargetAll) {
		t.Fatal("PushInt64 known failed")
	}
	if !ring.PushInt64(999, 8, GSXRTargetAll) {
		t.Fatal("PushInt64 unknown failed")
	}
	b := New()
	count, err := ring.DrainToBridge(b)
	if err == nil {
		t.Fatal("DrainToBridge with unknown signal: expected error, got nil")
	}
	if count != 0 {
		t.Fatalf("failed DrainToBridge count = %d, want 0", count)
	}
	if got, _ := b.GetSharedSignalJSON("known"); got == "7" {
		t.Fatalf("known signal applied despite failed batch: %s", got)
	}
	if err := tbl.RegisterID(999, "late"); err != nil {
		t.Fatalf("RegisterID: %v", err)
	}
	count, err = ring.DrainToBridge(b)
	if err != nil || count != 2 {
		t.Fatalf("retry DrainToBridge = %d, err=%v, want 2, nil", count, err)
	}
	if got, _ := b.GetSharedSignalJSON("known"); got != "7" {
		t.Fatalf("known = %s, want 7", got)
	}
	if got, _ := b.GetSharedSignalJSON("late"); got != "8" {
		t.Fatalf("late = %s, want 8", got)
	}
}

// TestPushVec32RejectsBeyondReaderCeiling verifies that a custom-stride
// ring rejects vectors the fixed reader destination would truncate, without
// advancing the head, while the maximum supported vector round-trips.
func TestPushVec32RejectsBeyondReaderCeiling(t *testing.T) {
	rawRing, err := rootengine.NewRing(4, 21)
	if err != nil {
		t.Fatalf("NewRing: %v", err)
	}
	tbl := NewSignalTable()
	id := tbl.Register("vec")
	ring, err := OpenSignalRing(rawRing.Bytes(), tbl)
	if err != nil {
		t.Fatalf("OpenSignalRing: %v", err)
	}
	big := make([]float32, GSXRMaxVecFloats+1)
	for i := range big {
		big[i] = float32(i)
	}
	if ring.PushVec32(id, big, GSXRTargetAll) {
		t.Fatal("PushVec32 accepted vector beyond shared ceiling")
	}
	var rec SignalRingRecord
	if ring.Pop(&rec) {
		t.Fatal("rejected PushVec32 advanced the ring")
	}
	max := make([]float32, GSXRMaxVecFloats)
	for i := range max {
		max[i] = float32(i) + 0.5
	}
	if !ring.PushVec32(id, max, GSXRTargetAll) {
		t.Fatal("PushVec32 rejected maximum supported vector")
	}
	if !ring.Pop(&rec) {
		t.Fatal("Pop failed")
	}
	if int(rec.Count) != GSXRMaxVecFloats || rec.Floats[GSXRMaxVecFloats-1] != max[GSXRMaxVecFloats-1] {
		t.Fatalf("round-trip mismatch: count=%d last=%v", rec.Count, rec.Floats[GSXRMaxVecFloats-1])
	}
}
