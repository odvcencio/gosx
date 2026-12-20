// Package splatstream writes spatially ordered, progressively refinable Gaussian clouds.
package splatstream

import (
	"encoding/binary"
	"errors"
	"io"
	"math"
)

const recordSize = 48
const maxPageSize = 65536

// Point stores linear radii, an XYZW quaternion, and three RGB first-order
// spherical harmonic coefficients in addition to its base colour and opacity.
type Point struct {
	Position [3]float32
	Scale    [3]float32
	Rotation [4]float32
	RGBA     [4]uint8
	SH       [9]float32
	Segment  uint32
}

// TimeWindow describes an inclusive-start, exclusive-end playback interval in
// seconds for a dynamic 4D splat manifest or page.
type TimeWindow struct {
	Start float64 `json:"start"`
	End   float64 `json:"end"`
}

// Frame groups a contiguous page range belonging to one 4D temporal sample.
type Frame struct {
	Index      int     `json:"index"`
	Time       float64 `json:"time"`
	Duration   float64 `json:"duration,omitempty"`
	RootPageID int     `json:"rootPageId"`
	PageCount  int     `json:"pageCount"`
	PointCount int     `json:"pointCount"`
}

// DynamicOptions configures optional 4D temporal metadata when writing frames.
type DynamicOptions struct {
	StartTime     float64
	FrameDuration float64
	Loop          bool
}

type Manifest struct {
	Version    int         `json:"version"`
	Count      int         `json:"count"`
	Pages      []Page      `json:"pages"`
	TimeWindow *TimeWindow `json:"timeWindow,omitempty"`
	FPS        float64     `json:"fps,omitempty"`
	Loop       bool        `json:"loop,omitempty"`
	Frames     []Frame     `json:"frames,omitempty"`
}
type Page struct {
	ID         int         `json:"id"`
	Offset     int64       `json:"offset"`
	Count      int         `json:"count"`
	Min        [3]float32  `json:"min"`
	Max        [3]float32  `json:"max"`
	SHScale    float32     `json:"shScale"`
	Children   []int       `json:"children"`
	FrameIndex *int        `json:"frameIndex,omitempty"`
	TimeWindow *TimeWindow `json:"timeWindow,omitempty"`
}

// FrameAt resolves the frame active at time t (seconds), wrapping when Loop is
// true and clamping otherwise. Returns false for static or empty manifests or
// non-finite t.
func (m Manifest) FrameAt(t float64) (Frame, bool) {
	if len(m.Frames) == 0 || !finite64(t) {
		return Frame{}, false
	}
	first := m.Frames[0]
	last := m.Frames[len(m.Frames)-1]
	start := first.Time
	end := last.Time + last.Duration
	if m.TimeWindow != nil {
		start = m.TimeWindow.Start
		end = m.TimeWindow.End
	}
	total := end - start
	if m.Loop && total > 0 {
		rem := math.Mod(t-start, total)
		if rem < 0 {
			rem += total
		}
		t = start + rem
	} else if t < start {
		t = start
	} else if t > end {
		t = end
	}
	lo, hi := 0, len(m.Frames)-1
	for lo < hi {
		mid := (lo + hi + 1) >> 1
		if m.Frames[mid].Time <= t {
			lo = mid
		} else {
			hi = mid - 1
		}
	}
	return m.Frames[lo], true
}

