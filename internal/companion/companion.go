// Package companion records which managed-navigation companion scripts a piece
// of HTML needs. It has no HTML parser, so markup can import it in browser
// builds.
package companion

import "strings"

// Set is a bit set of companion features.
type Set uint8

const (
	Reorder Set = 1 << iota
	Transfer
	Countdown
	Cues
)

var names = [...]string{"reorder", "transfer", "countdown", "cues"}

// Has reports whether set includes the companion with this asset name.
func (set Set) Has(name string) bool {
	for i, candidate := range names {
		if candidate == name {
			return set&(1<<i) != 0
		}
	}
	return false
}

// Attr returns the companions that one attribute asks for. name ignores case
// and value is the unescaped attribute value.
func Attr(name, value string) Set {
	if len(name) < len("data-gosx-") || !strings.EqualFold(name[:len("data-gosx-")], "data-gosx-") {
		return 0
	}
	switch strings.ToLower(name[len("data-gosx-"):]) {
	case "reorder":
		if strings.ToLower(strings.TrimSpace(value)) != "false" {
			return Reorder
		}
	case "transfer":
		if strings.ToLower(strings.TrimSpace(value)) != "false" {
			return Transfer
		}
	case "countdown":
		return Countdown
	case "countdown-cue":
		return Cues
	case "watch-effect":
		for _, effect := range strings.Split(value, ",") {
			if strings.HasPrefix(strings.TrimSpace(effect), "cue:") {
				return Cues
			}
		}
	}
	return 0
}
