package textlayout

import (
	"errors"
	"fmt"
	"sort"
	"sync"
)

var (
	// ErrAtlasFull indicates that the atlas has no room for another glyph.
	ErrAtlasFull = errors.New("textlayout: glyph atlas is full")
	// ErrInvalidAtlasSize indicates that the atlas dimensions or padding are invalid.
	ErrInvalidAtlasSize = errors.New("textlayout: invalid glyph atlas size")
)

// GlyphKey identifies one rasterized glyph in an atlas.
type GlyphKey struct {
	Font    string  `json:"font,omitempty"`
	GlyphID GlyphID `json:"glyphId"`
}

// AtlasRect describes pixel bounds and normalized texture coordinates for a glyph.
type AtlasRect struct {
	X      int     `json:"x"`
	Y      int     `json:"y"`
	Width  int     `json:"width"`
	Height int     `json:"height"`
	U0     float64 `json:"u0"`
	V0     float64 `json:"v0"`
	U1     float64 `json:"u1"`
	V1     float64 `json:"v1"`
}

// AtlasOverflowError reports the glyph dimensions that could not be packed.
type AtlasOverflowError struct {
	Key    GlyphKey
	Width  int
	Height int
}

func (e *AtlasOverflowError) Error() string {
	return fmt.Sprintf("%v: glyph %d (%dx%d)", ErrAtlasFull, e.Key.GlyphID, e.Width, e.Height)
}

func (e *AtlasOverflowError) Unwrap() error { return ErrAtlasFull }

// GlyphAtlas is a deterministic, mutex-protected shelf packer suitable for
// uploading glyph bitmaps to a GPU texture. It does not rasterize glyphs.
type GlyphAtlas struct {
	mu         sync.RWMutex
	width      int
	height     int
	padding    int
	cursorX    int
	cursorY    int
	rowHeight  int
	overflows  uint64
	placements map[GlyphKey]AtlasRect
}

// NewGlyphAtlas creates an empty atlas. Invalid dimensions are reported on the
// first Pack call, allowing callers to construct configuration before use.
func NewGlyphAtlas(width, height, padding int) *GlyphAtlas {
	return &GlyphAtlas{
		width: width, height: height, padding: padding,
		placements: make(map[GlyphKey]AtlasRect),
	}
}

// Size returns the configured texture dimensions and edge padding.
func (a *GlyphAtlas) Size() (width, height, padding int) {
	if a == nil {
		return 0, 0, 0
	}
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.width, a.height, a.padding
}