// FramesInWindow returns all dynamic frames whose interval overlaps [start, end].
func (m Manifest) FramesInWindow(start, end float64) []Frame {
	if len(m.Frames) == 0 || !finite64(start) || !finite64(end) || start > end {
		return nil
	}
	overlaps := func(a0, a1, b0, b1 float64) bool {
		return (a1 > b0 && a0 <= b1) || (a0 == a1 && a0 >= b0 && a0 <= b1)
	}
	first := m.Frames[0]
	last := m.Frames[len(m.Frames)-1]
	spanStart := first.Time
	spanEnd := last.Time + last.Duration
	if m.TimeWindow != nil {
		spanStart = m.TimeWindow.Start
		spanEnd = m.TimeWindow.End
	}
	total := spanEnd - spanStart
	var out []Frame
	if m.Loop && total > 0 {
		if end-start >= total {
			out = make([]Frame, len(m.Frames))
			copy(out, m.Frames)
			return out
		}
		rem := math.Mod(start-spanStart, total)
		if rem < 0 {
			rem += total
		}
		s := spanStart + rem
		e := s + (end - start)
		for _, f := range m.Frames {
			f0, f1 := f.Time, f.Time+f.Duration
			if overlaps(f0, f1, s, min(e, spanEnd)) || (e > spanEnd && overlaps(f0, f1, spanStart, spanStart+(e-spanEnd))) {
				out = append(out, f)
			}
		}
		return out
	}
	for _, f := range m.Frames {
		if overlaps(f.Time, f.Time+f.Duration, start, end) {
			out = append(out, f)
		}
	}
	return out
}

func validatePoints(points []Point) (lo, hi [3]float32, err error) {
	if len(points) > 0 {
		lo = points[0].Position
		hi = lo
	}
	for i := range points {
		p := &points[i]
		for _, v := range p.Position {
			if !finite(v) {
				return lo, hi, errors.New("splatstream: non-finite position")
			}
		}
		for _, v := range p.Scale {
			if !finite(v) || v <= 0 {
				return lo, hi, errors.New("splatstream: invalid scale")
			}
		}
		var norm float64
		for _, v := range p.Rotation {
			if !finite(v) {
				return lo, hi, errors.New("splatstream: invalid rotation")
			}
			norm += float64(v) * float64(v)
		}
		if norm == 0 || math.IsInf(norm, 0) {
			return lo, hi, errors.New("splatstream: invalid rotation")
		}
		radius := 3 * max3(p.Scale)
		for a, v := range p.Position {
			if !finite(abs(v) + radius) {
				return lo, hi, errors.New("splatstream: bounds overflow")
			}
			lo[a] = min(lo[a], v)
			hi[a] = max(hi[a], v)
		}
		for _, v := range p.SH {
			if !finite(v) {
				return lo, hi, errors.New("splatstream: non-finite SH")
			}
		}
	}
	return lo, hi, nil
}

func writeCloudPages(
	w io.Writer,
	points []Point,
	lo, hi [3]float32,
	pageSize int,
	m *Manifest,
	offset *int64,
	frameIndex *int,
	tw *TimeWindow,
) error {
	if len(points) == 0 {
		return nil
	}
	order := spatialOrder(points, lo, hi)
	localPageSize := min(pageSize, len(order))
	samples := make([]uint32, localPageSize)
	buf := make([]byte, recordSize*localPageSize)
	var writePage func([]uint32) error
	writePage = func(ids []uint32) error {
		n := min(len(ids), localPageSize)
		remaining := extract(ids, samples[:n])
		first := points[samples[0]].Position
		page := Page{ID: len(m.Pages), Count: n, Offset: *offset, Min: first, Max: first}
		if frameIndex != nil {
			fi := *frameIndex
			page.FrameIndex = &fi
		}
		if tw != nil {
			wCopy := *tw
			page.TimeWindow = &wCopy
		}
		var peak float32
		for _, id := range samples[:n] {
			p := &points[id]
			r := 3 * max3(p.Scale)
			for a, v := range p.Position {
				page.Min[a] = min(page.Min[a], v-r)
				page.Max[a] = max(page.Max[a], v+r)
			}
			for _, v := range p.SH {
				peak = max(peak, abs(v))
			}
		}
		page.SHScale = peak / 127
		for i, id := range samples[:n] {
			encodePoint(buf[i*recordSize:][:recordSize], &points[id], peak)
		}
		if err := writeFull(w, buf[:n*recordSize]); err != nil {
			return err
		}
		*offset += int64(n * recordSize)
		m.Pages = append(m.Pages, Page{})
		// Split on page boundaries, leaving only the final page partial.
		if len(remaining) > 0 {
			pages := 1 + (len(remaining)-1)/localPageSize
			mid := min(len(remaining), ((pages+1)/2)*localPageSize)
			page.Children = make([]int, 0, 2)
			for _, part := range [][]uint32{remaining[:mid], remaining[mid:]} {
				if len(part) == 0 {
					continue
				}
				child := len(m.Pages)
				if err := writePage(part); err != nil {
					return err
				}
				page.Children = append(page.Children, child)
				sub := &m.Pages[child]
				for a := range sub.Min {
					page.Min[a] = min(page.Min[a], sub.Min[a])
					page.Max[a] = max(page.Max[a], sub.Max[a])
				}
			}
		}
		m.Pages[page.ID] = page
		return nil
	}
	return writePage(order)
}

