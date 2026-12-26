package compositor

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"image"
	"image/draw"
	"math"
	"os"
	"runtime"
	"strings"
	"sync"

	"golang.org/x/image/font"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/font/sfnt"
	"golang.org/x/image/math/fixed"

	"m31labs.dev/gosx/textlayout"
)

type fontKind uint8

const (
	fontSans fontKind = iota
	fontMono
	fontSerif
)

type fontVariant struct {
	kind   fontKind
	bold   bool
	italic bool
	custom string // normalized @font-face family name (empty for system fonts)
	weight int    // registered @font-face weight 100..900 (0 for system fonts)
	gen    uint64 // monotonic registration generation for cache/atlas uniqueness
}

func (v fontVariant) key() string {
	var k string
	if v.custom != "" {
		k = fmt.Sprintf("reg:%s:%d:g%d", v.custom, v.weight, v.gen)
	} else {
		switch v.kind {
		case fontMono:
			k = "mono"
		case fontSerif:
			k = "serif"
		default:
			k = "sans"
		}
	}
	if v.bold {
		k += "-b"
	}
	if v.italic {
		k += "-i"
	}
	return k
}

type faceKey struct {
	variant fontVariant
	pxSize  int
}

type loadedFont struct {
	sfnt      *opentype.Font
	ot        *textlayout.OpenTypeFont
	synthetic bool // true if italic fallback uses a non-italic face
}

type registeredFontEntry struct {
	source []byte            // aliases the private SFNT data, nil for compressed fonts
	digest [sha256.Size]byte // only used for WOFF sources
	family string
	weight int
	italic bool
	gen    uint64
	loaded *loadedFont
}

type fontCache struct {
	mu         sync.Mutex
	fonts      map[fontVariant]*loadedFont
	faces      map[faceKey]font.Face
	metrics    map[faceKey]font.Metrics
	registered map[string][]*registeredFontEntry
	nextGen    uint64
}

var (
	globalFontOnce  sync.Once
	globalFontCache *fontCache
)

func defaultFontCache() *fontCache {
	globalFontOnce.Do(func() {
		globalFontCache = newFontCache()
	})
	return globalFontCache
}

func newFontCache() *fontCache {
	return &fontCache{
		fonts:      make(map[fontVariant]*loadedFont),
		faces:      make(map[faceKey]font.Face),
		metrics:    make(map[faceKey]font.Metrics),
		registered: make(map[string][]*registeredFontEntry),
	}
}

func normalizeFontFamilyName(family string) string {
	return strings.ToLower(strings.Trim(strings.TrimSpace(family), `"'`))
}

func normalizeFontWeight(weight int) int {
	if weight <= 0 {
		return 400
	}
	if weight < 100 {
		return 100
	}
	if weight > 900 {
		return 900
	}
	return weight
}

// RegisterFont registers a TTF, OTF, WOFF 1.0, or WOFF2 font into the shared
// font cache under the normalized family name, weight, and italic style so
// dynamic @font-face fonts render on both the wgpu compositor and software
// fallback and are measured by MeasureText.
func RegisterFont(family string, weight int, italic bool, fontBytes []byte) error {
	return defaultFontCache().registerFont(family, weight, italic, fontBytes)
}

// HasRegisteredFont reports whether at least one dynamic @font-face font has
// been registered for the given family name (matched case-insensitively after
// trimming whitespace and quotes).
func HasRegisteredFont(family string) bool {
	return defaultFontCache().hasRegisteredFont(family)
}

// UnregisterFont releases all styles registered under family. Hosts sharing
// the compositor should use a distinct family name for each independent owner.
// Discard display lists using the family before releasing it.
func UnregisterFont(family string) {
	c := defaultFontCache()
	norm := normalizeFontFamilyName(family)
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, entry := range c.registered[norm] {
		c.retireLocked(entry.gen)
	}
	delete(c.registered, norm)
}

