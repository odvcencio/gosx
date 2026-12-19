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
