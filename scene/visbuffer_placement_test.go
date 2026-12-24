package scene

import (
	"encoding/json"
	"math"
	"reflect"
	"strings"
	"testing"
)

func TestVisBufferPlacementsTravelAsOneList(t *testing.T) {
	in := &VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", Placements: &VisBufferPlacements{
		{Position: Vector3{X: 1, Y: 2.5, Z: -3}},
		{Position: Vector3{X: 0.1}, Rotation: Euler{Y: 0.5}, Scale: 2},
	}}
	got, err := json.Marshal(in)
	if err != nil {
		t.Fatal(err)
	}
	const want = `{"enabled":true,"dagURL":"/rock.gsd","placements":[1,2.5,-3,0,0,0,1,0.1,0,0,0,0.5,0,2]}`
	if string(got) != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
	var back VisBufferConfig
	if err := json.Unmarshal(got, &back); err != nil {
		t.Fatal(err)
	}
	(*in.Placements)[0].Scale = 1
	if !reflect.DeepEqual(back, *in) {
		t.Fatalf("read back %+v", back)
	}
	if none, err := json.Marshal(VisBufferConfig{}); err != nil || string(none) != "{}" {
		t.Fatalf("an empty config is %s, %v", none, err)
	}
}

// A program that removes its last copy must not see one appear at the origin.
func TestVisBufferPlacementsKeepAnEmptyList(t *testing.T) {
	for _, list := range []VisBufferPlacements{nil, {}} {
		raw, err := json.Marshal(Props{VisBuffer: &VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", Placements: &list}})
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(raw), `"placements":[]`) {
			t.Errorf("%#v is sent as %s", list, raw)
		}
	}
	raw, err := json.Marshal(Props{VisBuffer: &VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd"}})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "placements") {
		t.Errorf("a config without a list is sent as %s", raw)
	}
}

func TestVisBufferPlacementsRefuseBadNumbers(t *testing.T) {
	for _, v := range []float64{math.NaN(), math.Inf(1), 1e300, -1} {
		if _, err := json.Marshal(VisBufferPlacements{{Scale: v}}); err == nil {
			t.Errorf("%v was written", v)
		}
	}
	var p VisBufferPlacements
	if err := json.Unmarshal([]byte("[1,2,3]"), &p); err == nil {
		t.Error("half a placement was read")
	}
}
