// Ported from pixelcore (https://github.com/xikhar/pixelcore), commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar.

package synth

import "sort"

// A layer is an oscillator or filtered noise burst. Only frequencies marked
// pitched follow the recipe pitch, matching pixelcore's individual calls.
type layer struct {
	kind                          string
	start, f0, f1, duration, peak float64
	attack, q, offset             float64
	pitched                       bool
	lfoHz, lfoDepth               float64
}

func tone(kind string, start, f0, f1, dur, peak, attack float64) layer {
	return layer{kind: kind, start: start, f0: f0, f1: f1, duration: dur, peak: peak, attack: attack, pitched: true}
}

func noise(kind string, f0, f1, q, dur, peak, attack, offset float64, pitched bool) layer {
	return layer{kind: kind, f0: f0, f1: f1, duration: dur, peak: peak, attack: attack, q: q, offset: offset, pitched: pitched}
}

var shots = [...]struct {
	name     string
	duration float64
	layers   []layer
}{
	{"jump", .12, []layer{tone("square", 0, 250, 540, .10, .10, .004), tone("triangle", 0, 500, 1080, .08, .10, .004)}},
	{"land", .16, []layer{tone("sine", 0, 130, 48, .14, .5, .002), noise("lowpass", 900, 220, .7, .07, .22, .003, 0, false)}},
	{"land_hard", .26, []layer{tone("sine", 0, 110, 36, .24, .7, .002), noise("lowpass", 1600, 180, .7, .16, .4, .003, 0, false)}},
	{"whoosh", .19, []layer{noise("bandpass", 700, 3200, 1.4, .17, .5, .03, .31, true)}},
	{"hit", .13, []layer{noise("highpass", 900, 2400, .7, .07, .42, .001, .12, false), tone("square", 0, 210, 80, .09, .22, .001), tone("sine", 0, 95, 50, .12, .4, .001)}},
	{"hurt", .3, []layer{
		{kind: "sawtooth", f0: 330, f1: 110, duration: .28, peak: .2, attack: .004, pitched: true, lfoHz: 28, lfoDepth: 26},
		noise("bandpass", 1200, 400, 1, .16, .22, .002, .5, false)}},
	{"pickup", .4, []layer{tone("sine", 0, 1175, 1175, .22, .2, .002), tone("sine", .06, 1760, 1760, .32, .2, .002), tone("triangle", .06, 3520, 3520, .14, .05, .002)}},
	{"ignite", .85, []layer{noise("bandpass", 240, 2600, .9, .55, .45, .12, .2, false), tone("sine", 0, 196, 392, .7, .22, .15), tone("sine", .22, 784, 784, .5, .12, .01), tone("sine", .30, 1175, 1175, .5, .10, .01)}},
	{"ui_move", .06, []layer{tone("triangle", 0, 700, 700, .045, .22, .002)}},
	{"ui_select", .19, []layer{tone("triangle", 0, 660, 660, .06, .22, .002), tone("triangle", .055, 990, 990, .12, .22, .002)}},
	{"ui_back", .19, []layer{tone("triangle", 0, 560, 560, .06, .2, .002), tone("triangle", .055, 392, 392, .12, .2, .002)}},
	{"dash", .22, []layer{noise("bandpass", 500, 2600, .8, .2, .5, .012, .66, false), tone("sawtooth", 0, 420, 140, .16, .08, .004)}},
	{"step", .05, []layer{noise("lowpass", 1400, 500, .8, .045, .22, .001, .4, true)}},
	{"blip", .05, []layer{tone("square", 0, 440, 420, .04, .09, .002)}},
	{"error", .22, []layer{tone("square", 0, 150, 140, .07, .14, .002), tone("square", .1, 120, 110, .1, .14, .002)}},
	{"death", .95, []layer{tone("sawtooth", 0, 420, 55, .9, .2, .006), tone("sine", 0, 210, 40, .9, .3, .006), noise("lowpass", 3000, 200, .7, .7, .25, .01, .05, false)}},
	{"splash", .4, []layer{noise("lowpass", 3800, 500, .6, .36, .45, .006, .77, true), tone("sine", 0, 300, 90, .12, .2, .002)}},
	{"growl", .62, []layer{
		{kind: "sawtooth", f0: 90, f1: 60, duration: .6, peak: .3, attack: .05, pitched: true, lfoHz: 17, lfoDepth: 14},
		noise("lowpass", 500, 260, 1, .5, .2, .05, .6, false)}},
	{"explosion", .95, []layer{noise("lowpass", 2400, 120, .8, .9, .7, .004, .1, true), tone("sine", 0, 90, 30, .7, .8, .003), noise("highpass", 2500, 1200, .7, .08, .3, .001, .45, false)}},
	{"generic", .1, []layer{tone("sine", 0, 520, 480, .08, .2, .003)}},
}

var beds = [...]struct {
	name, filter                          string
	freq, q, level, tone, lfoHz, lfoDepth float64
}{
	{"hum", "lowpass", 260, 1.2, .14, 55, 0, 0},
	{"machine", "lowpass", 320, 1.5, .18, 48, 3.3, 80},
	{"rain", "highpass", 2400, .5, .12, 0, 0, 0},
	{"wind", "bandpass", 520, .8, .16, 0, .13, 320},
	{"water", "lowpass", 900, .7, .12, 0, .4, 260},
	{"fire", "bandpass", 1300, .6, .1, 0, 7, 500},
	{"default", "lowpass", 800, .6, .1, 0, 0, 0},
}

func aliasNames() []string {
	names := make([]string, 0, len(aliases))
	for name := range aliases {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// Recipes returns the twenty one-shots followed by the seven loop beds.
func Recipes() []Recipe {
	out := make([]Recipe, 0, len(shots)+len(beds))
	for _, r := range shots {
		out = append(out, Recipe(r.name))
	}
	for _, b := range beds {
		out = append(out, Recipe(b.name))
	}
	return out
}

// Duration is the exact buffer duration in seconds (rounded to the nearest
// sample by Render). Unknown recipes return zero; all beds last eight seconds.
func Duration(recipe Recipe) float64 {
	for _, r := range shots {
		if r.name == string(recipe) {
			return r.duration
		}
	}
	for _, b := range beds {
		if b.name == string(recipe) {
			return 8
		}
	}
	return 0
}
