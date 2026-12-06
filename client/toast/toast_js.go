//go:build js && wasm

package toast

import (
	"context"
	"strings"
	"sync"
	"syscall/js"
	"time"

	"m31labs.dev/gosx/client/browser"
	"m31labs.dev/gosx/client/jsutil"
)

type entry struct {
	node       browser.Element
	clickL     *browser.Listener
	autoTimer  *time.Timer
	exitTimer  *time.Timer
	closed     bool
}

type runtimeController struct {
	ctx       context.Context
	cancel    context.CancelFunc
	cfg       Config
	doc       browser.Document
	mu        sync.Mutex
	disposed  bool
	entries   []*entry
	customFn  js.Func
	hasCustom bool
	keyL      *browser.Listener
}

func mountPlatform(parent context.Context, cfg Config) *Controller {
	ctx, cancel := context.WithCancel(parent)
	rc := &runtimeController{
		ctx:    ctx,
		cancel: cancel,
		cfg:    cfg,
		doc:    browser.CurrentDocument(),
	}
	rc.ensureRegion()
	rc.bindCustomEvent()
	if cfg.EscapeDismiss {
		rc.keyL = rc.doc.On("keydown", func(e browser.Event) {
			if e.Key() == "Escape" && rc.dismissLatest() {
				e.PreventDefault()
			}
		})
	}
	return &Controller{
		show:       rc.show,
		dismissAll: func() { rc.clearAll() },
		dispose:    rc.dispose,
	}
}

func (rc *runtimeController) bindCustomEvent() {
	rawDoc := js.Global().Get("document")
	if !rawDoc.Truthy() {
		return
	}
	rc.customFn = js.FuncOf(func(_ js.Value, args []js.Value) any {
		if len(args) == 0 || !args[0].Truthy() {
			return nil
		}
		detail := args[0].Get("detail")
		msg, tone := "", ToneInfo
		switch detail.Type() {
		case js.TypeString:
			msg = strings.TrimSpace(detail.String())
		case js.TypeObject:
			if m := detail.Get("message"); m.Type() == js.TypeString {
				msg = strings.TrimSpace(m.String())
			}
			if t := detail.Get("tone"); t.Type() == js.TypeString {
				tone = NormalizeTone(t.String())
			}
		}
		if msg != "" {
			rc.show(Item{Message: msg, Tone: tone})
		}
		return nil
	})
	rc.hasCustom = true
	rawDoc.Call("addEventListener", rc.cfg.EventName, rc.customFn)
}

func (rc *runtimeController) ensureRegion() browser.Element {
	region := rc.doc.ByID(rc.cfg.RegionID)
	if region.Valid() {
		return region
	}
	body := rc.doc.Body()
	if !body.Valid() {
		return browser.Element{}
	}
	region = rc.doc.Create("div")
	region.SetAttr("id", rc.cfg.RegionID)
	region.SetClassName(rc.cfg.RegionClass)
	region.SetAttr("role", "region")
	region.SetAttr("aria-label", rc.cfg.RegionLabel)
	region.SetAttr("aria-live", "polite")
	region.SetAttr("aria-relevant", "additions text")
	body.Append(region)
	return region
}

