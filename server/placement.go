package server

import (
	"bytes"
	"context"
	"encoding/json"
	"html"
	"io"
	"net/http"
	"strconv"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/hydrate"
	"m31labs.dev/gosx/internal/basepath"
	"m31labs.dev/gosx/internal/htmlattr"
)

// placement decides which of the things a page registered beside its markup
// belong in the answer. A component gets its children already rendered and may
// drop them, so a section, island or engine is sent only with its own element.
// Rendered text and attribute values escape quotes and "<", so a visitor's text
// cannot pose as an element.
type placement struct {
	islands  []hydrate.IslandEntry
	engines  []hydrate.EngineEntry
	sections []section

	// What still waits for its element, by the ID that the element carries.
	waitIslands  map[string]int
	waitEngines  map[string]int
	waitSections map[string]int
	// waitMounts finds the engines that Go code registered: the page may bring
	// its own element for them.
	waitMounts  map[string][]int
	waitWorkers map[int]bool

	basePath string
	limit    int
	open     int   // sections with a placeholder that are not written yet
	ready    []int // those of them that are resolved
	// first carries the results of the first sections, later all others.
	first <-chan deferredChunk
	later chan deferredChunk
}

type section struct {
	deferredBlock
	started, placed, done bool
	html, delta, scripts  string
}

// newPlacement reads what r and its page registered so far, or returns nil when
// that is nothing. A limit above zero bounds the number of sections.
func newPlacement(r *DeferredRegistry, basePath string, limit int) *placement {
	if !r.registered() {
		return nil
	}
	p := &placement{basePath: basePath, limit: limit}
	p.addSections(r)
	p.addEntries(r)
	return p
}

// registered reports whether the page has anything that needs an element.
func (r *DeferredRegistry) registered() bool {
	if r.HasDeferred() {
		return true
	}
	islands, engines := r.entries()
	return len(islands)+len(engines) > 0
}

// entries returns the islands and engines of the page so far. A running section
// can add to them, which leaves these lists alone.
func (r *DeferredRegistry) entries() ([]hydrate.IslandEntry, []hydrate.EngineEntry) {
	if r == nil {
		return nil, nil
	}
	r.mu.Lock()
	page := r.page
	r.mu.Unlock()
	runtime := page.RuntimeState()
	if runtime == nil {
		return nil, nil
	}
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	manifest := runtime.renderer.Manifest()
	return manifest.Islands, manifest.Engines
}

func (p *placement) addSections(r *DeferredRegistry) {
	blocks := r.snapshot()
	if p.limit > 0 && len(blocks) > p.limit {
		blocks = blocks[:p.limit]
	}
	for i := len(p.sections); i < len(blocks); i++ {
		if p.waitSections == nil {
			p.waitSections = make(map[string]int, len(blocks))
		}
		blocks[i].index = i
		p.sections = append(p.sections, section{deferredBlock: blocks[i]})
		p.waitSections[copyKey(html.EscapeString(blocks[i].id), blocks[i].copies)] = i
	}
}

// addEntries takes the lists as they are now.
func (p *placement) addEntries(r *DeferredRegistry) {
	islands, engines := r.entries()
	if p.waitIslands == nil && len(islands)+len(engines) > 0 {
		p.waitIslands = make(map[string]int, len(islands))
		p.waitEngines = make(map[string]int, len(engines))
		p.waitMounts = make(map[string][]int)
		p.waitWorkers = make(map[int]bool)
	}
	for i := len(p.islands); i < len(islands); i++ {
		p.waitIslands[html.EscapeString(islands[i].ID)] = i
	}
	for i := len(p.engines); i < len(engines); i++ {
		entry := &engines[i]
		if engine.KindNeedsMount(engine.Kind(entry.Kind)) {
			p.waitEngines[copyKey(html.EscapeString(entry.ID), entry.Copies)] = i
			if !entry.InMarkup {
				mount := html.EscapeString(entry.MountID)
				p.waitMounts[mount] = append(p.waitMounts[mount], i)
			}
		} else if entry.InMarkup {
			p.waitWorkers[i] = true
		}
	}
	p.islands, p.engines = islands, engines
}

// copyKey keeps apart what shares one ID. An escaped ID holds no quote.
func copyKey(id string, copies int) string {
	if copies == 0 {
		return id
	}
	return id + `"` + strconv.Itoa(copies)
}

// entriesMissing reports whether an island or engine still waits.
func (p *placement) entriesMissing() bool {
	return p != nil && len(p.waitIslands)+len(p.waitEngines)+len(p.waitWorkers) > 0
}

