package draftguard

import "testing"

// TestLinkTargetKeepsDocument verifies that links opening a new browsing
// context do not prompt or clear dirty state in the current document,
// while in-frame targets still do.
func TestLinkTargetKeepsDocument(t *testing.T) {
	for _, target := range []string{"_blank", "_BLANK", "preview-frame"} {
		if !linkTargetKeepsDocument(target) {
			t.Errorf("linkTargetKeepsDocument(%q) = false, want true", target)
		}
	}
	for _, target := range []string{"", "_self", "_parent", "_top"} {
		if linkTargetKeepsDocument(target) {
			t.Errorf("linkTargetKeepsDocument(%q) = true, want false", target)
		}
	}
}
