package scene

import (
	"errors"
	"math"
)

var errInvalidSplatManifest = errors.New("invalid splat stream manifest")

const (
	defaultMaxResidentBytes       uint64 = 128 << 20
	defaultMaxUploadBytesPerFrame uint64 = 4 << 20
	maxInFlightLoads              uint32 = 64
	maxRequestsPerFrame           uint32 = 256
)

// ResidencyBudget bounds memory residency and streaming work per frame.
type ResidencyBudget struct {
	MaxResidentBytes       uint64 `json:"maxResidentBytes,omitempty"`
	MaxUploadBytesPerFrame uint64 `json:"maxUploadBytesPerFrame,omitempty"`
	MaxConcurrentLoads     uint32 `json:"maxConcurrentLoads,omitempty"`
	MaxRequestsPerFrame    uint32 `json:"maxRequestsPerFrame,omitempty"`
}

// Resolve fills zero limits with defaults and clamps every limit to its hard cap.
func (b ResidencyBudget) Resolve(adapterBytes uint64) ResidencyBudget {
	resident := b.MaxResidentBytes
	if resident == 0 {
		resident = defaultMaxResidentBytes
		if adapterBytes != 0 {
			resident = min(resident, max(uint64(1), adapterBytes/4))
		}
	} else if adapterBytes != 0 {
		resident = min(resident, max(uint64(1), adapterBytes/2))
	}
	upload := b.MaxUploadBytesPerFrame
	if upload == 0 {
		upload = defaultMaxUploadBytesPerFrame
	}
	loads := b.MaxConcurrentLoads
	if loads == 0 {
		loads = 4
	}
	requests := b.MaxRequestsPerFrame
	if requests == 0 {
		requests = 8
	}
	return ResidencyBudget{
		MaxResidentBytes: resident, MaxUploadBytesPerFrame: min(upload, resident),
		MaxConcurrentLoads: min(loads, maxInFlightLoads), MaxRequestsPerFrame: min(requests, maxRequestsPerFrame),
	}
}

// SplatStreamManifest describes a hierarchy of fixed-size splat records.
type SplatStreamManifest struct {
	Version uint32            `json:"version"`
	Count   uint64            `json:"count"`
	Pages   []SplatStreamPage `json:"pages"`
}

// SplatStreamPage describes a contiguous range of 48-byte records.
type SplatStreamPage struct {
	ID       uint32     `json:"id"`
	Offset   uint64     `json:"offset"`
	Count    uint64     `json:"count"`
	Min      [3]float32 `json:"min"`
	Max      [3]float32 `json:"max"`
	SHScale  float32    `json:"shScale"`
	Children []int      `json:"children"`
}

// Validate checks the manifest layout, bounds, and rooted page hierarchy.
func (m SplatStreamManifest) Validate() error {
	const maxPages = 65536
	const maxRecords = uint64(maxPages) * 65536
	if m.Version != 1 || len(m.Pages) > maxPages || (m.Count == 0) != (len(m.Pages) == 0) || m.Count > maxRecords {
		return errInvalidSplatManifest
	}
	// Child IDs follow their parents, so one pass verifies connectivity
	// without recursion or a map allocation per page.
	if len(m.Pages) == 0 {
		return nil
	}
	seen := make([]bool, len(m.Pages))
	seen[0] = true
	var offset uint64
	for i, p := range m.Pages {
		if !seen[i] || p.ID != uint32(i) || p.Count == 0 || p.Count > 65536 || p.Offset != offset {
			return errInvalidSplatManifest
		}
		for axis := range p.Min {
			if !finite32(p.Min[axis]) || !finite32(p.Max[axis]) || p.Min[axis] > p.Max[axis] {
				return errInvalidSplatManifest
			}
		}
		if !finite32(p.SHScale) || p.SHScale < 0 || len(p.Children) > 2 {
			return errInvalidSplatManifest
		}
		offset += p.Count * 48
		for _, childID := range p.Children {
			if childID <= i || childID >= len(m.Pages) || seen[childID] {
				return errInvalidSplatManifest
			}
			seen[childID] = true
			child := m.Pages[childID]
			for axis := range p.Min {
				if p.Min[axis] > child.Min[axis] || p.Max[axis] < child.Max[axis] {
					return errInvalidSplatManifest
				}
			}
		}
	}
	if offset != m.Count*48 {
		return errInvalidSplatManifest
	}
	return nil
}

func finite32(v float32) bool { return !math.IsNaN(float64(v)) && !math.IsInf(float64(v), 0) }
