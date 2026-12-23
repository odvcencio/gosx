package server

import (
	"io"
	"net/http"
	"strconv"
	"strings"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/internal/basepath"
	"m31labs.dev/gosx/session"
)

const streamTailMarker = "<!--gosx-stream-tail-->"

// HTMLResponse describes an HTML page response, optionally including deferred
// fragments that should be streamed into place after the initial shell flushes.
type HTMLResponse struct {
	Status   int
	Headers  http.Header
	Node     gosx.Node
	Deferred *DeferredRegistry

	// Request, Cache and Revalidator let WriteHTML derive the ETag from the
	// rendered body.
	//
	// WHY they live here: the validator must describe the bytes the client
	// receives, and only WriteHTML holds those bytes. Callers used to apply the
	// cache headers before the render, so effectiveETag could only hash the
	// request. Two different bodies then shared one validator, and a
	// conditional request with a stale tag won a 304 with an empty body.
	//
	// Leave all three zero to skip the cache handling.
	Request     *http.Request
	Cache       *CacheState
	Revalidator *Revalidator

	// CacheDigestExclude lists per-request strings that the body embeds but
	// that are not part of the resource representation, such as the
	// Content-Security-Policy script nonce. WriteHTML removes them before it
	// hashes the body. Without that step the digest changes on every request
	// and no conditional request can ever match.
	//
	// WriteHTML always removes the request ID, which it reads from Request.
	CacheDigestExclude []string

	// Nonce is the per-request Content-Security-Policy script nonce. WriteHTML
	// attaches it to the inline script in every streamed chunk, so ctx.Defer and
	// ctx.Suspense still work under a nonce-based policy.
	Nonce string

	// StreamShell enables non-blocking early shell streaming: <head> and shell
	// HTML are written and flushed immediately before deferred ctx.Defer and
	// ctx.Suspense goroutines finish, skipping buffered body ETag/304 hashing.
	StreamShell bool

	// Head is an optional early <head> inner node flushed by StreamShell before
	// BodyFunc or deferred fragments complete.
	Head gosx.Node

	// Shell is an optional initial shell node inside <body> flushed by
	// StreamShell alongside Head before BodyFunc or deferred fragments complete.
	Shell gosx.Node

	// BodyFunc is an optional deferred body producer evaluated after StreamShell
	// flushes Head and Shell, so slow synchronous data loading does not block
	// initial <head> and shell delivery.
	BodyFunc func() gosx.Node
}

// WriteHTML writes an HTML response and, when possible, streams deferred
// fragments after the initial shell has been flushed.
//
// It renders the node before it touches the response headers, so the ETag can
// describe the body. A conditional request that matches the validator returns
// 304 and no body. That costs one render, which is the price of an honest
// content-derived validator: the server cannot know the body is unchanged
// without producing it.
func WriteHTML(w http.ResponseWriter, res HTMLResponse) {
	if res.StreamShell || !res.Head.IsZero() || !res.Shell.IsZero() || res.BodyFunc != nil {
		StreamShell(w, res)
		return
	}
	status := res.Status
	if status == 0 {
		status = http.StatusOK
	}
	if session.HasState(res.Request) || (res.Request != nil &&
		(res.Request.Header.Get("Cookie") != "" || res.Request.Header.Get("Authorization") != "")) {
		if res.Cache == nil {
			res.Cache = NewCacheState()
		}
		res.Cache.SetPolicy(NoStoreCache())
	}

	html := basepath.HTML(basepath.FromRequest(res.Request), gosx.RenderHTML(res.Node))
	streaming := res.Deferred != nil && res.Deferred.HasDeferred()
	if streaming {
		disableCompressedBodyCache(w)
	}

	if res.Cache.SharedCacheable() {
		// Handler and layout nodes can capture the request nonce before they mark
		// the response shared-cacheable. Remove that exact rendered attribute
		// from the completed document before hashing or writing it; the remaining
		// inline scripts are governed by the nonce-free, fail-closed shared CSP.
		html = stripResponseNonceAttribute(html, res.Nonce)
		// A shared cache stores one body and replays it to every client. Align the
		// policy header with the now nonce-free body.
		applySharedCacheSecurityHeaders(w, res.Request)
		res.Nonce = ""
	}

	// Run before copyHeaders, which snapshots res.Headers, and before the
	// Content-Type set, which a 304 must not carry.
	if res.Cache.shouldApply() {
		// A streamed response has no complete body yet, so report no body and
		// keep the request-derived validator. See ApplyCacheHeadersForBody.
		if !streaming {
			res.Cache.setRepresentationString(res.cacheDigestHTML(html))
		}
		if ApplyCacheHeaders(res.Request, res.Headers, status, res.Cache, res.Revalidator) {
			WriteNotModified(w, res.Headers)
			return
		}
	}

	copyHeaders(w.Header(), res.Headers)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")

	if !streaming {
		w.WriteHeader(status)
		io.WriteString(w, html)
		return
	}

	prefix, suffix, marked := splitStreamTail(html)
	w.WriteHeader(status)
	if marked {
		io.WriteString(w, prefix)
	} else {
		io.WriteString(w, html)
	}

	flusher, _ := w.(http.Flusher)
	if flusher != nil {
		flusher.Flush()
	}

	res.Deferred.sealOwner()
	streamDeferredChunksWithBasePath(w, res.Deferred, flusher, res.Nonce, basepath.FromRequest(res.Request))

	if marked {
		io.WriteString(w, suffix)
	}
}