// The generation also identifies synthetic italic variants. Atlas entries
// use generation-specific keys and expire with the atlas.
func (c *fontCache) retireLocked(gen uint64) {
	for key, face := range c.faces {
		if key.variant.gen == gen {
			_ = face.Close()
			delete(c.faces, key)
			delete(c.metrics, key)
		}
	}
	for variant := range c.fonts {
		if variant.gen == gen {
			delete(c.fonts, variant)
		}
	}
}

func (c *fontCache) registeredLocked(family string, weight int, italic bool, source []byte, digest [sha256.Size]byte) bool {
	for _, entry := range c.registered[family] {
		if entry.weight == weight && entry.italic == italic && entry.digest == digest && bytes.Equal(entry.source, source) {
			return true
		}
	}
	return false
}

func (c *fontCache) registerFont(family string, weight int, italic bool, fontBytes []byte) error {
	norm := normalizeFontFamilyName(family)
	if norm == "" {
		return errors.New("nativegpu: font family name is empty")
	}
	if len(fontBytes) == 0 {
		return errors.New("nativegpu: font data is empty")
	}
	normWeight := normalizeFontWeight(weight)
	// Plain fonts already retain their original SFNT data. For WOFF,
	// remember only a digest so we can skip decompression on a repeat load
	// without keeping the compressed input alive.
	source := fontBytes
	var digest [sha256.Size]byte
	if isWOFF1(fontBytes) || isWOFF2(fontBytes) {
		digest = sha256.Sum256(fontBytes)
		source = nil
	}
	c.mu.Lock()
	same := c.registeredLocked(norm, normWeight, italic, source, digest)
	c.mu.Unlock()
	if same {
		return nil
	}

	// Copy caller bytes so later mutation cannot corrupt the parsed sfnt table slices.
	data := make([]byte, len(fontBytes))
	copy(data, fontBytes)
	if source != nil {
		source = data
	}

	if isWOFF1(data) {
		decoded, err := DecodeWOFF1(data)
		if err != nil {
			return fmt.Errorf("nativegpu: decode WOFF1 font %q: %w", family, err)
		}
		data = decoded
	} else if isWOFF2(data) {
		decoded, err := DecodeWOFF2(data)
		if err != nil {
			return fmt.Errorf("nativegpu: decode WOFF2 font %q: %w", family, err)
		}
		data = decoded
	}

	sf, err := opentype.Parse(data)
	if err != nil {
		return fmt.Errorf("nativegpu: parse font %q: %w", family, err)
	}
	// Validate that we can construct a Face from the parsed font.
	testFace, err := opentype.NewFace(sf, &opentype.FaceOptions{
		Size:    16,
		DPI:     72,
		Hinting: font.HintingFull,
	})
	if err != nil {
		return fmt.Errorf("nativegpu: open font face %q: %w", family, err)
	}
	_ = testFace.Close()

	c.mu.Lock()
	defer c.mu.Unlock()

	// A concurrent registration may have completed during parsing.
	if c.registeredLocked(norm, normWeight, italic, source, digest) {
		return nil
	}
	c.nextGen++
	gen := c.nextGen
	key := fmt.Sprintf("reg:%s:%d:%t:g%d", norm, normWeight, italic, gen)
	ot, _ := textlayout.LoadOpenTypeFont(key, data)
	lf := &loadedFont{
		sfnt:      sf,
		ot:        ot,
		synthetic: false,
	}
	entry := &registeredFontEntry{
		source: source,
		digest: digest,
		family: norm,
		weight: normWeight,
		italic: italic,
		gen:    gen,
		loaded: lf,
	}

	entries := c.registered[norm]
	replaced := false
	for i, existing := range entries {
		if existing.weight == normWeight && existing.italic == italic {
			c.retireLocked(existing.gen)
			entries[i] = entry
			replaced = true
			break
		}
	}
	if !replaced {
		entries = append(entries, entry)
	}
	c.registered[norm] = entries

	v := fontVariant{
		bold:   normWeight >= 600,
		italic: italic,
		custom: norm,
		weight: normWeight,
		gen:    gen,
	}
	c.fonts[v] = lf
	return nil
}

