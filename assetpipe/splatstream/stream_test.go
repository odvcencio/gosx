package splatstream

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

func sample(x float32) Point {
	return Point{Position: [3]float32{x, 2, 3}, Scale: [3]float32{1, 2, 1}, Rotation: [4]float32{0, 0, 0, 1}, RGBA: [4]uint8{1, 2, 3, 4}, SH: [9]float32{1, -1}, Segment: 0x12345678}
}
func TestWriteWireAndManifest(t *testing.T) {
	var b bytes.Buffer
	m, err := Write(&b, []Point{sample(5)}, 8)
	if err != nil {
		t.Fatal(err)
	}
	if len(b.Bytes()) != 48 {
		t.Fatalf("record len %d", b.Len())
	}
	d := b.Bytes()
	if math.Float32frombits(binary.LittleEndian.Uint32(d)) != 5 || int8(d[27]) != 127 || string(d[28:32]) != "\x01\x02\x03\x04" || binary.LittleEndian.Uint32(d[32:36]) != 0x12345678 || int8(d[36]) != 127 || int8(d[37]) != -127 {
		t.Fatalf("wire %v", d)
	}
	if m.Count != 1 || len(m.Pages) != 1 || m.Pages[0].Offset != 0 || m.Pages[0].Count != 1 || m.Pages[0].SHScale != 1.0/127 {
		t.Fatalf("manifest %#v", m)
	}
	j, _ := json.Marshal(m)
	if !bytes.Contains(j, []byte(`"shScale"`)) || bytes.Contains(j, []byte(`"Min"`)) {
		t.Fatalf("json %s", j)
	}
}
func TestEmptyAndDeterministicHierarchy(t *testing.T) {
	m, e := Write(&bytes.Buffer{}, nil, 2)
	if e != nil || m.Version != 1 || m.Count != 0 || len(m.Pages) != 0 {
		t.Fatalf("empty %#v %v", m, e)
	}
	p := make([]Point, 20)
	for i := range p {
		p[i] = sample(float32(i))
	}
	var a, b bytes.Buffer
	ma, e := Write(&a, p, 2)
	if e != nil {
		t.Fatal(e)
	}
	mb, e := Write(&b, p, 2)
	if e != nil {
		t.Fatal(e)
	}
	if !bytes.Equal(a.Bytes(), b.Bytes()) {
		t.Fatal("binary output not deterministic")
	}
	ja, _ := json.Marshal(ma)
	jb, _ := json.Marshal(mb)
	if !bytes.Equal(ja, jb) {
		t.Fatal("manifest not deterministic")
	}
	if len(ma.Pages) < 3 || len(ma.Pages[0].Children) == 0 {
		t.Fatalf("no hierarchy: %#v", ma.Pages)
	}
	count := 0
	for _, pg := range ma.Pages {
		count += pg.Count
		for _, c := range pg.Children {
			if c <= pg.ID || c >= len(ma.Pages) {
				t.Fatalf("invalid child %d", c)
			}
		}
	}
	if count != len(p) {
		t.Fatalf("records %d", count)
	}
}

type failWriter struct{}

func (failWriter) Write([]byte) (int, error) { return 0, nil }
func TestValidationAndShortWrite(t *testing.T) {
	if _, e := Write(&bytes.Buffer{}, nil, 0); e == nil {
		t.Fatal("accepted invalid page size")
	}
	p := sample(0)
	p.Scale[0] = 0
	if _, e := Write(&bytes.Buffer{}, []Point{p}, 1); e == nil {
		t.Fatal("accepted invalid scale")
	}
	p = sample(0)
	p.Position[0] = float32(math.NaN())
	if _, e := Write(&bytes.Buffer{}, []Point{p}, 1); e == nil {
		t.Fatal("accepted NaN")
	}
	if _, e := Write(failWriter{}, []Point{sample(0)}, 1); !errors.Is(e, io.ErrShortWrite) {
		t.Fatal("expected short write error")
	}
}
func BenchmarkWrite(b *testing.B) {
	p := make([]Point, 1024)
	for i := range p {
		p[i] = sample(float32(i))
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		var out bytes.Buffer
		if _, e := Write(&out, p, 256); e != nil {
			b.Fatal(e)
		}
	}
}

func TestProgressiveManifest(t *testing.T) {
	for _, n := range []int{1, 2, 3, 4, 8, 19, 257, 4097} {
		cloud := make([]Point, n)
		for i := range cloud {
			cloud[i] = sample(float32((i * 79) % n))
			cloud[i].Segment = uint32(i)
		}
		var b bytes.Buffer
		m, err := Write(&b, cloud, 3)
		if err != nil {
			t.Fatal(err)
		}
		if len(m.Pages) != (n+2)/3 || b.Len() != n*recordSize {
			t.Fatalf("incorrect packing for %d records", n)
		}
		raw, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		var reader scene.SplatStreamManifest
		if err := json.Unmarshal(raw, &reader); err != nil {
			t.Fatal(err)
		}
		if err := reader.Validate(); err != nil {
			t.Fatalf("reader rejected %d records: %v", n, err)
		}
		seen := make([]bool, n)
		for _, pg := range m.Pages {
			for i := 0; i < pg.Count; i++ {
				p := b.Bytes()[int(pg.Offset)+i*recordSize:]
				id := int(binary.LittleEndian.Uint32(p[32:]))
				if id >= n || seen[id] {
					t.Fatalf("duplicate or invalid point %d", id)
				}
				seen[id] = true
				for a, x := range cloud[id].Position {
					if pg.Min[a] > x-6 || pg.Max[a] < x+6 {
						t.Fatal("bounds do not cover support")
					}
				}
				if pg.ID == 0 && n > 20 {
					u := cloud[id].Position[0] / float32(n)
					if u < float32(i)/3-.004 || u > float32(i+1)/3+.004 {
						t.Fatalf("root sample %f outside stratum %d", u, i)
					}
				}
			}
		}
	}
}

