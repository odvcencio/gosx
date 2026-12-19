//go:build js && wasm

package draftguard

import (
	"context"
	"net/url"
	"strings"
	"syscall/js"

	"m31labs.dev/gosx/client/browser"
)

type runtimeGuard struct {
	cfg       Config
	doc       browser.Document
	dirty     []browser.Element
	listeners []*browser.Listener
	unloadFn  js.Func
	hasUnload bool
}

func mountPlatform(_ context.Context, cfg Config) *Guard {
	rg := &runtimeGuard{
		cfg: cfg,
		doc: browser.CurrentDocument(),
	}
	rejected := rg.doc.QueryAll(cfg.RejectedSelector)
	for i := 0; i < rejected.Len(); i++ {
		rg.markDirty(rejected.At(i))
	}
	onEdit := func(e browser.Event) {
		target := e.Target()
		if target.Valid() {
			rg.markDirty(target.Closest(cfg.FormSelector))
		}
	}
	rg.listeners = append(rg.listeners,
		rg.doc.On("input", onEdit),
		rg.doc.On("change", onEdit),
		rg.doc.On("submit", rg.onSubmit),
		// The navigation host may have registered its document bubble
		// listener first. It must see a canceled click before starting a fetch.
		rg.doc.On("click", rg.onClick, browser.ListenerOptions{Capture: true}),
	)
	rg.bindBeforeUnload()
	return &Guard{
		markDirty:  rg.markDirty,
		protects:   rg.protects,
		dirtyCount: func() int { return len(rg.dirty) },
		clear:      func() { rg.dirty = nil },
		dispose:    rg.dispose,
	}
}

func (rg *runtimeGuard) bindBeforeUnload() {
	win := js.Global()
	if !win.Truthy() || win.Get("addEventListener").Type() != js.TypeFunction {
		return
	}
	rg.unloadFn = js.FuncOf(func(_ js.Value, args []js.Value) any {
		if len(rg.dirty) > 0 && len(args) > 0 && args[0].Truthy() {
			args[0].Call("preventDefault")
			args[0].Set("returnValue", "")
		}
		return nil
	})
	rg.hasUnload = true
	win.Call("addEventListener", "beforeunload", rg.unloadFn)
}

func (rg *runtimeGuard) markDirty(form browser.Element) {
	if !form.Valid() {
		return
	}
	for _, known := range rg.dirty {
		if known.Equal(form) {
			return
		}
	}
	rg.dirty = append(rg.dirty, form)
	if rg.cfg.StatusID != "" {
		if status := rg.doc.ByID(rg.cfg.StatusID); status.Valid() {
			status.SetText(rg.cfg.DirtyStatusText)
		}
	}
}

func (rg *runtimeGuard) protects(root browser.Element) bool {
	if !root.Valid() {
		return false
	}
	for _, form := range rg.dirty {
		if root.Contains(form) {
			return true
		}
	}
	return false
}

func (rg *runtimeGuard) onSubmit(e browser.Event) {
	form := e.Target()
	if !form.Valid() || form.HasAttr(rg.cfg.DownloadAttr) {
		return
	}
	for _, other := range rg.dirty {
		if !other.Equal(form) {
			if !confirmDialog(rg.cfg.OtherFormConfirmMsg) {
				e.PreventDefault()
				return
			}
			break
		}
	}
	rg.dirty = nil
}

func (rg *runtimeGuard) onClick(e browser.Event) {
	target := e.Target()
	if !target.Valid() {
		return
	}
	anchor := target.Closest("a[href]")
	if !anchor.Valid() || e.CtrlKey() || e.MetaKey() || e.ShiftKey() || e.AltKey() ||
		e.Button() > 0 || anchor.HasAttr("download") || linkTargetKeepsDocument(anchor.Attr("target")) {
		return
	}
	href := anchor.Attr("href")
	if rg.cfg.NewItemHash != "" && href == rg.cfg.NewItemHash {
		id := strings.TrimPrefix(rg.cfg.NewItemHash, "#")
		if details := rg.doc.ByID(id); details.Valid() {
			details.SetOpen(true)
			if rg.cfg.NewItemFocusSelector != "" {
				if input := details.Query(rg.cfg.NewItemFocusSelector); input.Valid() {
					input.Focus()
				}
			}
		}
		return
	}

	loc := browser.CurrentLocation()
	resolved, err := resolveAnchorURL(loc, href)
	if err != nil {
		return
	}
	samePage := resolved.Origin == loc.Origin && resolved.Path == loc.Path && resolved.Search == loc.Search
	reload := samePage && anchor.HasAttr(rg.cfg.ReloadAttr)
	if samePage && !reload {
		return
	}
	if len(rg.dirty) > 0 {
		if !confirmDialog(rg.cfg.LeaveViewConfirmMsg) {
			e.PreventDefault()
			return
		}
		rg.dirty = nil
	}
	if reload {
		e.PreventDefault()
		rawLoc := js.Global().Get("location")
		if rawLoc.Truthy() {
			rawLoc.Set("hash", resolved.Hash)
		}
		browser.Reload()
	}
}

func resolveAnchorURL(loc browser.Location, href string) (browser.Location, error) {
	base, err := url.Parse(loc.Href)
	if err != nil {
		return browser.Location{}, err
	}
	ref, err := url.Parse(href)
	if err != nil {
		return browser.Location{}, err
	}
	u := base.ResolveReference(ref)
	search := ""
	if u.RawQuery != "" {
		search = "?" + u.RawQuery
	}
	hash := ""
	if u.Fragment != "" {
		hash = "#" + u.Fragment
	}
	return browser.Location{
		Href:     u.String(),
		Origin:   u.Scheme + "://" + u.Host,
		Protocol: u.Scheme + ":",
		Host:     u.Host,
		Path:     u.Path,
		Search:   search,
		Hash:     hash,
	}, nil
}

func confirmDialog(msg string) bool {
	win := js.Global()
	if !win.Truthy() || win.Get("confirm").Type() != js.TypeFunction {
		return true
	}
	return win.Call("confirm", msg).Bool()
}

func (rg *runtimeGuard) dispose() {
	for _, l := range rg.listeners {
		l.Dispose()
	}
	rg.listeners = nil
	if rg.hasUnload {
		win := js.Global()
		if win.Truthy() {
			func() {
				defer func() { _ = recover() }()
				win.Call("removeEventListener", "beforeunload", rg.unloadFn)
			}()
		}
		rg.unloadFn.Release()
		rg.hasUnload = false
	}
	rg.dirty = nil
}