func (c *fontCache) hasRegisteredFont(family string) bool {
	norm := normalizeFontFamilyName(family)
	if norm == "" {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.registered[norm]) > 0
}

func absInt(x int) int {
	if x < 0 {
		return -x
	}
	return x
}

func (c *fontCache) matchRegisteredLocked(entries []*registeredFontEntry, weight int, italic bool) (*registeredFontEntry, bool) {
	if len(entries) == 0 {
		return nil, false
	}
	targetW := normalizeFontWeight(weight)
	best := entries[0]
	bestItalicMiss := 0
	if best.italic != italic {
		bestItalicMiss = 1
	}
	bestDist := absInt(best.weight - targetW)
	bestBoldPref := 0
	if targetW >= 600 && best.weight < 600 {
		bestBoldPref = 1
	} else if targetW < 600 && best.weight >= 600 {
		bestBoldPref = 1
	}
	for _, e := range entries[1:] {
		italicMiss := 0
		if e.italic != italic {
			italicMiss = 1
		}
		dist := absInt(e.weight - targetW)
		boldPref := 0
		if targetW >= 600 && e.weight < 600 {
			boldPref = 1
		} else if targetW < 600 && e.weight >= 600 {
			boldPref = 1
		}
		better := false
		if italicMiss != bestItalicMiss {
			better = italicMiss < bestItalicMiss
		} else if boldPref != bestBoldPref {
			better = boldPref < bestBoldPref
		} else if dist != bestDist {
			better = dist < bestDist
		} else if e.gen > best.gen {
			better = true
		}
		if better {
			best = e
			bestItalicMiss = italicMiss
			bestDist = dist
			bestBoldPref = boldPref
		}
	}
	synthetic := italic && !best.italic
	return best, synthetic
}

func (c *fontCache) resolveVariant(family string, weight int, italic bool) fontVariant {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.resolveVariantLocked(family, weight, italic)
}

func (c *fontCache) resolveVariantLocked(family string, weight int, italic bool) fontVariant {
	if len(c.registered) > 0 && family != "" {
		for _, part := range strings.Split(family, ",") {
			norm := normalizeFontFamilyName(part)
			if norm == "" {
				continue
			}
			entries := c.registered[norm]
			if len(entries) == 0 {
				continue
			}
			best, synthetic := c.matchRegisteredLocked(entries, weight, italic)
			v := fontVariant{
				bold:   best.weight >= 600,
				italic: italic,
				custom: best.family,
				weight: best.weight,
				gen:    best.gen,
			}
			if _, ok := c.fonts[v]; !ok {
				lf := best.loaded
				if synthetic && lf != nil && !lf.synthetic {
					lf = &loadedFont{
						sfnt:      lf.sfnt,
						ot:        lf.ot,
						synthetic: true,
					}
				}
				c.fonts[v] = lf
			}
			return v
		}
	}
	return makeVariant(family, weight, italic)
}

func classifyFontFamily(family string) fontKind {
	lower := strings.ToLower(family)
	if lower == "" {
		return fontSans
	}
	for _, part := range strings.Split(lower, ",") {
		p := strings.Trim(strings.TrimSpace(part), `"'`)
		switch {
		case p == "monospace", p == "ui-monospace",
			strings.Contains(p, "mono"),
			strings.Contains(p, "courier"),
			strings.Contains(p, "consolas"),
			strings.Contains(p, "menlo"),
			strings.Contains(p, "fira code"),
			strings.Contains(p, "jetbrains"):
			return fontMono
		case p == "serif", p == "ui-serif",
			strings.Contains(p, "serif") && !strings.Contains(p, "sans"),
			strings.Contains(p, "georgia"),
			strings.Contains(p, "times"),
			strings.Contains(p, "palatino"),
			strings.Contains(p, "garamond"):
			return fontSerif
		case p == "sans-serif", p == "system-ui", p == "ui-sans-serif",
			strings.Contains(p, "sans"),
			strings.Contains(p, "arial"),
			strings.Contains(p, "helvetica"),
			strings.Contains(p, "inter"),
			strings.Contains(p, "segoe"),
			strings.Contains(p, "roboto"):
			return fontSans
		}
	}
	return fontSans
}