// Write writes 48-byte little-endian records. Each parent contributes a
// stratified sample of its entire subtree. Adding children refines that sample
// without drawing any Gaussian twice. Input order breaks spatial ties.

func Write(w io.Writer, points []Point, pageSize int) (Manifest, error) {
	if w == nil || pageSize <= 0 || pageSize > maxPageSize {
		return Manifest{}, errors.New("splatstream: invalid writer or page size")
	}
	if uint64(len(points)) > min(uint64(math.MaxUint32), uint64(pageSize)*65536) {
		return Manifest{}, errors.New("splatstream: too many splats for this page size")
	}
	lo, hi, err := validatePoints(points)
	if err != nil {
		return Manifest{}, err
	}
	m := Manifest{Version: 1, Count: len(points)}
	if len(points) == 0 {
		return m, nil
	}
	m.Pages = make([]Page, 0, 1+(len(points)-1)/pageSize)
	var offset int64
	if err := writeCloudPages(w, points, lo, hi, pageSize, &m, &offset, nil, nil); err != nil {
		return Manifest{}, err
	}
	return m, nil
}

// WriteDynamic writes a sequence of 4D Gaussian splat frames as one contiguous
// 48-byte record stream with backward-compatible temporal frame/window metadata.
func WriteDynamic(w io.Writer, frames [][]Point, pageSize int, opts DynamicOptions) (Manifest, error) {
	if w == nil || pageSize <= 0 || pageSize > maxPageSize {
		return Manifest{}, errors.New("splatstream: invalid writer or page size")
	}
	if !finite64(opts.StartTime) || !finite64(opts.FrameDuration) || opts.FrameDuration <= 0 {
		return Manifest{}, errors.New("splatstream: invalid dynamic time options")
	}
	var totalPoints uint64
	var totalPages uint64
	for _, pts := range frames {
		totalPoints += uint64(len(pts))
		if len(pts) > 0 {
			totalPages += uint64(1 + (len(pts)-1)/pageSize)
		}
	}
	if totalPoints > min(uint64(math.MaxUint32), uint64(pageSize)*65536) || totalPages > 65536 {
		return Manifest{}, errors.New("splatstream: too many splats for this page size")
	}
	boundsLo := make([][3]float32, len(frames))
	boundsHi := make([][3]float32, len(frames))
	for i, pts := range frames {
		lo, hi, err := validatePoints(pts)
		if err != nil {
			return Manifest{}, err
		}
		boundsLo[i] = lo
		boundsHi[i] = hi
	}
	m := Manifest{Version: 1, Count: int(totalPoints)}
	if len(frames) == 0 {
		return m, nil
	}
	m.TimeWindow = &TimeWindow{
		Start: opts.StartTime,
		End:   opts.StartTime + float64(len(frames))*opts.FrameDuration,
	}
	m.FPS = 1.0 / opts.FrameDuration
	m.Loop = opts.Loop
	m.Frames = make([]Frame, 0, len(frames))
	if totalPages > 0 {
		m.Pages = make([]Page, 0, int(totalPages))
	}
	var offset int64
	for fi, pts := range frames {
		rootPageID := len(m.Pages)
		frameStart := opts.StartTime + float64(fi)*opts.FrameDuration
		tw := TimeWindow{Start: frameStart, End: frameStart + opts.FrameDuration}
		idx := fi
		if err := writeCloudPages(w, pts, boundsLo[fi], boundsHi[fi], pageSize, &m, &offset, &idx, &tw); err != nil {
			return Manifest{}, err
		}
		m.Frames = append(m.Frames, Frame{
			Index:      fi,
			Time:       frameStart,
			Duration:   opts.FrameDuration,
			RootPageID: rootPageID,
			PageCount:  len(m.Pages) - rootPageID,
			PointCount: len(pts),
		})
	}
	return m, nil
}

