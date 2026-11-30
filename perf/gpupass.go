package perf

import (
	"encoding/json"
	"fmt"
	"sort"
)

// A GPU pass report is built from the renderer's timestamp events
// ("gosx:scene3d:perf" events with source "gpu-timestamp" and scope "passes",
// emitted by the WebGPU renderer once a frame's stamps are read back). Two
// things in those events make a missing timing look like a number: a pass the
// frame did not stamp is -1 in the span fields, and a GPU that returns zero
// stamps (Apple's) gives spans of 0, which a pass with draws never takes. The
// report never reads either as a duration: a pass whose timing is absent is
// named, its milliseconds are nil, and the report is "partial" (some timings
// present) or "n/a" (none), never "complete" with a 0 in it.

// PassEvent is one timestamp event's detail. The first nine fields are what the
// renderer emits today (-1: not measured); ShadowPasses, PassCount and Passes
// are optional and carry what a frame with more passes than the fixed pairs can
// say about itself.
type PassEvent struct {
	Source       string   `json:"source"`
	Scope        string   `json:"scope"`
	FrameSeq     int      `json:"frameSeq"`
	ShadowMS     float64  `json:"shadowMS"`
	MainMS       float64  `json:"mainMS"`
	SceneMS      float64  `json:"sceneMS"`
	FrameMS      float64  `json:"frameMS"`
	TailMS       float64  `json:"tailMS"`
	MarkerLeadMS *float64 `json:"markerLeadMS"`
	SkinMS       float64  `json:"skinMS"`
	SubmittedMS  float64  `json:"submittedMS"`
	ClusterMS    float64  `json:"clusterMS,omitempty"`

	// ShadowPasses is how many shadow passes the frame ran; only the first
	// has a stamp pair. Zero means the event does not say.
	ShadowPasses int `json:"shadowPasses,omitempty"`
	// PassCount is how many passes the frame ran in all and Passes the
	// stamps the frame could hold (at most MaxStampedPasses); zero means the
	// event does not say.
	PassCount int         `json:"passCount,omitempty"`
	Passes    []PassStamp `json:"passes,omitempty"`
}

// PassStamp is one pass's timing in a per-pass event; MS is nil when the pass
// was not stamped.
type PassStamp struct {
	Name string   `json:"name"`
	MS   *float64 `json:"ms"`
}

// MaxStampedPasses is how many passes one frame's query set can stamp.
const MaxStampedPasses = 32

// The report's statuses.
const (
	PassComplete = "complete"
	PassPartial  = "partial"
	PassNA       = "n/a"
)

// PassTiming is one pass in a report: its milliseconds, or nil with the reason
// it has none.
type PassTiming struct {
	Name   string   `json:"name"`
	MS     *float64 `json:"ms"`
	Status string   `json:"status"` // PassComplete or PassNA
	Note   string   `json:"note,omitempty"`
}

// PassReport is what the GPU spent on one frame, by pass.
type PassReport struct {
	FrameSeq int          `json:"frameSeq"`
	Status   string       `json:"status"`
	Submits  int          `json:"submits"`
	Passes   []PassTiming `json:"passes"`
	// Missing names every pass without a timing.
	Missing []string `json:"missing,omitempty"`
}

func timed(name string, ms float64) PassTiming {
	if ms > 0 {
		v := ms
		return PassTiming{Name: name, MS: &v, Status: PassComplete}
	}
	note := "not stamped"
	if ms == 0 {
		note = "the GPU returned a zero span"
	}
	return PassTiming{Name: name, Status: PassNA, Note: note}
}

// BuildPassReport reports the frame the events describe. Events for one frame
// share a FrameSeq; a frame submitted more than once has one event for each
// submit, and only the first is timed (the report names the others as missing).
// The frame is the first event's; later frames' events are not read.
func BuildPassReport(events []PassEvent) PassReport {
	r := PassReport{Status: PassNA}
	var frame []PassEvent
	for _, e := range events {
		if e.Source != "gpu-timestamp" || e.Scope != "passes" {
			continue
		}
		if len(frame) == 0 {
			r.FrameSeq = e.FrameSeq
		}
		if e.FrameSeq == r.FrameSeq {
			frame = append(frame, e)
		}
	}
	r.Submits = len(frame)
	if len(frame) == 0 {
		r.Missing = []string{"frame"}
		return r
	}
	e := frame[0]
	r.Passes = []PassTiming{
		timed("shadow", e.ShadowMS),
		timed("main", e.MainMS),
		timed("skin", e.SkinMS),
		timed("frame-end", e.FrameMS),
	}
	if e.FrameMS <= 0 {
		// No frame-end marker: the post chain, which runs between the main
		// pass and the marker, has no timing either.
		r.Passes[3].Note = "no frame-end marker: the frame's tail (post chain) is untimed"
	}
	if e.ClusterMS > 0 {
		r.Passes = append(r.Passes, timed("cluster-grid", e.ClusterMS))
	}
	for i := 2; i <= e.ShadowPasses; i++ {
		r.Passes = append(r.Passes, PassTiming{Name: fmt.Sprintf("shadow-%d", i), Status: PassNA, Note: "only the first shadow pass has a stamp pair"})
	}
	for i := 2; i <= len(frame); i++ {
		r.Passes = append(r.Passes, PassTiming{Name: fmt.Sprintf("submit-%d", i), Status: PassNA, Note: "only the first submit is timed"})
	}
	stamped := map[string]bool{}
	for _, p := range e.Passes {
		stamped[p.Name] = true
		t := PassTiming{Name: p.Name, Status: PassNA, Note: "not stamped"}
		if p.MS != nil && *p.MS > 0 {
			t = timed(p.Name, *p.MS)
		}
		r.Passes = append(r.Passes, t)
	}
	if over := e.PassCount - len(e.Passes); over > 0 && e.PassCount > MaxStampedPasses {
		r.Passes = append(r.Passes, PassTiming{
			Name:   fmt.Sprintf("passes %d-%d", len(e.Passes)+1, e.PassCount),
			Status: PassNA,
			Note:   fmt.Sprintf("the frame ran %d passes and a frame stamps at most %d", e.PassCount, MaxStampedPasses),
		})
	}
	have := 0
	for _, p := range r.Passes {
		if p.Status == PassComplete {
			have++
		} else {
			r.Missing = append(r.Missing, p.Name)
		}
	}
	// A pass the frame did not run is not missing: a frame with no skinned
	// model has no skin pass. The fixed pairs say so by -1 only when the
	// frame ran no such pass, which the event cannot tell; the report keeps
	// the pass in the list as untimed and the caller reads its note.
	switch {
	case have == 0:
		r.Status = PassNA
	case len(r.Missing) == 0:
		r.Status = PassComplete
	default:
		r.Status = PassPartial
	}
	sort.Strings(r.Missing)
	return r
}

// ParsePassEvents reads a JSON array of timestamp event details.
func ParsePassEvents(data []byte) ([]PassEvent, error) {
	var events []PassEvent
	if err := json.Unmarshal(data, &events); err != nil {
		return nil, fmt.Errorf("perf: GPU pass events: %w", err)
	}
	return events, nil
}
