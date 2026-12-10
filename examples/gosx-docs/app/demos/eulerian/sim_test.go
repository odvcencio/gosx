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
)

func TestDyeFramesComeFromProjectedFlow(t *testing.T) {
	s := startRecording()
	initial := s.latest.Load()
	if initial.Count == 0 {
		t.Fatal("initial plume is empty")
	}
	var moved bool
	for range 45 {
		stats, err := s.step()
		if err != nil || !stats.Converged || stats.After > 2e-4 {
			t.Fatalf("step %d: %+v %v", s.tick, stats, err)
		}
		moved = moved || stats.Before > .01
	}
	s.publishFrame(nil)
	frame := s.latest.Load()
	if !moved || frame.Count < 50 || frame.Count > maxPoints ||
		len(frame.Positions) != 3*frame.Count || slices.Equal(frame.Positions, initial.Positions) {
		t.Fatalf("dye frame did not reflect the bounded evolving flow: count=%d moved=%v", frame.Count, moved)
	}
	density := s.grid.DensityField()
	for z := baffleLow[2]; z < baffleHigh[2]; z++ {
		for y := baffleLow[1]; y < baffleHigh[1]; y++ {
			for x := baffleLow[0]; x < baffleHigh[0]; x++ {
				if v := density.Data[(z*cellsY+y)*cellsX+x]; v != 0 {
					t.Fatalf("solid baffle cell received dye: %g", v)
				}
			}
		}
	}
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
	for {
		var frame hub.Message
		if err := conn.ReadJSON(&frame); err != nil {
			t.Fatal(err)
		}
		if frame.Event != dyeEvent {
			continue
		}
		var packed packedDyeFrame
		if err := json.Unmarshal(frame.Data, &packed); err != nil {
			t.Fatal(err)
		}
		size := len(packed.Points16)
		if size == 0 || size%7 != 0 || size > maxPoints*7 || packed.Points16[6] == 0 {
			t.Fatalf("invalid packed dye frame: %d bytes", size)
		}
		return
	}
}

func TestDyeMaterialPreservesWebGLFallback(t *testing.T) {
	material := dyeMaterial()
	if material == nil || material.VertexWGSL == "" || material.FragmentWGSL == "" ||
		material.VertexGLSL != "" || material.FragmentGLSL != "" {
		t.Fatal("want an authored WebGPU density shader with builtin WebGL fallback")
	}
}
