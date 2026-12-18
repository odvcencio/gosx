package scene

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
)

func TestResidencyBudgetResolve(t *testing.T) {
	cases := []struct {
		name             string
		in               ResidencyBudget
		adapter          uint64
		resident, upload uint64
		loads, requests  uint32
	}{
		{"defaults", ResidencyBudget{}, 0, 128 << 20, 4 << 20, 4, 8},
		{"adapter default", ResidencyBudget{}, 64 << 20, 16 << 20, 4 << 20, 4, 8},
		{"small adapter", ResidencyBudget{}, 1, 1, 1, 4, 8},
		{"custom cap", ResidencyBudget{MaxResidentBytes: 9, MaxUploadBytesPerFrame: 3}, 0, 9, 3, 4, 8},
		{"hard caps", ResidencyBudget{MaxResidentBytes: 1 << 30, MaxUploadBytesPerFrame: 1 << 30, MaxConcurrentLoads: 100, MaxRequestsPerFrame: 500}, 0, 1 << 30, 1 << 30, 64, 256},
		{"adapter custom", ResidencyBudget{MaxResidentBytes: 1 << 30}, 64, 32, 32, 4, 8},
		{"small override", ResidencyBudget{MaxResidentBytes: 1024, MaxUploadBytesPerFrame: 64}, 64, 32, 32, 4, 8},
		{"explicit upload", ResidencyBudget{MaxResidentBytes: 8 << 20, MaxUploadBytesPerFrame: 12 << 20}, 0, 8 << 20, 8 << 20, 4, 8},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := tc.in.Resolve(tc.adapter)
			if got.MaxResidentBytes != tc.resident || got.MaxUploadBytesPerFrame != tc.upload || got.MaxConcurrentLoads != tc.loads || got.MaxRequestsPerFrame != tc.requests {
				t.Fatalf("Resolve() = %+v", got)
			}
		})
	}
}

func TestResidencyBudgetJSON(t *testing.T) {
	data, err := json.Marshal(ResidencyBudget{MaxResidentBytes: 12})
	if err != nil || string(data) != `{"maxResidentBytes":12}` {
		t.Fatalf("Marshal = %s, %v", data, err)
	}
	var got ResidencyBudget
	if err := json.Unmarshal([]byte(`{"maxUploadBytesPerFrame":9,"maxConcurrentLoads":2,"maxRequestsPerFrame":3}`), &got); err != nil || got.MaxUploadBytesPerFrame != 9 || got.MaxConcurrentLoads != 2 || got.MaxRequestsPerFrame != 3 {
		t.Fatalf("Unmarshal = %+v, %v", got, err)
	}
}

func validManifest() SplatStreamManifest {
	return SplatStreamManifest{Version: 1, Count: 2, Pages: []SplatStreamPage{
		{ID: 0, Offset: 0, Count: 1, Min: [3]float32{0, 0, 0}, Max: [3]float32{2, 2, 2}, SHScale: 1, Children: []int{1}},
		{ID: 1, Offset: 48, Count: 1, Min: [3]float32{1, 1, 1}, Max: [3]float32{2, 2, 2}, SHScale: 0.5},
	}}
}

func TestSplatStreamManifestValidate(t *testing.T) {
	if err := validManifest().Validate(); err != nil {
		t.Fatalf("valid manifest: %v", err)
	}
	mutations := []struct {
		name   string
		change func(*SplatStreamManifest)
	}{
		{"version", func(m *SplatStreamManifest) { m.Version = 2 }},
		{"offset", func(m *SplatStreamManifest) { m.Pages[1].Offset = 49 }},
		{"count", func(m *SplatStreamManifest) { m.Count++ }},
		{"nonfinite bounds", func(m *SplatStreamManifest) { m.Pages[0].Min[0] = float32(math.Inf(1)) }},
		{"nonfinite sh", func(m *SplatStreamManifest) { m.Pages[0].SHScale = float32(math.NaN()) }},
		{"outside parent", func(m *SplatStreamManifest) { m.Pages[1].Max[0] = 3 }},
		{"negative SH scale", func(m *SplatStreamManifest) { m.Pages[1].SHScale = -1 }},
		{"oversized page", func(m *SplatStreamManifest) { m.Pages[1].Count = 65537; m.Count = 65538 }},
		{"duplicate child", func(m *SplatStreamManifest) { m.Pages[0].Children = []int{1, 1} }},
		{"cycle", func(m *SplatStreamManifest) { m.Pages[1].Children = []int{0} }},
		{"unreachable", func(m *SplatStreamManifest) { m.Pages[0].Children = nil }},
		{"root", func(m *SplatStreamManifest) { m.Pages[0].ID = 2 }},
	}
	for _, tc := range mutations {
		t.Run(tc.name, func(t *testing.T) {
			m := validManifest()
			tc.change(&m)
			if err := m.Validate(); err == nil || !strings.Contains(err.Error(), "invalid") {
				t.Fatalf("Validate() = %v, want invalid manifest error", err)
			}
		})
	}
}

func TestSplatStreamJSONShape(t *testing.T) {
	data, err := json.Marshal(validManifest())
	if err != nil {
		t.Fatal(err)
	}
	var back SplatStreamManifest
	if err := json.Unmarshal(data, &back); err != nil {
		t.Fatal(err)
	}
	if err := back.Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestSplatStreamEmpty(t *testing.T) {
	if err := (SplatStreamManifest{Version: 1}).Validate(); err != nil {
		t.Fatal(err)
	}
}
