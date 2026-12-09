// Package toast provides an accessible ARIA live-region toast notification
// stack for GoSX browser applications, driven by DOM CustomEvents or direct Go
// calls without leaking JavaScript timers.
package toast

import (
	"context"
	"strings"
	"time"
)

// Tone classifies the visual and ARIA urgency of a toast notification.
type Tone string

const (
	ToneInfo    Tone = "info"
	ToneSuccess Tone = "success"
	ToneWarning Tone = "warning"
	ToneError   Tone = "error"
)

// NormalizeTone returns one of the four canonical toast tones.
func NormalizeTone(raw string) Tone {
	switch Tone(strings.ToLower(strings.TrimSpace(raw))) {
	case ToneSuccess, ToneWarning, ToneError:
		return Tone(strings.ToLower(strings.TrimSpace(raw)))
	default:
		return ToneInfo
	}
}

// Item describes one toast notification.
type Item struct {
	Message string `json:"message"`
	Tone    Tone   `json:"tone,omitempty"`
}

// Config configures a mounted toast Controller.
type Config struct {
	RegionID      string        // defaults to "gosx-toast-region"
	RegionClass   string        // defaults to "studio-toast-region"
	RegionLabel   string        // defaults to "Notifications"
	ItemClass     string        // defaults to "studio-toast"
	MessageClass  string        // defaults to "studio-toast-message"
	DismissClass  string        // defaults to "studio-toast-dismiss"
	ExitingClass  string        // defaults to "is-exiting"
	EventName     string        // DOM CustomEvent name; defaults to "gosx:toast"
	MaxVisible    int           // defaults to 3
	Duration      time.Duration // defaults to 4s
	ExitDuration  time.Duration // defaults to 180ms
	EscapeDismiss bool          // defaults to true when zero Config is normalized via Mount
}

func (c *Config) applyDefaults() {
	if c.RegionID == "" {
		c.RegionID = "gosx-toast-region"
	}
	if c.RegionClass == "" {
		c.RegionClass = "studio-toast-region"
	}
	if c.RegionLabel == "" {
		c.RegionLabel = "Notifications"
	}
	if c.ItemClass == "" {
		c.ItemClass = "studio-toast"
	}
	if c.MessageClass == "" {
		c.MessageClass = "studio-toast-message"
	}
	if c.DismissClass == "" {
		c.DismissClass = "studio-toast-dismiss"
	}
	if c.ExitingClass == "" {
		c.ExitingClass = "is-exiting"
	}
	if c.EventName == "" {
		c.EventName = "gosx:toast"
	}
	if c.MaxVisible <= 0 {
		c.MaxVisible = 3
	}
	if c.Duration <= 0 {
		c.Duration = 4 * time.Second
	}
	if c.ExitDuration <= 0 {
		c.ExitDuration = 180 * time.Millisecond
	}
}

// Controller manages an active ARIA live toast region.
type Controller struct {
	show       func(Item)
	dismissAll func()
	dispose    func()
}

// Show appends a toast to the visible stack.
func (c *Controller) Show(item Item) {
	if c != nil && c.show != nil {
		c.show(item)
	}
}

// DismissAll closes all visible toasts immediately.
func (c *Controller) DismissAll() {
	if c != nil && c.dismissAll != nil {
		c.dismissAll()
	}
}

// Dispose detaches listeners and stops all pending toast timers.
func (c *Controller) Dispose() {
	if c != nil && c.dispose != nil {
		c.dispose()
	}
}

// Mount attaches a toast Controller to the current document.
func Mount(ctx context.Context, cfg Config) *Controller {
	cfg.applyDefaults()
	return mountPlatform(ctx, cfg)
}

// Emit dispatches a bubbling CustomEvent carrying item on document so any
// mounted toast Controller listening for eventName displays it.
func Emit(eventName string, item Item) {
	if strings.TrimSpace(item.Message) == "" {
		return
	}
	if eventName == "" {
		eventName = "gosx:toast"
	}
	item.Tone = NormalizeTone(string(item.Tone))
	emitPlatform(eventName, item)
}
