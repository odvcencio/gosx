//go:build !js || !wasm

package eulerian

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"m31labs.dev/gosx/hub"
	"m31labs.dev/gosx/scene/capability"
)

func TestDyeFramesComeFromProjectedFlow(t *testing.T) {
	s := startRecording()
	initial := s.dyeFrame().Density6
	if !slices.ContainsFunc(initial, func(v byte) bool { return v != 0 }) {
		t.Fatal("initial plume is empty")
	}
	var moved bool
	for range 160 {
		stats, err := s.step()
		if err != nil || !stats.Converged || stats.After > 2e-4 {
			t.Fatalf("step %d: %+v %v", s.tick, stats, err)
		}
		moved = moved || stats.Before > .01
	}
	frame := s.dyeFrame().Density6
	if !moved || slices.Equal(frame, initial) {
		t.Fatalf("dye frame did not reflect the evolving flow: size=%d moved=%v", len(frame), moved)
	}
	frame = unpackDye(t, frame)
	density := s.grid.DensityField()
	for index, value := range density.Data {
		start := index / 4 * 3
		packed := uint32(frame[start]) | uint32(frame[start+1])<<8 | uint32(frame[start+2])<<16
		if got, want := byte((packed>>(6*(index%4)))&63), quantizeDye(value); got != want {
			t.Fatalf("packed density at cell %d = %d, want %d", index, got, want)
		}
	}
	var left, right float32
	for y := range cellsY {
		for x := range cellsX {
			v := density.Data[y*cellsX+x]
			if cylinderCell(x, y) && v != 0 {
				t.Fatalf("solid cylinder received dye: %g at %d,%d", v, x, y)
			}
			if float64(y) > cylinderY+cylinderRadius+2 {
				if x < cylinderX {
					left = max(left, v)
				} else {
					right = max(right, v)
				}
			}
		}
	}
	if left < .015 || right < .015 {
		t.Fatalf("plume did not cross both sides of the cylinder: left=%g right=%g", left, right)
	}
}

func TestFlowSettingsChangeTheProjectedWake(t *testing.T) {
	baseline, experiment := NewFlow(), NewFlow()
	settings := Settings{Lift: 1.25, Crosswind: .9, Curl: 8}
	for range 100 {
		left, leftErr := baseline.Step(DefaultSettings())
		right, rightErr := experiment.Step(settings)
		if leftErr != nil || rightErr != nil || !left.Converged || !right.Converged {
			t.Fatalf("step %d: baseline %+v (%v), experiment %+v (%v)", baseline.tick, left, leftErr, right, rightErr)
		}
	}
	if slices.Equal(baseline.PackedDensity(), experiment.PackedDensity()) {
		t.Fatal("changing the inlet and curl strength produced the same wake")
	}
}

func unpackDye(t *testing.T, packed []byte) []byte {
	t.Helper()
	if len(packed) == denseFrameBytes {
		return packed
	}
	if len(packed) < dyeMaskBytes || len(packed) > denseFrameBytes {
		t.Fatalf("invalid density frame length %d", len(packed))
	}
	dense := make([]byte, denseFrameBytes)
	cursor := dyeMaskBytes
	for group := range groupsInFrame {
		if packed[group/8]&(1<<(group%8)) != 0 {
			if cursor+3 > len(packed) {
				t.Fatal("truncated active density group")
			}
			copy(dense[group*3:group*3+3], packed[cursor:cursor+3])
			cursor += 3
		}
	}
	if cursor != len(packed) {
		t.Fatal("density frame has trailing bytes")
	}
	return dense
}

func TestDyeStreamStartsOnConnection(t *testing.T) {
	server := httptest.NewServer(Hub)
	defer server.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"),
		http.Header{"Origin": {server.URL}})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := conn.SetReadDeadline(time.Now().Add(4 * time.Second)); err != nil {
		t.Fatal(err)
	}
	var first []byte
	for {
		var frame hub.Message
		if err := conn.ReadJSON(&frame); err != nil {
			t.Fatal(err)
		}
		if frame.Event != dyeEvent {
			continue
		}
		var packed dyeFrame
		if err := json.Unmarshal(frame.Data, &packed); err != nil {
			t.Fatal(err)
		}
		if !slices.ContainsFunc(unpackDye(t, packed.Density6), func(v byte) bool { return v != 0 }) {
			t.Fatalf("invalid packed dye frame: %d bytes", len(packed.Density6))
		}
		if first == nil {
			first = packed.Density6
		} else if !slices.Equal(first, packed.Density6) {
			return
		}
	}
}

func TestDyeMaterialCompilesForBothRenderers(t *testing.T) {
	material, err := dyeMaterial()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(material.FragmentWGSL, "textureLoad") ||
		!strings.Contains(material.FragmentGLSL, "texelFetch") || material.Uniforms["densityField"] != "gosx:data:eulerian-smoke" {
		t.Fatal("want both native density texture renderers")
	}
	caps := fluidScene(material).SceneIR().BackendCaps
	if !slices.Equal(caps.Capable, []capability.Backend{capability.BackendWebGPU, capability.BackendWebGL}) {
		t.Fatalf("smoke must not select an unshaded canvas: %+v", caps)
	}
}

func TestPublishScheduleUsesEveryOtherSimulationTick(t *testing.T) {
	var schedule publishSchedule
	start := time.Unix(0, 0)
	sends := 0
	for i := range tickHz {
		if schedule.due(start.Add(time.Duration(i) * (time.Second / tickHz))) {
			sends++
		}
	}
	if sends != 15 {
		t.Fatalf("publishes over %d ticks: got %d, want 15", tickHz, sends)
	}
}

func TestPublishScheduleLongStall(t *testing.T) {
	var schedule publishSchedule
	start := time.Unix(0, 0)
	if !schedule.due(start) {
		t.Fatal("initial completion should send")
	}
	if !schedule.due(start.Add(10 * time.Second)) {
		t.Fatal("completion after stall should send once")
	}
	if schedule.due(start.Add(10*time.Second + time.Millisecond)) {
		t.Fatal("missed deadlines must not burst")
	}
}

func TestPublishScheduleReset(t *testing.T) {
	var schedule publishSchedule
	start := time.Unix(0, 0)
	if !schedule.due(start) {
		t.Fatal("initial completion should send")
	}
	schedule.reset()
	if !schedule.due(start.Add(time.Millisecond)) {
		t.Fatal("next solve after reset should send")
	}
}

func TestPuffIsLocalAndRespectsSolids(t *testing.T) {
	flow := NewFlow()
	before := flow.PackedDensity()
	flow.Puff(.5, float32(cylinderY)/cellsY, 3, 3)
	if !slices.Equal(before, flow.PackedDensity()) {
		t.Fatal("dye entered the obstacle")
	}
	flow.Puff(.75, .75, 3, -2)
	if slices.Equal(before, flow.PackedDensity()) || flow.grid.FaceVelocity(0, [3]int{72, 102, 0}) < 2 {
		t.Fatal("stroke did not inject dye and horizontal momentum")
	}
	for i := range 90 {
		flow.Puff(float32(i%11)/10, float32(i%7)/6, 3, -3)
		stats, err := flow.Step(Settings{Lift: 1.25, Crosswind: .9, Curl: 8})
		if err != nil || !stats.Converged || stats.After > 2e-4 {
			t.Fatalf("step %d: %+v %v", i, stats, err)
		}
	}
}
