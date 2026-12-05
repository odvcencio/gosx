package tile2d

import (
	"slices"
	"testing"
)

type zev struct {
	ev ZoneEvent
	id int
}

func TestZonesEnterStayExit(t *testing.T) {
	var zs Zones
	zs.Add(Zone{ID: 1, Box: Box{10, 0, 10, 10}})
	zs.Add(Zone{ID: 2, Box: Box{15, 0, 10, 10}})
	var tc Toucher
	var got []zev
	fn := func(ev ZoneEvent, z *Zone) { got = append(got, zev{ev, z.ID}) }
	steps := []struct {
		body Box
		want []zev
	}{
		{Box{0, 0, 4, 4}, nil},
		{Box{8, 0, 4, 4}, []zev{{ZoneEnter, 1}}},
		{Box{9, 0, 4, 4}, []zev{{ZoneStay, 1}}},
		{Box{14, 0, 4, 4}, []zev{{ZoneStay, 1}, {ZoneEnter, 2}}}, // list order
		{Box{30, 0, 4, 4}, []zev{{ZoneExit, 1}, {ZoneExit, 2}}},
		{Box{30, 0, 4, 4}, nil},
		{Box{20, 0, 4, 4}, []zev{{ZoneEnter, 2}}},
	}
	for i, s := range steps {
		got = got[:0]
		zs.Update(&tc, s.body, fn)
		if !slices.Equal(got, s.want) {
			t.Fatalf("step %d: %v want %v", i, got, s.want)
		}
	}
}

func TestZonePadOnceDisabled(t *testing.T) {
	var zs Zones
	pick := zs.Add(Zone{ID: 1, Box: Box{10, 0, 4, 4}, Pad: 3, Once: true})
	area := zs.Add(Zone{ID: 2, Box: Box{0, 0, 100, 100}})
	var tc Toucher
	var got []zev
	fn := func(ev ZoneEvent, z *Zone) { got = append(got, zev{ev, z.ID}) }
	zs.Update(&tc, Box{4, 0, 4, 4}, fn) // the pickup grown by 3 starts at x=7; the body spans 4..8
	if !slices.Equal(got, []zev{{ZoneEnter, 1}, {ZoneEnter, 2}}) || !pick.Taken {
		t.Fatalf("pad: %v taken=%v", got, pick.Taken)
	}
	got = got[:0]
	zs.Update(&tc, Box{10, 0, 4, 4}, fn)
	if !slices.Equal(got, []zev{{ZoneStay, 2}}) {
		t.Fatalf("a Once zone fires one time: %v", got)
	}
	zs.Reset()
	got = got[:0]
	zs.Update(&tc, Box{10, 0, 4, 4}, fn)
	if !slices.Equal(got, []zev{{ZoneEnter, 1}, {ZoneStay, 2}}) {
		t.Fatalf("after Reset: %v", got)
	}
	area.Disabled = true
	got = got[:0]
	zs.Update(&tc, Box{10, 0, 4, 4}, fn)
	if !slices.Equal(got, []zev{{ZoneExit, 2}}) {
		t.Fatalf("disabling reports Exit: %v", got)
	}
	tc.Clear()
	if tc.Inside(1) {
		t.Fatal("Clear")
	}
}

func TestZonesTwoBodiesAndManyZones(t *testing.T) {
	var zs Zones
	for i := 0; i < 130; i++ { // more than two bitset words
		zs.Add(Zone{ID: i, Box: Box{i * 10, 0, 10, 10}})
	}
	var a, b Toucher
	count := map[int]int{}
	fn := func(ev ZoneEvent, z *Zone) {
		if ev == ZoneEnter {
			count[z.ID]++
		}
	}
	zs.Update(&a, Box{1290, 0, 5, 5}, fn)
	zs.Update(&b, Box{1290, 0, 5, 5}, fn)
	if count[129] != 2 || !a.Inside(129) || !b.Inside(129) || a.Inside(-1) || a.Inside(1000) {
		t.Fatalf("count=%v", count)
	}
}
