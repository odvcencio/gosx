//gosx:deterministic

// Package parity records cross-architecture determinism receipts.
package parity

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"math"
	"runtime"
)

// CrossArchTraceVersion is the current cross-architecture receipt schema.
const CrossArchTraceVersion = 1

// CrossArchTrace is a canonical, architecture-tagged receipt for a deterministic
// run. Each simulation domain contains ordered step hashes; headless GPU results
// are named frame hashes. The struct intentionally contains no maps so its JSON
// field order and contents are stable.
type CrossArchTrace struct {
	Version     int          `json:"version"`
	GOOS        string       `json:"goos"`
	GOARCH      string       `json:"goarch"`
	Physics     Trace        `json:"physics"`
	Navmesh     Trace        `json:"navmesh"`
	Crowd       Trace        `json:"crowd"`
	Animation   Trace        `json:"animation"`
	RNG         Trace        `json:"rng"`
	HeadlessGPU []HashRecord `json:"headless_gpu"`
}

// HashRecord names one non-stepped result, such as a headless GPU frame hash.
type HashRecord struct {
	Name string `json:"name"`
	Hash Hash   `json:"hash"`
}

// NewCrossArchTrace creates an empty receipt tagged with the executing target.
func NewCrossArchTrace() CrossArchTrace {
	return CrossArchTrace{
		Version:     CrossArchTraceVersion,
		GOOS:        runtime.GOOS,
		GOARCH:      runtime.GOARCH,
		Physics:     Trace{Name: "physics", Steps: []Hash{}},
		Navmesh:     Trace{Name: "navmesh", Steps: []Hash{}},
		Crowd:       Trace{Name: "crowd", Steps: []Hash{}},
		Animation:   Trace{Name: "animation", Steps: []Hash{}},
		RNG:         Trace{Name: "rng", Steps: []Hash{}},
		HeadlessGPU: []HashRecord{},
	}
}

// CanonicalJSON encodes the receipt as compact JSON with fixed field ordering.
// Nil collections are normalized to empty arrays, and the schema contains no
// maps, making the bytes suitable for stable digesting and storage.
func (t CrossArchTrace) CanonicalJSON() ([]byte, error) {
	t.Physics.Steps = nonNilHashes(t.Physics.Steps)
	t.Navmesh.Steps = nonNilHashes(t.Navmesh.Steps)
	t.Crowd.Steps = nonNilHashes(t.Crowd.Steps)
	t.Animation.Steps = nonNilHashes(t.Animation.Steps)
	t.RNG.Steps = nonNilHashes(t.RNG.Steps)
	if t.HeadlessGPU == nil {
		t.HeadlessGPU = []HashRecord{}
	}
	return json.Marshal(t)
}

func nonNilHashes(hashes []Hash) []Hash {
	if hashes == nil {
		return []Hash{}
	}
	return hashes
}

// Digest returns the SHA-256 digest of the canonical receipt bytes.
func (t CrossArchTrace) Digest() Hash {
	data, _ := t.CanonicalJSON() // All fields have infallible JSON encodings.
	return sha256.Sum256(data)
}

// UnmarshalCrossArchTrace parses a receipt. Re-encoding it with CanonicalJSON
// produces the canonical representation regardless of input whitespace.
func UnmarshalCrossArchTrace(data []byte) (CrossArchTrace, error) {
	var trace CrossArchTrace
	err := json.Unmarshal(data, &trace)
	return trace, err
}

// FloatDivergence describes the first value that exceeds an absolute tolerance,
// or a trace-length mismatch. Index is -1 when the tolerance itself is invalid.
type FloatDivergence struct {
	Index   int
	Want    float64
	Got     float64
	WantLen int
	GotLen  int
	Problem string
}

// Error implements error.
func (d *FloatDivergence) Error() string {
	if d.Problem != "" {
		return "parity: " + d.Problem
	}
	if d.WantLen != d.GotLen && d.Index >= min(d.WantLen, d.GotLen) {
		return fmt.Sprintf("parity: float traces have different lengths: want %d values, got %d", d.WantLen, d.GotLen)
	}
	return fmt.Sprintf("parity: float divergence at index %d: want %.17g, got %.17g", d.Index, d.Want, d.Got)
}

// CompareFloat64 returns nil when corresponding values differ by no more than
// the finite, non-negative absolute tolerance. NaNs always diverge; equal
// infinities compare equal. Length differences are reported at the first absent
// value, just as Compare reports the first absent hash step.
func CompareFloat64(want, got []float64, tolerance float64) *FloatDivergence {
	if tolerance < 0 || math.IsNaN(tolerance) || math.IsInf(tolerance, 0) {
		return &FloatDivergence{Index: -1, WantLen: len(want), GotLen: len(got), Problem: "tolerance must be finite and non-negative"}
	}
	n := min(len(want), len(got))
	for i := 0; i < n; i++ {
		if want[i] == got[i] { // Includes equal infinities and signed zero.
			continue
		}
		if math.IsNaN(want[i]) || math.IsNaN(got[i]) || math.Abs(got[i]-want[i]) > tolerance {
			return &FloatDivergence{Index: i, Want: want[i], Got: got[i], WantLen: len(want), GotLen: len(got)}
		}
	}
	if len(want) != len(got) {
		return &FloatDivergence{Index: n, WantLen: len(want), GotLen: len(got)}
	}
	return nil
}