type deferredChunk struct {
	slotID string
	html   string
	// manifestDelta is the JSON manifest of the islands, engines, hubs and
	// controllers the block registered on its own PageState. It is empty for a
	// block that registered none.
	manifestDelta string
}

// StreamShell writes and flushes <head> and shell HTML immediately without
// blocking on deferred ctx.Defer/ctx.Suspense goroutines or BodyFunc, then
// streams completed deferred fragments out of order as each goroutine finishes.
// Unlike WriteHTML's buffered path, StreamShell skips full-body ETag/304
// derivation so initial bytes reach the client at once.
func StreamShell(w http.ResponseWriter, res HTMLResponse) {
	if w == nil {
		return
	}
	status := res.Status
	if status == 0 {
		status = http.StatusOK
	}
	if session.HasState(res.Request) || (res.Request != nil &&
		(res.Request.Header.Get("Cookie") != "" || res.Request.Header.Get("Authorization") != "")) {
		if res.Cache == nil {
			res.Cache = NewCacheState()
		}
		res.Cache.SetPolicy(NoStoreCache())
	}

	disableCompressedBodyCache(w)

	sharedCacheable := res.Cache.SharedCacheable()
	stripNonce := ""
	if sharedCacheable {
		applySharedCacheSecurityHeaders(w, res.Request)
		stripNonce = res.Nonce
		res.Nonce = ""
	}

	copyHeaders(w.Header(), res.Headers)
	if res.Cache.shouldApply() {
		if policy := res.Cache.policy.headerValue(); policy != "" {
			w.Header().Set("Cache-Control", policy)
		}
		if lm := res.Cache.lastModifiedTime(); !lm.IsZero() {
			w.Header().Set("Last-Modified", lm.Format(http.TimeFormat))
		}
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")

	bpPrefix := basepath.FromRequest(res.Request)
	flusher, _ := w.(http.Flusher)

	renderPart := func(node gosx.Node) string {
		if node.IsZero() {
			return ""
		}
		out := basepath.HTML(bpPrefix, gosx.RenderHTML(node))
		if sharedCacheable {
			out = stripResponseNonceAttribute(out, stripNonce)
		}
		return out
	}

	// Structured Head/Shell/BodyFunc streaming: flush <head> + shell first so
	// stylesheets, preloads, and chrome arrive before BodyFunc or deferred work.
	if !res.Head.IsZero() || !res.Shell.IsZero() || res.BodyFunc != nil {
		res.Deferred.sealOwner()
		shellBlocks := res.Deferred.snapshot()
		shellChunks := startDeferredBlocks(shellBlocks)

		w.WriteHeader(status)
		headHTML := renderPart(res.Head)
		shellHTML := renderPart(res.Shell)

		io.WriteString(w, "<!DOCTYPE html>\n<html>\n<head>\n")
		io.WriteString(w, headHTML)
		io.WriteString(w, "\n</head>\n<body>\n")
		io.WriteString(w, shellHTML)
		if flusher != nil {
			flusher.Flush()
		}

		if res.BodyFunc != nil {
			bodyNode := res.BodyFunc()
			if bodyHTML := renderPart(bodyNode); bodyHTML != "" {
				io.WriteString(w, bodyHTML)
				if flusher != nil {
					flusher.Flush()
				}
			}
		} else if !res.Node.IsZero() {
			if bodyHTML := renderPart(res.Node); bodyHTML != "" {
				io.WriteString(w, bodyHTML)
				if flusher != nil {
					flusher.Flush()
				}
			}
		}

		allBlocks := res.Deferred.snapshot()
		var bodyChunks <-chan deferredChunk
		bodyCount := 0
		if len(allBlocks) > len(shellBlocks) {
			extra := allBlocks[len(shellBlocks):]
			bodyCount = len(extra)
			bodyChunks = startDeferredBlocks(extra)
		}

		drainDeferredPair(w, flusher, res.Nonce, bpPrefix, shellChunks, len(shellBlocks), bodyChunks, bodyCount)
		io.WriteString(w, "\n</body>\n</html>")
		if flusher != nil {
			flusher.Flush()
		}
		return
	}

	// Node-based early shell streaming: launch already-registered deferred
	// goroutines immediately while rendering/flushing the shell prefix.
	res.Deferred.sealOwner()
	blocks := res.Deferred.snapshot()
	chunks := startDeferredBlocks(blocks)

	html := renderPart(res.Node)
	prefix, suffix, marked := splitStreamTail(html)

	w.WriteHeader(status)
	if marked {
		io.WriteString(w, prefix)
	} else {
		io.WriteString(w, html)
	}
	if flusher != nil {
		flusher.Flush()
	}

	drainDeferredChunks(w, flusher, res.Nonce, bpPrefix, chunks, len(blocks))

	if marked {
		io.WriteString(w, suffix)
		if flusher != nil {
			flusher.Flush()
		}
	}
}

func stripResponseNonceAttribute(markup, nonce string) string {
	if nonce == "" {
		return markup
	}
	nonceAttr := gosx.RenderAttrs(gosx.Attrs(gosx.Attr("nonce", nonce)))
	return strings.ReplaceAll(markup, nonceAttr, "")
}

// cacheDigestHTML returns the string that describe the resource representation.
//
// WHY it strips values: a GoSX document embeds the per-request ID in its
// document contract script, and it can embed a per-request
// Content-Security-Policy nonce on every script tag. Both change on every
// request, so a digest over the raw body would never repeat and no conditional
// request could ever match. Neither value describes the resource: a shared cache
// that replayed one client's request ID or nonce to another client would be
// wrong. Remove them, then hash what is left.
func (res HTMLResponse) cacheDigestHTML(html string) string {
	if id := RequestID(res.Request); id != "" {
		html = strings.ReplaceAll(html, id, "")
	}
	for _, value := range res.CacheDigestExclude {
		if value == "" {
			continue
		}
		html = strings.ReplaceAll(html, value, "")
	}
	return html
}

func splitStreamTail(html string) (string, string, bool) {
	before, after, ok := strings.Cut(html, streamTailMarker)
	if !ok {
		return html, "", false
	}
	return before, after, true
}

func startDeferredBlocks(blocks []deferredBlock) <-chan deferredChunk {
	if len(blocks) == 0 {
		return nil
	}
	chunks := make(chan deferredChunk, len(blocks))
	for _, block := range blocks {
		// Fork here, on the goroutine that owns the parent state, not inside the
		// goroutine below: the parent keeps changing while the shell and body
		// render, and a fork inside the goroutine would read it mid-write.
		var state *PageState
		if block.resolveState != nil && block.parent != nil {
			state = block.parent.forkDeferred(block.scope)
		}
		go func(b deferredBlock, state *PageState) {
			html, delta := resolveDeferredHTML(b, state)
			chunks <- deferredChunk{slotID: b.id, html: html, manifestDelta: delta}
		}(block, state)
	}
	return chunks
}

func emitDeferredChunk(w http.ResponseWriter, flusher http.Flusher, nonce, prefix string, chunk deferredChunk) {
	io.WriteString(w, renderDeferredChunkWithManifest(chunk.slotID, basepath.HTML(prefix, chunk.html), chunk.manifestDelta, nonce))
	if flusher != nil {
		flusher.Flush()
	}
}

func drainDeferredChunks(w http.ResponseWriter, flusher http.Flusher, nonce, prefix string, chunks <-chan deferredChunk, count int) {
	for i := 0; i < count; i++ {
		emitDeferredChunk(w, flusher, nonce, prefix, <-chunks)
	}
}

func drainDeferredPair(w http.ResponseWriter, flusher http.Flusher, nonce, prefix string, a <-chan deferredChunk, countA int, b <-chan deferredChunk, countB int) {
	remA, remB := countA, countB
	for remA > 0 || remB > 0 {
		var chA <-chan deferredChunk
		var chB <-chan deferredChunk
		if remA > 0 {
			chA = a
		}
		if remB > 0 {
			chB = b
		}
		select {
		case chunk := <-chA:
			remA--
			emitDeferredChunk(w, flusher, nonce, prefix, chunk)
		case chunk := <-chB:
			remB--
			emitDeferredChunk(w, flusher, nonce, prefix, chunk)
		}
	}
}

func streamDeferredChunksWithBasePath(w http.ResponseWriter, registry *DeferredRegistry, flusher http.Flusher, nonce, prefix string) {
	blocks := registry.snapshot()
	if len(blocks) == 0 {
		return
	}
	chunks := startDeferredBlocks(blocks)
	drainDeferredChunks(w, flusher, nonce, prefix, chunks, len(blocks))
}

// resolveDeferredHTML runs the block's resolver and renders the result. state
// is the block's private PageState for a DeferredStateResolver, nil otherwise.
// The second result is the block's manifest delta; a block that fails, or
// panics, streams its error node and no delta.
func resolveDeferredHTML(block deferredBlock, state *PageState) (string, string) {
	if block.resolve == nil && (block.resolveState == nil || state == nil) {
		return "", ""
	}

	var node gosx.Node
	failed := false
	func() {
		defer func() {
			if recovered := recover(); recovered != nil {
				node = defaultDeferredError(panicError(recovered))
				failed = true
			}
		}()

		var resolved gosx.Node
		var err error
		if block.resolveState != nil {
			resolved, err = block.resolveState(state)
		} else {
			resolved, err = block.resolve()
		}
		if err != nil {
			node = defaultDeferredError(err)
			failed = true
			return
		}
		node = resolved
	}()

	// Render before reading the delta: rendering can still register entries.
	html := gosx.RenderHTML(node)
	if failed {
		return html, ""
	}
	return html, state.manifestDelta()
}

func renderDeferredChunk(slotID, html, nonce string) string {
	return renderDeferredChunkWithManifest(slotID, html, "", nonce)
}

// renderDeferredChunkWithManifest renders the streamed chunk. When delta is not
// empty, the chunk also carries it as an inert JSON script and a second script
// that hands it to window.__gosx.applyManifestDelta once the fragment is in
// the document. If the runtime has not booted yet, the delta waits in
// window.__gosx_manifest_deltas, which the runtime drains when it is ready.
func renderDeferredChunkWithManifest(slotID, html, delta, nonce string) string {
	chunk := renderDeferredChunkFragment(slotID, html, nonce)
	if delta == "" {
		return chunk
	}
	deltaID := slotID + "-manifest"
	scriptNonce := nonceAttr(nonce)
	var b strings.Builder
	b.WriteString(chunk)
	b.WriteString(`<script type="application/json" id=`)
	b.WriteString(strconv.Quote(deltaID))
	b.WriteString(` data-gosx-manifest-delta`)
	b.WriteString(scriptNonce)
	b.WriteString(`>`)
	b.WriteString(strings.ReplaceAll(delta, "<", `\u003c`))
	b.WriteString(`</script><script`)
	b.WriteString(scriptNonce)
	b.WriteString(`>(function(){var el=document.getElementById(`)
	b.WriteString(strconv.Quote(deltaID))
	b.WriteString(`);if(!el){return;}var delta;try{delta=JSON.parse(el.textContent);}catch(e){return;}el.remove();var g=window.__gosx;if(g&&typeof g.applyManifestDelta==="function"){g.applyManifestDelta(delta);return;}(window.__gosx_manifest_deltas=window.__gosx_manifest_deltas||[]).push(delta);})();</script>`)
	return b.String()
}

func renderDeferredChunkFragment(slotID, html, nonce string) string {
	templateID := slotID + "-content"
	// The chunk carries the same nonce the policy header names. Without it a
	// nonce-based Content-Security-Policy blocks the script and the placeholder
	// never resolves.
	scriptNonce := nonceAttr(nonce)
	// Pre-size to roughly the static template (~225 bytes) plus body html.
	var b strings.Builder
	b.Grow(256 + len(html) + len(scriptNonce) + 4*len(templateID) + 2*len(slotID))
	b.WriteString(`<template id=`)
	b.WriteString(strconv.Quote(templateID))
	b.WriteString(` data-gosx-stream-template data-gosx-stream-target=`)
	b.WriteString(strconv.Quote(slotID))
	b.WriteString(`>`)
	b.WriteString(html)
	b.WriteString(`</template><script`)
	b.WriteString(scriptNonce)
	b.WriteString(`>(function(){var slot=document.getElementById(`)
	b.WriteString(strconv.Quote(slotID))
	b.WriteString(`);var tpl=document.getElementById(`)
	b.WriteString(strconv.Quote(templateID))
	b.WriteString(`);if(!slot||!tpl){return;}var content=tpl.content.cloneNode(true);var replaced=false;if(window.__gosx&&window.__gosx.dom&&typeof window.__gosx.dom.replaceFragment==="function"){replaced=window.__gosx.dom.replaceFragment(slot,content)===true;}if(!replaced){slot.replaceWith(content);}tpl.remove();})();</script>`)
	return b.String()
}

func defaultDeferredError(err error) gosx.Node {
	message := "The server could not finish this section."
	if err != nil && err.Error() != "" {
		message = err.Error()
	}
	return gosx.El("div",
		gosx.Attrs(
			gosx.Attr("data-gosx-stream-error", "true"),
		),
		gosx.Text(message),
	)
}