// see notes every element in a part of the answer.
func (p *placement) see(part string) {
	if p == nil {
		return
	}
	const open = `id="`
	for from := 0; len(p.waitIslands)+len(p.waitEngines)+len(p.waitSections) > 0; {
		at := strings.Index(part[from:], open)
		if at < 0 {
			break
		}
		start := from + at + len(open)
		from = start
		if before := start - len(open) - 1; before < 0 || !strings.ContainsRune(" \n\t\r", rune(part[before])) {
			continue // data-id="…" and the like
		}
		id, rest, ok := strings.Cut(part[start:], `"`)
		if !ok {
			break
		}
		p.seeElement(id, rest)
	}
	p.seeQuoted(part)
	for rest := part; len(p.waitWorkers) > 0; {
		_, after, ok := strings.Cut(rest, htmlattr.EngineMark)
		if !ok {
			break
		}
		number, _, _ := strings.Cut(after, "-->")
		if i, err := strconv.Atoi(number); err == nil {
			delete(p.waitWorkers, i)
		}
		rest = after
	}
}

// seeQuoted finds hand-written elements with their ID in single quotes, which
// rendered text escapes too. Nothing else writes an ID that way.
func (p *placement) seeQuoted(part string) {
	if len(p.waitEngines) == 0 || len(p.waitMounts) == 0 || !strings.Contains(part, " id='") {
		return
	}
	for mount, engines := range p.waitMounts {
		if mount == "" || !strings.Contains(part, " id='"+mount+"'") {
			continue
		}
		for _, i := range engines {
			p.seeEngine(i)
		}
	}
}

// seeEngine notes that engine i has its element.
func (p *placement) seeEngine(i int) {
	delete(p.waitEngines, copyKey(html.EscapeString(p.engines[i].ID), p.engines[i].Copies))
}

// seeElement takes an element's ID and the text that follows it.
func (p *placement) seeElement(id, rest string) {
	if name, ok := strings.CutPrefix(rest, ` data-gosx-island="`); ok {
		// The name too: another renderer on the page numbers from zero as well.
		if i, ok := p.waitIslands[id]; ok && strings.HasPrefix(name, html.EscapeString(p.islands[i].Component)+`"`) {
			delete(p.waitIslands, id)
		}
		return
	}
	if engineID, ok := strings.CutPrefix(rest, ` data-gosx-engine="`); ok {
		_, engineID, _ = strings.Cut(engineID, `" data-gosx-engine-id="`)
		engineID, rest, _ = strings.Cut(engineID, `"`)
		delete(p.waitEngines, engineID+copySuffix(rest, ` data-gosx-engine-copy="`))
		return
	}
	copies := copySuffix(rest, ` data-gosx-copy="`)
	if strings.HasPrefix(rest, ` data-gosx-deferred`) || copies != "" {
		if i, ok := p.waitSections[id+copies]; ok {
			delete(p.waitSections, id+copies)
			p.sections[i].placed = true
			p.open++
			if p.sections[i].done {
				p.ready = append(p.ready, i)
			}
		}
		return
	}
	for _, i := range p.waitMounts[id] {
		p.seeEngine(i)
	}
}

// copySuffix returns what copyKey adds for the number in the attribute that
// opens rest, or "" without one.
func copySuffix(rest, attr string) string {
	number, ok := strings.CutPrefix(rest, attr)
	if !ok {
		return ""
	}
	number, _, _ = strings.Cut(number, `"`)
	return `"` + number
}

// clean removes from a part of the answer what it says about the islands and
// engines that wait for their element.
func (p *placement) clean(part string) string {
	if !p.entriesMissing() || part == "" {
		return part
	}
	islands := make(map[int]bool, len(p.waitIslands))
	for _, i := range p.waitIslands {
		islands[i] = true
	}
	engines := make(map[int]bool, len(p.waitEngines)+len(p.waitWorkers))
	for _, i := range p.waitEngines {
		engines[i] = true
	}
	for i := range p.waitWorkers {
		engines[i] = true
	}
	part = p.cleanManifests(part, islands, engines)
	part = p.cleanLinks(part, islands, engines)
	return cleanContract(part, islands, engines)
}

const (
	manifestScriptOpen = `<script id="gosx-manifest" type="application/json"`
	contractScriptOpen = `<script id="gosx-document" type="application/json"`
	scriptClose        = `</script>`
)

// nextScript finds the first script with this opening at or after from: the
// whole element and the JSON inside it.
func nextScript(part, open string, from int) (start, jsonStart, jsonEnd, end int, ok bool) {
	at := strings.Index(part[from:], open)
	if at < 0 {
		return 0, 0, 0, 0, false
	}
	start = from + at
	tag := strings.IndexByte(part[start:], '>')
	if tag < 0 {
		return 0, 0, 0, 0, false
	}
	jsonStart = start + tag + 1
	length := strings.Index(part[jsonStart:], scriptClose)
	if length < 0 {
		return 0, 0, 0, 0, false
	}
	jsonEnd = jsonStart + length
	return start, jsonStart, jsonEnd, jsonEnd + len(scriptClose), true
}

