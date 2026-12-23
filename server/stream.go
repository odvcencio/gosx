package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strings"
	"sync/atomic"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/internal/basepath"
	"m31labs.dev/gosx/markup"
	"m31labs.dev/gosx/session"
)

const streamTailMarker = "<!--gosx-stream-tail-->"

const (
	// MaxGlobalDeferredWorkers bounds concurrent deferred resolvers across all
	// StreamShell responses in this process.
	MaxGlobalDeferredWorkers = 64
	maxDeferredWorkers       = 8
	maxDeferredBlocks        = 256
)

var globalDeferredWorkerSlots = make(chan struct{}, MaxGlobalDeferredWorkers)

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
// It renders the node before it touches the response headers when deriving a
// body validator. A conditional request that matches the validator returns 304
// and no body. Ordinary non-cacheable responses without a base path can render
// directly to the writer because they need no complete-body validator.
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

	basePath := basepath.FromRequest(res.Request)
	streaming := res.Deferred != nil && res.Deferred.HasDeferred()
	if streaming {
		disableCompressedBodyCache(w)
	}
	cacheShouldApply, sharedCacheable := false, false
	if res.Cache != nil {
		cacheShouldApply = res.Cache.shouldApply()
		sharedCacheable = res.Cache.SharedCacheable()
	}
	if !streaming && basePath == "" && !cacheShouldApply && !sharedCacheable {
		copyHeaders(w.Header(), res.Headers)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(status)
		_ = markup.RenderHTMLTo(w, res.Node)
		return
	}

	html := basepath.HTML(basePath, gosx.RenderHTML(res.Node))
	if sharedCacheable {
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
	if cacheShouldApply {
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

	ctx := res.streamContext()
	blocks := res.Deferred.snapshot()
	drainDeferredChunks(ctx, w, flusher, res.Nonce, basePath, startDeferredBlocks(ctx, blocks), nil, len(blocks))
	if marked && ctx.Err() == nil {
		io.WriteString(w, suffix)
	}
}

func (res HTMLResponse) streamContext() context.Context {
	if res.Request != nil {
		return res.Request.Context()
	}
	return context.Background()
}

type deferredChunk struct {
	slotID string
	html   string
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

	ctx, cancel := context.WithCancel(res.streamContext())
	defer cancel()
	if ctx.Err() != nil {
		return
	}
	bpPrefix := basepath.FromRequest(res.Request)
	flusher, _ := w.(http.Flusher)

	renderPart := func(node gosx.Node) (string, error) {
		if node.IsZero() {
			return "", nil
		}
		var rendered strings.Builder
		if err := markup.RenderHTMLTo(&rendered, node); err != nil {
			return "", err
		}
		out := basepath.HTML(bpPrefix, rendered.String())
		if sharedCacheable {
			out = stripResponseNonceAttribute(out, stripNonce)
		}
		return out, nil
	}
	writePart := func(node gosx.Node) error {
		if node.IsZero() {
			return nil
		}
		if bpPrefix == "" && !sharedCacheable {
			return markup.RenderHTMLTo(w, node)
		}
		out, err := renderPart(node)
		if err != nil {
			return err
		}
		_, err = io.WriteString(w, out)
		return err
	}

	// Structured Head/Shell/BodyFunc streaming: flush <head> + shell first so
	// stylesheets, preloads, and chrome arrive before BodyFunc or deferred work.
	if !res.Head.IsZero() || !res.Shell.IsZero() || res.BodyFunc != nil {
		shellBlocks := limitDeferredBlocks(res.Deferred.snapshot())
		shellChunks := startDeferredBlocks(ctx, shellBlocks)

		w.WriteHeader(status)

		io.WriteString(w, "<!DOCTYPE html>\n<html>\n<head>\n")
		if err := writePart(res.Head); err != nil {
			return
		}
		io.WriteString(w, "\n</head>\n<body>\n")
		if err := writePart(res.Shell); err != nil {
			return
		}
		if flusher != nil {
			flusher.Flush()
		}

		if ctx.Err() != nil {
			return
		}
		if res.BodyFunc != nil {
			bodyNode := res.BodyFunc()
			if ctx.Err() != nil {
				return
			}
			if err := writePart(bodyNode); err != nil {
				return
			}
			if !bodyNode.IsZero() && flusher != nil {
				flusher.Flush()
			}
		} else if !res.Node.IsZero() {
			if err := writePart(res.Node); err != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
		}

		allBlocks := limitDeferredBlocks(res.Deferred.snapshot())
		var bodyChunks <-chan deferredChunk
		bodyCount := 0
		if len(allBlocks) > len(shellBlocks) {
			extra := allBlocks[len(shellBlocks):]
			bodyCount = len(extra)
			bodyChunks = startDeferredBlocks(ctx, extra)
		}

		drainDeferredChunks(ctx, w, flusher, res.Nonce, bpPrefix, shellChunks, bodyChunks, len(shellBlocks)+bodyCount)
		if ctx.Err() != nil {
			return
		}
		io.WriteString(w, "\n</body>\n</html>")
		if flusher != nil {
			flusher.Flush()
		}
		return
	}

	// Node-based early shell streaming: launch already-registered deferred
	// goroutines immediately while rendering/flushing the shell prefix.
	blocks := limitDeferredBlocks(res.Deferred.snapshot())
	chunks := startDeferredBlocks(ctx, blocks)

	if len(blocks) == 0 && bpPrefix == "" && !sharedCacheable {
		w.WriteHeader(status)
		if err := markup.RenderHTMLTo(w, res.Node); err != nil {
			return
		}
		if flusher != nil {
			flusher.Flush()
		}
		return
	}

	html, err := renderPart(res.Node)
	if err != nil {
		return
	}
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

	drainDeferredChunks(ctx, w, flusher, res.Nonce, bpPrefix, chunks, nil, len(blocks))

	if marked && ctx.Err() == nil {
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
	if !strings.Contains(markup, nonceAttr) {
		return markup
	}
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

func limitDeferredBlocks(blocks []deferredBlock) []deferredBlock {
	if len(blocks) > maxDeferredBlocks {
		return blocks[:maxDeferredBlocks]
	}
	return blocks
}

func startDeferredBlocks(ctx context.Context, blocks []deferredBlock) <-chan deferredChunk {
	if len(blocks) == 0 || ctx.Err() != nil {
		return nil
	}
	workerLimit := min(len(blocks), maxDeferredWorkers)
	workerCount := 0
	for workerCount < workerLimit {
		select {
		case globalDeferredWorkerSlots <- struct{}{}:
			workerCount++
		default:
			goto launchWorkers
		}
	}

launchWorkers:
	if workerCount == 0 {
		chunks := make(chan deferredChunk, 1)
		go func() {
			select {
			case globalDeferredWorkerSlots <- struct{}{}:
			case <-ctx.Done():
				return
			}
			defer func() { <-globalDeferredWorkerSlots }()
			for _, block := range blocks {
				chunk := deferredChunk{slotID: block.id, html: resolveDeferredHTML(block)}
				select {
				case chunks <- chunk:
				case <-ctx.Done():
					return
				}
			}
		}()
		return chunks
	}
	chunks := make(chan deferredChunk, workerCount)
	var next atomic.Int64
	for worker := 0; worker < workerCount; worker++ {
		go func() {
			defer func() { <-globalDeferredWorkerSlots }()
			for ctx.Err() == nil {
				index := int(next.Add(1) - 1)
				if index >= len(blocks) {
					return
				}
				block := blocks[index]
				chunk := deferredChunk{slotID: block.id, html: resolveDeferredHTML(block)}
				select {
				case chunks <- chunk:
				case <-ctx.Done():
					return
				}
			}
		}()
	}
	return chunks
}

// Each source sends exactly one result per block and stays open. A nil
// source disables its select arm when only the shell has deferred work.
func drainDeferredChunks(ctx context.Context, w http.ResponseWriter, flusher http.Flusher, nonce, prefix string, a, b <-chan deferredChunk, remaining int) {
	for remaining > 0 && ctx.Err() == nil {
		var chunk deferredChunk
		select {
		case <-ctx.Done():
			return
		case chunk = <-a:
		case chunk = <-b:
		}
		// Flush a burst together without waiting for another resolver.
		for ctx.Err() == nil {
			io.WriteString(w, renderDeferredChunk(chunk.slotID, basepath.HTML(prefix, chunk.html), nonce))
			remaining--
			if remaining == 0 {
				break
			}
			select {
			case chunk = <-a:
			case chunk = <-b:
			default:
				goto flush
			}
		}
	flush:
		if flusher != nil && ctx.Err() == nil {
			flusher.Flush()
		}
	}
}

func resolveDeferredHTML(block deferredBlock) string {
	if block.resolve == nil {
		return ""
	}

	var node gosx.Node
	func() {
		defer func() {
			if recovered := recover(); recovered != nil {
				node = defaultDeferredError(panicError(recovered))
			}
		}()

		resolved, err := block.resolve()
		if err != nil {
			node = defaultDeferredError(err)
			return
		}
		node = resolved
	}()

	var html strings.Builder
	if err := markup.RenderHTMLTo(&html, node); err != nil {
		return ""
	}
	return html.String()
}

// jsString encodes s as a JSON string literal safe to embed in an inline
// script: encoding/json escapes <, > and & by default, and the result is a
// valid JavaScript string.
func jsString(s string) string {
	encoded, _ := json.Marshal(s)
	return string(encoded)
}

func renderDeferredChunk(slotID, html, nonce string) string {
	templateID := slotID + "-content"
	// The chunk carries the same nonce the policy header names. Without it a
	// nonce-based Content-Security-Policy blocks the script and the placeholder
	// never resolves.
	scriptNonce := nonceAttr(nonce)
	// Pre-size to roughly the static template (~225 bytes) plus body html.
	var b strings.Builder
	b.Grow(256 + len(html) + len(scriptNonce) + 4*len(templateID) + 2*len(slotID))
	b.WriteString(`<template`)
	b.WriteString(gosx.RenderAttrs(gosx.Attrs(
		gosx.Attr("id", templateID),
		gosx.BoolAttr("data-gosx-stream-template"),
		gosx.Attr("data-gosx-stream-target", slotID),
	)))
	b.WriteString(`>`)
	b.WriteString(html)
	b.WriteString(`</template><script`)
	b.WriteString(scriptNonce)
	b.WriteString(`>(function(){var slot=document.getElementById(`)
	b.WriteString(jsString(slotID))
	b.WriteString(`);var tpl=document.getElementById(`)
	b.WriteString(jsString(templateID))
	b.WriteString(`);if(!slot||!tpl){return;}var content=tpl.content.cloneNode(true);var replaced=false;if(window.__gosx&&window.__gosx.dom&&typeof window.__gosx.dom.replaceFragment==="function"){replaced=window.__gosx.dom.replaceFragment(slot,content)===true;}if(!replaced){slot.replaceWith(content);}tpl.remove();})();</script>`)
	return b.String()
}

// PublicError is an error whose text is not fit for a visitor. A streamed
// section shows PublicMessage in its place outside development.
type PublicError interface {
	error
	PublicMessage() string
}

func defaultDeferredError(err error) gosx.Node {
	message := "The server could not finish this section."
	if err != nil {
		log.Printf("[gosx] deferred section error: %v", err)
		var public PublicError
		if !developmentErrorsEnabled() && errors.As(err, &public) {
			message = public.PublicMessage()
		} else if err.Error() != "" {
			message = err.Error()
		}
	}
	return gosx.El("div",
		gosx.Attrs(
			gosx.Attr("data-gosx-stream-error", "true"),
		),
		gosx.Text(message),
	)
}
