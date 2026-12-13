// Package draftguard tracks dirty HTML forms and guards against accidental
// loss of unsaved edits across cross-form submissions, link navigations, and
// browser tab unloads.
package draftguard

import (
	"context"
	"strings"

	"m31labs.dev/gosx/client/browser"
)

// Config configures a mounted unsaved-draft Guard.
type Config struct {
	FormSelector         string // defaults to "form[data-dirty]"
	RejectedSelector     string // defaults to `form[data-rejected-draft="true"]`
	DownloadAttr         string // defaults to "data-download-form"
	ReloadAttr           string // defaults to "data-reload"
	StatusID             string // optional element ID updated to DirtyStatusText on first edit
	DirtyStatusText      string // defaults to "Unsaved changes"
	OtherFormConfirmMsg  string // defaults to "Other forms have unsaved changes. Continue and discard those edits?"
	LeaveViewConfirmMsg  string // defaults to "Discard unsaved edits and leave this view?"
	NewItemHash          string // optional hash (e.g. "#new-project") that opens a <details> element and focuses NewItemFocusSelector
	NewItemFocusSelector string
}

func (c *Config) applyDefaults() {
	if c.FormSelector == "" {
		c.FormSelector = "form[data-dirty]"
	}
	if c.RejectedSelector == "" {
		c.RejectedSelector = `form[data-rejected-draft="true"]`
	}
	if c.DownloadAttr == "" {
		c.DownloadAttr = "data-download-form"
	}
	if c.ReloadAttr == "" {
		c.ReloadAttr = "data-reload"
	}
	if c.DirtyStatusText == "" {
		c.DirtyStatusText = "Unsaved changes"
	}
	if c.OtherFormConfirmMsg == "" {
		c.OtherFormConfirmMsg = "Other forms have unsaved changes. Continue and discard those edits?"
	}
	if c.LeaveViewConfirmMsg == "" {
		c.LeaveViewConfirmMsg = "Discard unsaved edits and leave this view?"
	}
}

// Guard tracks dirty forms in the current document.
type Guard struct {
	markDirty  func(browser.Element)
	protects   func(browser.Element) bool
	dirtyCount func() int
	clear      func()
	dispose    func()
}

// MarkDirty records form as having unsaved edits.
func (g *Guard) MarkDirty(form browser.Element) {
	if g != nil && g.markDirty != nil {
		g.markDirty(form)
	}
}

// Protects reports whether root contains at least one dirty form.
func (g *Guard) Protects(root browser.Element) bool {
	if g != nil && g.protects != nil {
		return g.protects(root)
	}
	return false
}

// DirtyCount returns the number of currently tracked dirty forms.
func (g *Guard) DirtyCount() int {
	if g != nil && g.dirtyCount != nil {
		return g.dirtyCount()
	}
	return 0
}

// Clear resets the dirty form list without prompting.
func (g *Guard) Clear() {
	if g != nil && g.clear != nil {
		g.clear()
	}
}

// Dispose removes all event listeners registered by the Guard.
func (g *Guard) Dispose() {
	if g != nil && g.dispose != nil {
		g.dispose()
	}
}

// linkTargetKeepsDocument reports whether activating a link with the
// given target leaves the current document open. Targets that navigate
// this frame ("", "_self", "_parent", "_top") return false; "_blank" and
// named browsing contexts keep the current document (and its drafts).
func linkTargetKeepsDocument(target string) bool {
	switch strings.ToLower(strings.TrimSpace(target)) {
	case "", "_self", "_parent", "_top":
		return false
	default:
		return true
	}
}

// Mount attaches a draft Guard to the current document.
func Mount(ctx context.Context, cfg Config) *Guard {
	cfg.applyDefaults()
	return mountPlatform(ctx, cfg)
}