func fontCandidates(v fontVariant) []string {
	switch runtime.GOOS {
	case "darwin":
		return darwinFontCandidates(v)
	case "windows":
		return windowsFontCandidates(v)
	default:
		return linuxFontCandidates(v)
	}
}

func linuxFontCandidates(v fontVariant) []string {
	const d = "/usr/share/fonts/truetype/dejavu/"
	const l = "/usr/share/fonts/truetype/liberation/"
	const n = "/usr/share/fonts/truetype/noto/"
	switch v.kind {
	case fontMono:
		if v.bold && v.italic {
			return []string{d + "DejaVuSansMono-BoldOblique.ttf", l + "LiberationMono-BoldItalic.ttf", d + "DejaVuSansMono-Bold.ttf", d + "DejaVuSansMono.ttf"}
		}
		if v.bold {
			return []string{d + "DejaVuSansMono-Bold.ttf", l + "LiberationMono-Bold.ttf", d + "DejaVuSansMono.ttf"}
		}
		if v.italic {
			return []string{d + "DejaVuSansMono-Oblique.ttf", l + "LiberationMono-Italic.ttf", d + "DejaVuSansMono.ttf"}
		}
		return []string{d + "DejaVuSansMono.ttf", l + "LiberationMono-Regular.ttf", n + "NotoSansMono-Regular.ttf"}
	case fontSerif:
		if v.bold && v.italic {
			return []string{d + "DejaVuSerif-BoldItalic.ttf", l + "LiberationSerif-BoldItalic.ttf", d + "DejaVuSerif-Bold.ttf", d + "DejaVuSerif.ttf"}
		}
		if v.bold {
			return []string{d + "DejaVuSerif-Bold.ttf", l + "LiberationSerif-Bold.ttf", d + "DejaVuSerif.ttf"}
		}
		if v.italic {
			return []string{d + "DejaVuSerif-Italic.ttf", l + "LiberationSerif-Italic.ttf", d + "DejaVuSerif.ttf"}
		}
		return []string{d + "DejaVuSerif.ttf", l + "LiberationSerif-Regular.ttf", n + "NotoSerif-Regular.ttf"}
	default:
		if v.bold && v.italic {
			return []string{d + "DejaVuSans-BoldOblique.ttf", l + "LiberationSans-BoldItalic.ttf", d + "DejaVuSans-Bold.ttf", d + "DejaVuSans.ttf"}
		}
		if v.bold {
			return []string{d + "DejaVuSans-Bold.ttf", l + "LiberationSans-Bold.ttf", d + "DejaVuSans.ttf"}
		}
		if v.italic {
			return []string{d + "DejaVuSans-Oblique.ttf", l + "LiberationSans-Italic.ttf", d + "DejaVuSans.ttf"}
		}
		return []string{d + "DejaVuSans.ttf", l + "LiberationSans-Regular.ttf", n + "NotoSans-Regular.ttf"}
	}
}

func darwinFontCandidates(v fontVariant) []string {
	const s = "/System/Library/Fonts/Supplemental/"
	const l = "/Library/Fonts/"
	switch v.kind {
	case fontMono:
		if v.bold {
			return []string{s + "Courier New Bold.ttf", l + "Courier New Bold.ttf", s + "Courier New.ttf"}
		}
		if v.italic {
			return []string{s + "Courier New Italic.ttf", s + "Courier New.ttf"}
		}
		return []string{s + "Courier New.ttf", l + "Courier New.ttf", s + "Andale Mono.ttf"}
	case fontSerif:
		if v.bold && v.italic {
			return []string{s + "Times New Roman Bold Italic.ttf", s + "Georgia Bold Italic.ttf", s + "Times New Roman.ttf"}
		}
		if v.bold {
			return []string{s + "Times New Roman Bold.ttf", s + "Georgia Bold.ttf", s + "Times New Roman.ttf"}
		}
		if v.italic {
			return []string{s + "Times New Roman Italic.ttf", s + "Georgia Italic.ttf", s + "Times New Roman.ttf"}
		}
		return []string{s + "Times New Roman.ttf", s + "Georgia.ttf"}
	default:
		if v.bold && v.italic {
			return []string{s + "Arial Bold Italic.ttf", s + "Arial Bold.ttf", s + "Arial.ttf"}
		}
		if v.bold {
			return []string{s + "Arial Bold.ttf", l + "Arial Bold.ttf", s + "Arial.ttf"}
		}
		if v.italic {
			return []string{s + "Arial Italic.ttf", s + "Arial.ttf"}
		}
		return []string{s + "Arial.ttf", l + "Arial.ttf", s + "Verdana.ttf"}
	}
}