func BenchmarkWriteMillion(b *testing.B) {
	points := make([]Point, 1_000_000)
	for i := range points {
		points[i] = sample(float32((i * 7919) % len(points)))
	}
	b.SetBytes(int64(len(points)) * recordSize)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := Write(io.Discard, points, 8192); err != nil {
			b.Fatal(err)
		}
	}
}

func TestStaticManifestOmitsDynamicMetadata(t *testing.T) {
	var b bytes.Buffer
	m, err := Write(&b, []Point{sample(1)}, 4)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{`"timeWindow"`, `"fps"`, `"loop"`, `"frames"`, `"frameIndex"`} {
		if bytes.Contains(raw, []byte(forbidden)) {
			t.Fatalf("static manifest unexpectedly emitted %s: %s", forbidden, raw)
		}
	}
	if _, ok := m.FrameAt(0); ok {
		t.Fatal("static manifest should not resolve a dynamic frame")
	}
	if got := m.FramesInWindow(0, 1); len(got) != 0 {
		t.Fatalf("static manifest returned frames: %#v", got)
	}
}

func TestWriteDynamicAndTimeAddressing(t *testing.T) {
	frames := [][]Point{
		{sample(0), sample(1), sample(2)},
		{sample(3), sample(4)},
		{sample(5), sample(6), sample(7), sample(8)},
	}
	var b bytes.Buffer
	m, err := WriteDynamic(&b, frames, 2, DynamicOptions{StartTime: 1.0, FrameDuration: 0.5, Loop: true})
	if err != nil {
		t.Fatal(err)
	}
	if m.Version != 1 || m.Count != 9 || b.Len() != 9*recordSize {
		t.Fatalf("unexpected dynamic manifest header: %#v len=%d", m, b.Len())
	}
	if m.TimeWindow == nil || m.TimeWindow.Start != 1.0 || m.TimeWindow.End != 2.5 || m.FPS != 2.0 || !m.Loop {
		t.Fatalf("unexpected time metadata: %#v", m)
	}
	if len(m.Frames) != 3 {
		t.Fatalf("expected 3 frames, got %d", len(m.Frames))
	}
	if m.Frames[0].RootPageID != 0 || m.Frames[0].PageCount != 2 || m.Frames[0].PointCount != 3 {
		t.Fatalf("unexpected frame 0: %#v", m.Frames[0])
	}
	if m.Frames[1].RootPageID != 2 || m.Frames[1].PageCount != 1 || m.Frames[1].PointCount != 2 {
		t.Fatalf("unexpected frame 1: %#v", m.Frames[1])
	}
	if m.Frames[2].RootPageID != 3 || m.Frames[2].PageCount != 2 || m.Frames[2].PointCount != 4 {
		t.Fatalf("unexpected frame 2: %#v", m.Frames[2])
	}
	var offset int64
	for i, pg := range m.Pages {
		if pg.ID != i || pg.Offset != offset {
			t.Fatalf("non-contiguous page %d: %#v", i, pg)
		}
		if pg.FrameIndex == nil || pg.TimeWindow == nil {
			t.Fatalf("missing page temporal metadata on page %d", i)
		}
		offset += int64(pg.Count * recordSize)
	}
	// Verify loop wrapping & lookup.
	if f, ok := m.FrameAt(1.2); !ok || f.Index != 0 {
		t.Fatalf("FrameAt(1.2) = %#v %v", f, ok)
	}
	if f, ok := m.FrameAt(2.1); !ok || f.Index != 2 {
		t.Fatalf("FrameAt(2.1) = %#v %v", f, ok)
	}
	if f, ok := m.FrameAt(2.5 + 0.6); !ok || f.Index != 1 {
		t.Fatalf("FrameAt wrapped = %#v %v", f, ok)
	}
	if f, ok := m.FrameAt(math.NaN()); ok {
		t.Fatalf("FrameAt(NaN) succeeded: %#v", f)
	}
	// Window spanning loop seam returns frame 2 and frame 0.
	win := m.FramesInWindow(2.3, 2.7)
	if len(win) != 2 || win[0].Index != 0 || win[1].Index != 2 {
		t.Fatalf("FramesInWindow across loop seam = %#v", win)
	}
	// Invalid options are rejected.
	if _, err := WriteDynamic(&bytes.Buffer{}, frames, 2, DynamicOptions{StartTime: 0, FrameDuration: 0}); err == nil {
		t.Fatal("accepted zero frame duration")
	}
	if _, err := WriteDynamic(&bytes.Buffer{}, frames, 2, DynamicOptions{StartTime: math.NaN(), FrameDuration: 0.5}); err == nil {
		t.Fatal("accepted NaN start time")
	}
	// JSON round-trip preserves metadata.
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	var decoded Manifest
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if len(decoded.Frames) != 3 || decoded.TimeWindow == nil || decoded.TimeWindow.End != 2.5 {
		t.Fatalf("round-trip mismatch: %#v", decoded)
	}
}