// extract compacts the unselected IDs in place. The sample storage is reused
// once the page has reached the writer.
func extract(ids, sample []uint32) []uint32 {
	if len(ids) == len(sample) {
		copy(sample, ids)
		return nil
	}
	from, to := 0, 0
	for i := range sample {
		at := int(uint64(2*i+1) * uint64(len(ids)) / uint64(2*len(sample)))
		sample[i] = ids[at]
		to += copy(ids[to:], ids[from:at])
		from = at + 1
	}
	to += copy(ids[to:], ids[from:])
	return ids[:to]
}

// Spread ten coordinate bits across a 30-bit Morton key.
func spread(x uint32) uint32 {
	x = (x | x<<16) & 0x030000ff
	x = (x | x<<8) & 0x0300f00f
	x = (x | x<<4) & 0x030c30c3
	return (x | x<<2) & 0x09249249
}

// Sort once using three stable ten-bit radix passes. Re-sorting a cloud
// at every tree level is prohibitive at several million points.
func spatialOrder(points []Point, lo, hi [3]float32) []uint32 {
	var inv [3]float64
	for a := range lo {
		if hi[a] > lo[a] {
			inv[a] = 1023 / (float64(hi[a]) - float64(lo[a]))
		}
	}
	keys := make([]uint32, len(points))
	order, scratch := make([]uint32, len(points)), make([]uint32, len(points))
	var bins [3][1024]int
	for i := range points {
		var key uint32
		for a, v := range points[i].Position {
			key |= spread(uint32((float64(v)-float64(lo[a]))*inv[a]+0.5)) << a
		}
		keys[i] = key
		order[i] = uint32(i)
		bins[0][key&1023]++
		bins[1][key>>10&1023]++
		bins[2][key>>20]++
	}
	for pass := range bins {
		table := &bins[pass]
		next := 0
		for j, count := range table {
			table[j], next = next, next+count
		}
		for _, idx := range order {
			digit := (keys[idx] >> (pass * 10)) & 1023
			scratch[table[digit]] = idx
			table[digit]++
		}
		scratch, order = order, scratch
	}
	return order
}

func encodePoint(b []byte, p *Point, peak float32) {
	for a, v := range p.Position {
		putf(b[a*4:], v)
	}
	for a, v := range p.Scale {
		putf(b[12+a*4:], v)
	}
	var norm float64
	for _, v := range p.Rotation {
		norm += float64(v) * float64(v)
	}
	gain := 127 / math.Sqrt(norm)
	for a, v := range p.Rotation {
		b[24+a] = byte(int8(math.Round(float64(v) * gain)))
	}
	copy(b[28:32], p.RGBA[:])
	binary.LittleEndian.PutUint32(b[32:36], p.Segment)
	gain = 0
	if peak > 0 {
		gain = 127 / float64(peak)
	}
	for a, v := range p.SH {
		b[36+a] = byte(int8(math.Round(float64(v) * gain)))
	}
}

func finite(v float32) bool   { return !math.IsNaN(float64(v)) && !math.IsInf(float64(v), 0) }
func finite64(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }
func abs(v float32) float32 {
	if v < 0 {
		return -v
	}
	return v
}
func max3(v [3]float32) float32 {
	m := v[0]
	if v[1] > m {
		m = v[1]
	}
	if v[2] > m {
		m = v[2]
	}
	return m
}
func putf(b []byte, v float32) { binary.LittleEndian.PutUint32(b, math.Float32bits(v)) }
func writeFull(w io.Writer, b []byte) error {
	n, err := w.Write(b)
	if err != nil {
		return err
	}
	if n != len(b) {
		return io.ErrShortWrite
	}
	return nil
}