func (rc *runtimeController) show(item Item) {
	msg := strings.TrimSpace(item.Message)
	if msg == "" {
		return
	}
	tone := NormalizeTone(string(item.Tone))

	rc.mu.Lock()
	if rc.disposed || rc.ctx.Err() != nil {
		rc.mu.Unlock()
		return
	}
	for len(rc.entries) >= rc.cfg.MaxVisible {
		oldest := rc.entries[0]
		rc.mu.Unlock()
		rc.closeEntry(oldest, true)
		rc.mu.Lock()
		if len(rc.entries) > 0 && rc.entries[0] == oldest {
			rc.entries = rc.entries[1:]
		}
	}
	rc.mu.Unlock()

	region := rc.ensureRegion()
	if !region.Valid() {
		return
	}

	toastEl := rc.doc.Create("div")
	toastEl.SetClassName(rc.cfg.ItemClass)
	toastEl.SetAttr("data-toast-tone", string(tone))
	if tone == ToneError || tone == ToneWarning {
		toastEl.SetAttr("role", "alert")
	} else {
		toastEl.SetAttr("role", "status")
	}

	textEl := rc.doc.Create("span")
	textEl.SetClassName(rc.cfg.MessageClass)
	textEl.SetText(msg)

	dismissEl := rc.doc.Create("button")
	dismissEl.SetAttr("type", "button")
	dismissEl.SetClassName(rc.cfg.DismissClass)
	dismissEl.SetAttr("aria-label", "Dismiss notification")
	dismissEl.SetText("×")

	toastEl.Append(textEl, dismissEl)
	region.Append(toastEl)

	e := &entry{node: toastEl}
	e.clickL = dismissEl.On("click", func(browser.Event) {
		rc.closeEntry(e, false)
	})
	e.autoTimer = time.AfterFunc(rc.cfg.Duration, func() {
		rc.closeEntry(e, false)
	})

	rc.mu.Lock()
	if rc.disposed {
		rc.mu.Unlock()
		rc.closeEntry(e, true)
		return
	}
	rc.entries = append(rc.entries, e)
	rc.mu.Unlock()
}

func (rc *runtimeController) dismissLatest() bool {
	rc.mu.Lock()
	if len(rc.entries) == 0 {
		rc.mu.Unlock()
		return false
	}
	latest := rc.entries[len(rc.entries)-1]
	rc.mu.Unlock()
	rc.closeEntry(latest, false)
	return true
}

func (rc *runtimeController) closeEntry(e *entry, immediate bool) {
	if e == nil {
		return
	}
	rc.mu.Lock()
	if e.closed {
		rc.mu.Unlock()
		return
	}
	e.closed = true
	if e.autoTimer != nil {
		e.autoTimer.Stop()
		e.autoTimer = nil
	}
	if e.exitTimer != nil {
		e.exitTimer.Stop()
		e.exitTimer = nil
	}
	for i, candidate := range rc.entries {
		if candidate == e {
			rc.entries = append(rc.entries[:i], rc.entries[i+1:]...)
			break
		}
	}
	rc.mu.Unlock()

	if e.clickL != nil {
		e.clickL.Dispose()
		e.clickL = nil
	}

	if immediate || !e.node.Valid() {
		if e.node.Valid() {
			e.node.Remove()
		}
		return
	}

	e.node.Classes().Add(rc.cfg.ExitingClass)
	e.exitTimer = time.AfterFunc(rc.cfg.ExitDuration, func() {
		if e.node.Valid() {
			e.node.Remove()
		}
	})
}

func (rc *runtimeController) clearAll() {
	rc.mu.Lock()
	snapshot := append([]*entry(nil), rc.entries...)
	rc.mu.Unlock()
	for _, e := range snapshot {
		rc.closeEntry(e, true)
	}
}

func (rc *runtimeController) dispose() {
	rc.cancel()
	rc.mu.Lock()
	if rc.disposed {
		rc.mu.Unlock()
		return
	}
	rc.disposed = true
	hasCustom := rc.hasCustom
	customFn := rc.customFn
	rc.hasCustom = false
	keyL := rc.keyL
	rc.keyL = nil
	rc.mu.Unlock()

	if keyL != nil {
		keyL.Dispose()
	}
	if hasCustom {
		rawDoc := js.Global().Get("document")
		if rawDoc.Truthy() {
			func() {
				defer func() { _ = recover() }()
				rawDoc.Call("removeEventListener", rc.cfg.EventName, customFn)
			}()
		}
		customFn.Release()
	}
	rc.clearAll()
}

func emitPlatform(eventName string, item Item) {
	defer func() { _ = recover() }()
	rawDoc := js.Global().Get("document")
	ctor := js.Global().Get("CustomEvent")
	if !rawDoc.Truthy() || ctor.Type() != js.TypeFunction {
		return
	}
	detail := js.Global().Get("Object").New()
	detail.Set("message", item.Message)
	detail.Set("tone", string(item.Tone))
	initObj := js.Global().Get("Object").New()
	initObj.Set("bubbles", true)
	initObj.Set("detail", detail)
	ev := ctor.New(eventName, initObj)
	jsutil.Call(rawDoc, "dispatchEvent", ev)
}
