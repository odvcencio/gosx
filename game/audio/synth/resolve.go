// Ported from pixelcore (https://github.com/xikhar/pixelcore), commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar.

// Package synth renders deterministic mono float32 placeholder sound effects.
// Render and Cache.Render allocate and belong on a loading/control goroutine,
// never in an audio callback. Returned cached samples must not be modified.
package synth

import "strings"

// Recipe names a one-shot or an eight-second seamless loop bed.
type Recipe string

// Sound is a recipe and its frequency multiplier (not its playback rate).
type Sound struct {
	Recipe Recipe
	Pitch  float64
}

var aliases = map[string]Sound{
	"land_soft": {"land", 1}, "land_heavy": {"land_hard", 1}, "double_jump": {"jump", 1.5}, "wall_jump": {"jump", 1.18},
	"swing": {"whoosh", 1}, "swish": {"whoosh", 1.2}, "throw": {"whoosh", 1.3}, "flap": {"whoosh", .6}, "gust": {"whoosh", .4},
	"footstep": {"step", 1}, "footstep_stone": {"step", 1.2}, "footstep_metal": {"step", 1.6}, "footstep_wood": {"step", 1},
	"footstep_soft": {"step", .8}, "footstep_water": {"splash", 2.2}, "ladder_step": {"step", 1.4},
	"break": {"hit", .8}, "smash": {"hit", .7}, "crumble": {"hit", .6}, "coin": {"pickup", 1.2}, "save": {"pickup", .75},
	"power_on": {"ignite", 1}, "power_up": {"ignite", 1.3}, "ui_pause": {"ui_select", .75}, "ui_open": {"ui_select", 1.25},
	"ui_close": {"ui_back", 1}, "splash_in": {"splash", 1}, "splash_out": {"splash", 1.3}, "drip": {"pickup", 2.2},
	"thunder": {"explosion", .5}, "boom": {"explosion", 1}, "roar": {"growl", .8}, "creak": {"growl", 1.8},
}

// Keep pixelcore's keyword precedence, including the anchored ^ui rule.
var keywords = [...]struct{ words, recipe string }{
	{"step|foot", "step"}, {"jump|bounce|boing|hop", "jump"}, {"land|thud|drop", "land"},
	{"explo|boom|blast|thunder", "explosion"},
	{"swing|whip|swish|whoosh|throw|gust|flap|puff|vent|slash|swipe", "whoosh"},
	{"hit|smash|break|clank|fire|impact|punch|slam|knock", "hit"},
	{"hurt|pain|damage", "hurt"}, {"pickup|chime|coin|gem|collect|get|recover|read", "pickup"},
	{"ignite|light|power|burn|activate", "ignite"}, {"select|confirm|open", "ui_select"}, {"back|cancel|close", "ui_back"},
	{"^ui|move|tick|hover", "ui_move"}, {"dash|charge|rush", "dash"}, {"die|death", "death"},
	{"splash|water|drip|swim", "splash"}, {"blip|talk|voice", "blip"}, {"fail|error|deny", "error"},
	{"roar|growl|rumble|creak", "growl"},
}

// Resolve uses exact recipe, alias, ordered keyword, then a hashed generic.
// Matching is case sensitive; '-' is treated as '_'. The hash matches JS's
// uint32 polynomial over UTF-16: pitch = .7 + (hash % 13) / 12. Collisions
// are possible because pixelcore deliberately uses just thirteen pitches.
func Resolve(id string) (Recipe, float64) {
	for _, r := range shots {
		if normalizedEqual(id, r.name) {
			return Recipe(r.name), 1
		}
	}
	if a, ok := aliases[id]; ok {
		return a.Recipe, a.Pitch
	}
	if strings.ContainsRune(id, '-') {
		for name, a := range aliases {
			if normalizedEqual(id, name) {
				return a.Recipe, a.Pitch
			}
		}
	}
	for _, k := range keywords {
		for word := range strings.SplitSeq(k.words, "|") {
			if (strings.HasPrefix(word, "^") && strings.HasPrefix(id, word[1:])) ||
				(!strings.HasPrefix(word, "^") && strings.Contains(id, word)) {
				return Recipe(k.recipe), 1
			}
		}
	}
	var hash uint32
	for _, r := range id {
		if r == '-' {
			r = '_'
		}
		if r > 0xffff {
			r -= 0x10000
			hash = hash*31 + uint32(0xd800+(r>>10))
			r = 0xdc00 + (r & 0x3ff)
		}
		hash = hash*31 + uint32(r)
	}
	return "generic", .7 + float64(hash%13)/12
}

func normalizedEqual(id, name string) bool {
	if len(id) != len(name) {
		return false
	}
	for i := range id {
		c := id[i]
		if c == '-' {
			c = '_'
		}
		if c != name[i] {
			return false
		}
	}
	return true
}

// ResolveLoop uses exact bed name, then the first contained name in pixelcore's
// order (hum, machine, rain, wind, water, fire), otherwise the soft default bed.
func ResolveLoop(id string) Recipe {
	for _, b := range beds {
		if id == b.name {
			return Recipe(b.name)
		}
	}
	for _, b := range beds[:len(beds)-1] {
		if strings.Contains(id, b.name) {
			return Recipe(b.name)
		}
	}
	return "default"
}

// Variants lists every possible Resolve result, without duplicates, in stable
// order. A player can prepare these during loading to avoid rendering at play.
func Variants() []Sound {
	var out []Sound
	add := func(s Sound) {
		for _, v := range out {
			if v == s {
				return
			}
		}
		out = append(out, s)
	}
	for _, r := range shots {
		add(Sound{Recipe(r.name), 1})
	}
	// Sort alias names so map iteration cannot change preparation order.
	for _, name := range aliasNames() {
		add(aliases[name])
	}
	for i := 0; i < 13; i++ {
		add(Sound{"generic", .7 + float64(i)/12})
	}
	return out
}