// hold cuts the manifest and the document contract out of a part that is sent
// before the rest of the page is known. The browser reads both from deferred
// scripts, which run after the last part.
func (p *placement) hold(part string) (rest, held string) {
	if !p.entriesMissing() {
		return part, ""
	}
	for _, open := range []string{manifestScriptOpen, contractScriptOpen} {
		for {
			start, _, _, end, ok := nextScript(part, open, 0)
			if !ok {
				break
			}
			held += part[start:end]
			part = part[:start] + part[end:]
		}
	}
	return part, held
}

// cleanManifests drops entries by their position: a script on the page holds
// the beginning of the lists, whatever the base path made of the props.
func (p *placement) cleanManifests(part string, islands, engines map[int]bool) string {
	for from := 0; ; {
		_, start, end, _, ok := nextScript(part, manifestScriptOpen, from)
		if !ok {
			return part
		}
		from = start
		var manifest hydrate.Manifest
		if json.Unmarshal([]byte(part[start:end]), &manifest) != nil || !p.lists(&manifest) {
			continue
		}
		total := len(manifest.Islands) + len(manifest.Engines)
		manifest.Islands = without(manifest.Islands, islands)
		manifest.Engines = without(manifest.Engines, engines)
		if len(manifest.Islands)+len(manifest.Engines) == total {
			continue
		}
		if data, err := manifest.Marshal(); err == nil {
			part = part[:start] + string(data) + part[end:]
		}
	}
}

// cleanDelta is clean for a manifest on its own. It returns "" when nothing is
// left in it.
func (p *placement) cleanDelta(manifest string) string {
	if !p.entriesMissing() {
		return manifest
	}
	script := p.clean(manifestScriptOpen + ">" + manifest + scriptClose)
	_, start, end, _, ok := nextScript(script, manifestScriptOpen, 0)
	if !ok {
		return ""
	}
	var left hydrate.Manifest
	if json.Unmarshal([]byte(script[start:end]), &left) != nil || !left.HasEntries() {
		return ""
	}
	return script[start:end]
}

// lists reports whether manifest is a beginning of this page's lists. An app
// can write the manifest of its own renderer.
func (p *placement) lists(manifest *hydrate.Manifest) bool {
	if len(manifest.Islands) > len(p.islands) || len(manifest.Engines) > len(p.engines) {
		return false
	}
	for i, entry := range manifest.Islands {
		if entry.ID != p.islands[i].ID || entry.Component != p.islands[i].Component {
			return false
		}
	}
	for i, entry := range manifest.Engines {
		if entry.ID != p.engines[i].ID || entry.Component != p.engines[i].Component {
			return false
		}
	}
	return true
}

func without[T any](entries []T, gone map[int]bool) []T {
	kept := make([]T, 0, len(entries))
	for i, entry := range entries {
		if !gone[i] {
			kept = append(kept, entry)
		}
	}
	return kept
}

// cleanLinks removes the preload links to the programs and files of the missing
// entries, unless an entry that stays names the same address.
func (p *placement) cleanLinks(part string, islands, engines map[int]bool) string {
	for from := 0; ; {
		at := strings.Index(part[from:], "<link ")
		if at < 0 {
			return part
		}
		start := from + at
		length := strings.IndexByte(part[start:], '>')
		if length < 0 {
			return part
		}
		end := start + length + 1
		from = end
		tag := part[start:end]
		if !strings.Contains(tag, `rel="pre`) && !strings.Contains(tag, `rel="modulepreload"`) {
			continue
		}
		_, href, _ := strings.Cut(tag, ` href="`)
		href, _, _ = strings.Cut(href, `"`)
		href = html.UnescapeString(href)
		// The entries hold their addresses without the base path.
		plain := href
		if rest, ok := strings.CutPrefix(href, p.basePath); ok && strings.HasPrefix(rest, "/") {
			plain = rest
		}
		if href == "" || !p.names(plain, islands, engines, true) || p.names(plain, islands, engines, false) {
			continue
		}
		if strings.HasPrefix(part[end:], "\n") {
			end++
		}
		part = part[:start] + part[end:]
		from = start
	}
}