// Pack reserves a glyph bitmap and returns its pixel rectangle and normalized
// UV coordinates. Re-packing a key with the same dimensions is idempotent.
// A size mismatch for an existing key requires Reset before replacement.
// Pack reserves a glyph bitmap and returns its pixel rectangle and normalized
// UV coordinates. Re-packing a key with the same dimensions is idempotent.
// A size mismatch for an existing key requires Evict before replacement.
func (a *GlyphAtlas) Pack(key GlyphKey, bitmapWidth, bitmapHeight int) (AtlasRect, error) {
	if a == nil {
		return AtlasRect{}, ErrInvalidAtlasSize
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.width <= 0 || a.height <= 0 || a.padding < 0 || bitmapWidth <= 0 || bitmapHeight <= 0 {
		return AtlasRect{}, ErrInvalidAtlasSize
	}
	if rect, exists := a.placements[key]; exists {
		if rect.Width != bitmapWidth || rect.Height != bitmapHeight {
			return AtlasRect{}, fmt.Errorf("textlayout: glyph %d already packed with different dimensions", key.GlyphID)
		}
		return rect, nil
	}
	return a.packLocked(key, bitmapWidth, bitmapHeight)
}

func (a *GlyphAtlas) packLocked(key GlyphKey, bitmapWidth, bitmapHeight int) (AtlasRect, error) {
	if bitmapWidth > a.width-2*a.padding || bitmapHeight > a.height-2*a.padding {
		return a.overflow(key, bitmapWidth, bitmapHeight)
	}
	packedWidth := bitmapWidth + 2*a.padding
	packedHeight := bitmapHeight + 2*a.padding
	x, y, rowHeight := a.cursorX, a.cursorY, a.rowHeight
	if x > a.width-packedWidth {
		x = 0
		y += rowHeight
		rowHeight = 0
	}
	if y > a.height-packedHeight {
		return a.overflow(key, bitmapWidth, bitmapHeight)
	}

	rect := AtlasRect{
		X: x + a.padding, Y: y + a.padding,
		Width: bitmapWidth, Height: bitmapHeight,
	}
	rect.U0 = float64(rect.X) / float64(a.width)
	rect.V0 = float64(rect.Y) / float64(a.height)
	rect.U1 = float64(rect.X+rect.Width) / float64(a.width)
	rect.V1 = float64(rect.Y+rect.Height) / float64(a.height)

	a.cursorX = x + packedWidth
	a.cursorY = y
	if packedHeight > rowHeight {
		rowHeight = packedHeight
	}
	a.rowHeight = rowHeight
	a.placements[key] = rect
	return rect, nil
}

func (a *GlyphAtlas) overflow(key GlyphKey, width, height int) (AtlasRect, error) {
	a.overflows++
	return AtlasRect{}, &AtlasOverflowError{Key: key, Width: width, Height: height}
}

// Lookup returns a previously packed glyph placement.
func (a *GlyphAtlas) Lookup(key GlyphKey) (AtlasRect, bool) {
	if a == nil {
		return AtlasRect{}, false
	}
	a.mu.RLock()
	defer a.mu.RUnlock()
	rect, exists := a.placements[key]
	return rect, exists
}

// Evict removes a glyph's lookup entry. Shelf space is intentionally not
// reclaimed because doing so could overlap another live glyph; call Reset to
// reclaim all space safely.
// Evict removes a glyph and compacts remaining glyphs to reclaim its shelf
// space. Placements may change during compaction; callers should refresh them
// with Lookup before drawing.
func (a *GlyphAtlas) Evict(key GlyphKey) bool {
	if a == nil {
		return false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if _, exists := a.placements[key]; !exists {
		return false
	}
	delete(a.placements, key)
	keys := make([]GlyphKey, 0, len(a.placements))
	for remaining := range a.placements {
		keys = append(keys, remaining)
	}
	sort.Slice(keys, func(i, j int) bool {
		left, right := a.placements[keys[i]], a.placements[keys[j]]
		if left.Y != right.Y {
			return left.Y < right.Y
		}
		if left.X != right.X {
			return left.X < right.X
		}
		if keys[i].Font != keys[j].Font {
			return keys[i].Font < keys[j].Font
		}
		return keys[i].GlyphID < keys[j].GlyphID
	})

	compacted := &GlyphAtlas{
		width: a.width, height: a.height, padding: a.padding,
		placements: make(map[GlyphKey]AtlasRect, len(keys)),
	}
	for _, remaining := range keys {
		old := a.placements[remaining]
		if _, err := compacted.packLocked(remaining, old.Width, old.Height); err != nil {
			return false
		}
	}
	a.cursorX, a.cursorY, a.rowHeight = compacted.cursorX, compacted.cursorY, compacted.rowHeight
	a.placements = compacted.placements
	return true
}

// Len returns the number of glyphs currently placed in the atlas.
func (a *GlyphAtlas) Len() int {
	if a == nil {
		return 0
	}
	a.mu.RLock()
	defer a.mu.RUnlock()
	return len(a.placements)
}

// OverflowCount returns the number of failed capacity allocations since reset.
func (a *GlyphAtlas) OverflowCount() uint64 {
	if a == nil {
		return 0
	}
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.overflows
}

// Reset evicts all glyphs and resets packing and overflow state.
func (a *GlyphAtlas) Reset() {
	if a == nil {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	a.cursorX, a.cursorY, a.rowHeight, a.overflows = 0, 0, 0, 0
	a.placements = make(map[GlyphKey]AtlasRect)
}

var _ error = (*AtlasOverflowError)(nil)