func windowsFontCandidates(v fontVariant) []string {
	const w = `C:\Windows\Fonts\`
	switch v.kind {
	case fontMono:
		if v.bold && v.italic {
			return []string{w + "consolaz.ttf", w + "consolab.ttf", w + "consola.ttf"}
		}
		if v.bold {
			return []string{w + "consolab.ttf", w + "consola.ttf"}
		}
		if v.italic {
			return []string{w + "consolai.ttf", w + "consola.ttf"}
		}
		return []string{w + "consola.ttf", w + "cour.ttf"}
	case fontSerif:
		if v.bold && v.italic {
			return []string{w + "timesbi.ttf", w + "timesbd.ttf", w + "times.ttf"}
		}
		if v.bold {
			return []string{w + "timesbd.ttf", w + "georgia.ttf", w + "times.ttf"}
		}
		if v.italic {
			return []string{w + "timesi.ttf", w + "times.ttf"}
		}
		return []string{w + "times.ttf", w + "georgia.ttf"}
	default:
		if v.bold && v.italic {
			return []string{w + "segoeuiz.ttf", w + "arialbi.ttf", w + "segoeuib.ttf", w + "segoeui.ttf"}
		}
		if v.bold {
			return []string{w + "segoeuib.ttf", w + "arialbd.ttf", w + "segoeui.ttf"}
		}
		if v.italic {
			return []string{w + "segoeuii.ttf", w + "ariali.ttf", w + "segoeui.ttf"}
		}
		return []string{w + "segoeui.ttf", w + "arial.ttf"}
	}
}

func (c *fontCache) loadFontLocked(v fontVariant) *loadedFont {
	if lf, ok := c.fonts[v]; ok {
		return lf
	}
	if v.custom != "" {
		for _, e := range c.registered[v.custom] {
			if e.gen == v.gen {
				lf := e.loaded
				if v.italic && !e.italic && lf != nil && !lf.synthetic {
					lf = &loadedFont{sfnt: lf.sfnt, ot: lf.ot, synthetic: true}
				}
				c.fonts[v] = lf
				return lf
			}
		}
		return nil
	}
	candidates := fontCandidates(v)
	// Also append cross-platform fallback DejaVuSans if requested variant wasn't found.
	if v.kind != fontSans || v.bold || v.italic {
		candidates = append(candidates, linuxFontCandidates(fontVariant{kind: fontSans})...)
	}
	for _, path := range candidates {
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		sf, err := opentype.Parse(data)
		if err != nil {
			continue
		}
		ot, _ := textlayout.LoadOpenTypeFont(v.key(), data)
		lower := strings.ToLower(path)
		synthetic := v.italic && !strings.Contains(lower, "italic") && !strings.Contains(lower, "oblique") && !strings.HasSuffix(lower, "z.ttf") && !strings.HasSuffix(lower, "i.ttf") && !strings.HasSuffix(lower, "bi.ttf")
		lf := &loadedFont{sfnt: sf, ot: ot, synthetic: synthetic}
		c.fonts[v] = lf
		return lf
	}
	c.fonts[v] = nil
	return nil
}

func (c *fontCache) faceLocked(v fontVariant, pxSize int) (font.Face, *loadedFont, font.Metrics) {
	if pxSize < 6 {
		pxSize = 6
	}
	if pxSize > 256 {
		pxSize = 256
	}
	fk := faceKey{variant: v, pxSize: pxSize}
	lf := c.loadFontLocked(v)
	if lf == nil {
		return nil, nil, font.Metrics{}
	}
	if f, ok := c.faces[fk]; ok {
		return f, lf, c.metrics[fk]
	}
	f, err := opentype.NewFace(lf.sfnt, &opentype.FaceOptions{
		Size:    float64(pxSize),
		DPI:     72,
		Hinting: font.HintingFull,
	})
	if err != nil {
		return nil, lf, font.Metrics{}
	}
	m := f.Metrics()
	c.faces[fk] = f
	c.metrics[fk] = m
	return f, lf, m
}

func makeVariant(family string, weight int, italic bool) fontVariant {
	return fontVariant{
		kind:   classifyFontFamily(family),
		bold:   weight >= 600,
		italic: italic,
	}
}

func (c *fontCache) MeasureText(text, family string, size float32, weight int) (width, height float32) {
	if size <= 0 {
		size = 14
	}
	pxSize := int(math.Round(float64(size)))
	if pxSize < 1 {
		pxSize = 1
	}
	c.mu.Lock()
	defer c.mu.Unlock()

	v := c.resolveVariantLocked(family, weight, false)
	face, _, metrics := c.faceLocked(v, pxSize)
	if face == nil {
		return float32(len([]rune(text))) * size * 0.6, size * 1.25
	}
	adv := font.MeasureString(face, text)
	w := float32(adv) / 64.0
	h := float32(metrics.Ascent+metrics.Descent) / 64.0
	if h < size {
		h = size
	}
	return w, h
}

// MeasureStyledText returns the advance and line height in logical pixels
// using the compositor's font selection, glyph hinting and pair kerning.
// It supports registered families, fallback lists and italic variants.
func MeasureStyledText(text, family string, size float32, weight int, italic bool) (width, height float32) {
	if size <= 0 {
		size = 14
	}
	px := int(math.Round(float64(size)))
	px = min(256, max(6, px))
	c := defaultFontCache()
	c.mu.Lock()
	defer c.mu.Unlock()
	v := c.resolveVariantLocked(family, weight, italic)
	face, lf, m := c.faceLocked(v, px)
	if face == nil {
		return float32(len([]rune(text))) * size * 0.6, size * 1.25
	}
	var buf sfnt.Buffer
	var prev sfnt.GlyphIndex
	scale := fixed.I(px)
	for _, r := range text {
		glyph, err := lf.sfnt.GlyphIndex(&buf, r)
		if err != nil {
			prev = 0
			continue
		}
		if prev != 0 && glyph != 0 {
			if kern, err := lf.sfnt.Kern(&buf, prev, glyph, scale, font.HintingFull); err == nil {
				width += float32(kern) / 64
			}
		}
		if adv, err := lf.sfnt.GlyphAdvance(&buf, glyph, scale, font.HintingFull); err == nil {
			width += float32(adv) / 64
		}
		prev = glyph
	}
	return width, max(size, float32(m.Ascent+m.Descent)/64)
}

// glyphEntry holds atlas placement and rasterized positioning metrics for one glyph.
type glyphEntry struct {
	rect     textlayout.AtlasRect
	bearingX int // offset from pen x to left edge of glyph bitmap
	bearingY int // offset from baseline y to top edge of glyph bitmap (usually negative)
	width    int
	height   int
	advance  float32
	empty    bool
}

type glyphAtlas struct {
	mu        sync.Mutex
	width     int
	height    int
	padding   int
	atlas     *textlayout.GlyphAtlas
	pixels    []byte // R8Unorm coverage bitmap (width * height)
	entries   map[textlayout.GlyphKey]glyphEntry
	dirty     bool
	dirtyMinY int
	dirtyMaxY int
	resetGen  uint64
}

const (
	defaultAtlasSize    = 1024
	defaultAtlasPadding = 2
)

func newGlyphAtlas(size int) *glyphAtlas {
	if size < 256 {
		size = defaultAtlasSize
	}
	return &glyphAtlas{
		width:     size,
		height:    size,
		padding:   defaultAtlasPadding,
		atlas:     textlayout.NewGlyphAtlas(size, size, defaultAtlasPadding),
		pixels:    make([]byte, size*size),
		entries:   make(map[textlayout.GlyphKey]glyphEntry),
		dirtyMinY: size,
		dirtyMaxY: 0,
	}
}

func (a *glyphAtlas) resetLocked() {
	a.atlas.Reset()
	clear(a.pixels)
	clear(a.entries)
	a.dirty = true
	a.dirtyMinY = 0
	a.dirtyMaxY = a.height
	a.resetGen++
}

func (a *glyphAtlas) markDirtyLocked(y0, y1 int) {
	if y0 < 0 {
		y0 = 0
	}
	if y1 > a.height {
		y1 = a.height
	}
	if y1 <= y0 {
		return
	}
	if !a.dirty {
		a.dirty = true
		a.dirtyMinY = y0
		a.dirtyMaxY = y1
		return
	}
	if y0 < a.dirtyMinY {
		a.dirtyMinY = y0
	}
	if y1 > a.dirtyMaxY {
		a.dirtyMaxY = y1
	}
}

// consumeDirty returns the dirty row range [y0, y1) and clears the dirty flag.
func (a *glyphAtlas) consumeDirty() (y0, y1 int, ok bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.dirty || a.dirtyMaxY <= a.dirtyMinY {
		return 0, 0, false
	}
	y0, y1 = a.dirtyMinY, a.dirtyMaxY
	a.dirty = false
	a.dirtyMinY = a.height
	a.dirtyMaxY = 0
	return y0, y1, true
}

// glyphKeyFor returns a stable textlayout.GlyphKey for a font face and rune.
func glyphKeyFor(v fontVariant, pxSize int, lf *loadedFont, r rune) textlayout.GlyphKey {
	fontName := fmt.Sprintf("%s@%d", v.key(), pxSize)
	gid := textlayout.GlyphID(r)
	if lf != nil && lf.sfnt != nil {
		var buf sfnt.Buffer
		if idx, err := lf.sfnt.GlyphIndex(&buf, r); err == nil && idx != 0 {
			gid = textlayout.GlyphID(idx)
		}
	}
	return textlayout.GlyphKey{Font: fontName, GlyphID: gid}
}

func (a *glyphAtlas) getOrRasterize(fc *fontCache, v fontVariant, pxSize int, r rune) (glyphEntry, bool, bool) {
	if pxSize < 6 {
		pxSize = 6
	}
	if pxSize > 256 {
		pxSize = 256
	}
	fc.mu.Lock()
	face, lf, _ := fc.faceLocked(v, pxSize)
	if face == nil {
		fc.mu.Unlock()
		return a.getOrRasterizeFallback(pxSize, r)
	}
	key := glyphKeyFor(v, pxSize, lf, r)

	a.mu.Lock()
	if e, ok := a.entries[key]; ok {
		a.mu.Unlock()
		fc.mu.Unlock()
		return e, lf.synthetic, true
	}
	a.mu.Unlock()

	// Glyph's mask belongs to the face until its next call. Keep the
	// face locked until the atlas has a private copy.
	dr, mask, maskp, adv, ok := face.Glyph(fixed.P(0, 0), r)

	advPx := float32(adv) / 64.0
	if !ok || mask == nil || dr.Empty() {
		fc.mu.Unlock()
		e := glyphEntry{advance: advPx, empty: true}
		a.mu.Lock()
		a.entries[key] = e
		a.mu.Unlock()
		return e, lf.synthetic, true
	}

	gw := dr.Dx()
	gh := dr.Dy()
	// Convert mask sub-image to tight alpha bytes.
	alpha := image.NewAlpha(image.Rect(0, 0, gw, gh))
	draw.Draw(alpha, alpha.Bounds(), mask, maskp, draw.Src)
	fc.mu.Unlock()

	a.mu.Lock()
	defer a.mu.Unlock()

	rect, err := a.atlas.Pack(key, gw, gh)
	if err != nil {
		a.resetLocked()
		rect, err = a.atlas.Pack(key, gw, gh)
		if err != nil {
			return glyphEntry{advance: advPx, empty: true}, lf.synthetic, false
		}
	}

	for row := 0; row < gh; row++ {
		dstOff := (rect.Y+row)*a.width + rect.X
		srcOff := row * alpha.Stride
		copy(a.pixels[dstOff:dstOff+gw], alpha.Pix[srcOff:srcOff+gw])
	}
	a.markDirtyLocked(rect.Y-a.padding, rect.Y+gh+a.padding)

	e := glyphEntry{
		rect:     rect,
		bearingX: dr.Min.X,
		bearingY: dr.Min.Y,
		width:    gw,
		height:   gh,
		advance:  advPx,
	}
	a.entries[key] = e
	return e, lf.synthetic, true
}

func (a *glyphAtlas) getOrRasterizeFallback(pxSize int, r rune) (glyphEntry, bool, bool) {
	key := textlayout.GlyphKey{Font: fmt.Sprintf("fallback@%d", pxSize), GlyphID: textlayout.GlyphID(r)}
	a.mu.Lock()
	defer a.mu.Unlock()
	if e, ok := a.entries[key]; ok {
		return e, false, true
	}
	scale := pxSize / 8
	if scale < 1 {
		scale = 1
	}
	adv := float32(6 * scale)
	if r == ' ' {
		e := glyphEntry{advance: adv, empty: true}
		a.entries[key] = e
		return e, false, true
	}
	gw, gh := 5*scale, 7*scale
	rect, err := a.atlas.Pack(key, gw, gh)
	if err != nil {
		a.resetLocked()
		rect, err = a.atlas.Pack(key, gw, gh)
		if err != nil {
			return glyphEntry{advance: adv, empty: true}, false, false
		}
	}
	// Simple hollow box fallback glyph so missing system fonts still visibly render.
	for y := 0; y < gh; y++ {
		for x := 0; x < gw; x++ {
			if x < scale || x >= gw-scale || y < scale || y >= gh-scale {
				a.pixels[(rect.Y+y)*a.width+rect.X+x] = 255
			}
		}
	}
	a.markDirtyLocked(rect.Y-a.padding, rect.Y+gh+a.padding)
	e := glyphEntry{
		rect:     rect,
		bearingX: 0,
		bearingY: -gh,
		width:    gw,
		height:   gh,
		advance:  adv,
	}
	a.entries[key] = e
	return e, false, true
}

func (fc *fontCache) fontMetricsPx(v fontVariant, pxSize int) (ascent, descent float32) {
	fc.mu.Lock()
	defer fc.mu.Unlock()
	face, _, m := fc.faceLocked(v, pxSize)
	if face == nil {
		return float32(pxSize) * 0.8, float32(pxSize) * 0.2
	}
	return float32(m.Ascent) / 64.0, float32(m.Descent) / 64.0
}

func (fc *fontCache) kernPx(v fontVariant, pxSize int, prev, cur rune) float32 {
	if prev == 0 {
		return 0
	}
	fc.mu.Lock()
	defer fc.mu.Unlock()
	lf := fc.loadFontLocked(v)
	if lf == nil || lf.sfnt == nil {
		return 0
	}
	var buf sfnt.Buffer
	g1, err1 := lf.sfnt.GlyphIndex(&buf, prev)
	g2, err2 := lf.sfnt.GlyphIndex(&buf, cur)
	if err1 != nil || err2 != nil || g1 == 0 || g2 == 0 {
		return 0
	}
	k, err := lf.sfnt.Kern(&buf, g1, g2, fixed.I(pxSize), font.HintingFull)
	if err != nil {
		return 0
	}
	return float32(k) / 64.0
}