// names reports whether one of the missing entries, or one of the others, uses
// address. A missing one counts already when its props only contain it.
func (p *placement) names(address string, islands, engines map[int]bool, missing bool) bool {
	inProps, _ := json.Marshal(address)
	if missing {
		inProps = inProps[1 : len(inProps)-1]
	}
	uses := func(ref string, props json.RawMessage) bool {
		return ref == address || bytes.Contains(plainEscapes(props), inProps)
	}
	for i := range p.islands {
		if islands[i] == missing && uses(p.islands[i].ProgramRef, p.islands[i].Props) {
			return true
		}
	}
	for i := range p.engines {
		if engines[i] == missing && uses(p.engines[i].ProgramRef, p.engines[i].Props) {
			return true
		}
	}
	return false
}

// plainEscapes writes JSON the way json.Marshal does: an app may have spelled
// a slash as "\/".
func plainEscapes(props json.RawMessage) []byte {
	if !bytes.Contains(props, []byte(`\`)) {
		return props
	}
	var value any
	if json.Unmarshal(props, &value) != nil {
		return props
	}
	data, err := json.Marshal(value)
	if err != nil {
		return props
	}
	return data
}

// cleanContract corrects the counts in the document contract script.
func cleanContract(part string, islands, engines map[int]bool) string {
	_, start, end, _, ok := nextScript(part, contractScriptOpen, 0)
	if !ok {
		return part
	}
	script := lowerCount(part[start:end], `"islands":`, islands)
	script = lowerCount(script, `"engines":`, engines)
	return part[:start] + script + part[end:]
}

// lowerCount takes the missing entries off the number after key, which counts
// the beginning of the list.
func lowerCount(script, key string, gone map[int]bool) string {
	before, after, ok := strings.Cut(script, key)
	if !ok {
		return script
	}
	digits := 0
	for digits < len(after) && after[digits] >= '0' && after[digits] <= '9' {
		digits++
	}
	total, err := strconv.Atoi(after[:digits])
	if err != nil {
		return script
	}
	left := total
	for i := range gone {
		if i < total {
			left--
		}
	}
	return before + key + strconv.Itoa(left) + after[digits:]
}

// start runs sections: all of them, or only those with a placeholder in what
// was seen so far.
func (p *placement) start(ctx context.Context, all bool) {
	var blocks []deferredBlock
	for i := range p.sections {
		if s := &p.sections[i]; !s.started && (all || s.placed) {
			s.started = true
			blocks = append(blocks, s.deferredBlock)
		}
	}
	chunks := startDeferredBlocks(ctx, blocks)
	if chunks == nil {
		return
	}
	if p.first == nil {
		p.first = chunks
		return
	}
	if p.later == nil {
		p.later = make(chan deferredChunk)
	}
	go func() {
		for range blocks {
			select {
			case chunk := <-chunks:
				select {
				case p.later <- chunk:
				case <-ctx.Done():
					return
				}
			case <-ctx.Done():
				return
			}
		}
	}()
}

// resolved takes a finished section. It waits when nothing shows it yet.
func (p *placement) resolved(chunk deferredChunk) {
	s := &p.sections[chunk.index]
	s.done, s.html, s.delta, s.scripts = true, chunk.html, chunk.delta, chunk.scripts
	if s.placed {
		p.ready = append(p.ready, chunk.index)
	}
}

// stream writes the sections in the order in which they finish. A section can
// hold the placeholder of another one, which then starts.
func (p *placement) stream(ctx context.Context, w http.ResponseWriter, flusher http.Flusher, nonce string) {
	for p.open > 0 && ctx.Err() == nil {
		if len(p.ready) == 0 {
			select {
			case <-ctx.Done():
				return
			case chunk := <-p.first:
				p.resolved(chunk)
			case chunk := <-p.later:
				p.resolved(chunk)
			}
		}
		// Flush a burst together without waiting for another resolver.
		wrote := false
		for burst := true; burst && ctx.Err() == nil; {
			for len(p.ready) > 0 && ctx.Err() == nil {
				s := &p.sections[p.ready[0]]
				p.ready = p.ready[1:]
				part := basepath.HTML(p.basePath, s.html)
				s.html = ""
				io.WriteString(w, renderDeferredChunk(s.id, part, nonce)+basepath.HTML(p.basePath, s.scripts)+renderManifestDelta(s.id, s.delta, nonce))
				s.delta, s.scripts = "", ""
				wrote = true
				p.open--
				p.see(part)
				p.start(ctx, false)
			}
			if p.open == 0 {
				break
			}
			select {
			case chunk := <-p.first:
				p.resolved(chunk)
			case chunk := <-p.later:
				p.resolved(chunk)
			default:
				burst = false
			}
		}
		if wrote && flusher != nil && ctx.Err() == nil {
			flusher.Flush()
		}
	}
}
