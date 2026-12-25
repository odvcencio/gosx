// Package csscolor reads CSS colors as Scene3D does in the browser.
package csscolor

import (
	"math"
	"strconv"
	"strings"
)

// Parse returns the red, green, blue and alpha of a CSS color, each from 0 to 1.
//
// It reads hex colors with 3, 4, 6 or 8 digits, rgb(), hsl(), hwb(), the color names
// and transparent. ok is false for anything else. That includes lab(), oklch() and
// color(), which the browser renderers do not read either.
func Parse(value string) (rgba [4]float64, ok bool) {
	value = strings.TrimSpace(value)
	if hex, isHex := strings.CutPrefix(value, "#"); isHex {
		return parseHex(hex)
	}
	if name, list, isCall := strings.Cut(value, "("); isCall {
		return parseCall(strings.ToLower(name), strings.ToLower(strings.TrimSuffix(list, ")")))
	}
	return parseName(value)
}

// parseHex allocates nothing, because the renderer reads its colors in every frame.
func parseHex(hex string) (rgba [4]float64, ok bool) {
	digits := 2
	if len(hex) == 3 || len(hex) == 4 {
		digits = 1
	} else if len(hex) != 6 && len(hex) != 8 {
		return rgba, false
	}
	rgba[3] = 1
	for c := range len(hex) / digits {
		value := 0
		for _, digit := range []byte(hex[c*digits : (c+1)*digits]) {
			switch {
			case digit >= '0' && digit <= '9':
				value = value*16 + int(digit-'0')
			case digit >= 'a' && digit <= 'f':
				value = value*16 + int(digit-'a') + 10
			case digit >= 'A' && digit <= 'F':
				value = value*16 + int(digit-'A') + 10
			default:
				return [4]float64{}, false
			}
		}
		if digits == 1 {
			value *= 17
		}
		rgba[c] = float64(value) / 255
	}
	return rgba, true
}

func parseCall(name, list string) (rgba [4]float64, ok bool) {
	parts := strings.FieldsFunc(list, func(c rune) bool { return c == ',' || c == '/' || c == ' ' || c == '\t' || c == '\n' })
	if len(parts) != 3 && len(parts) != 4 {
		return rgba, false
	}
	alpha := 1.0
	if len(parts) == 4 {
		if alpha, ok = parseNumber(parts[3], 1); !ok {
			return rgba, false
		}
	}
	var numbers [3]float64
	switch name {
	case "rgb", "rgba":
		for c := range numbers {
			if numbers[c], ok = parseNumber(parts[c], 255); !ok {
				return rgba, false
			}
			numbers[c] /= 255
		}
	case "hsl", "hsla", "hwb":
		hue, ok := parseHue(parts[0])
		if !ok {
			return rgba, false
		}
		var amounts [2]float64
		for i := range amounts {
			if amounts[i], ok = parseNumber(parts[i+1], 100); !ok {
				return rgba, false
			}
			amounts[i] = unit(amounts[i] / 100)
		}
		if name == "hwb" {
			numbers = fromHWB(hue, amounts[0], amounts[1])
		} else {
			numbers = fromHSL(hue, amounts[0], amounts[1])
		}
	default:
		return rgba, false
	}
	for c, number := range numbers { // a canvas answers in whole bytes
		rgba[c] = math.Round(unit(number)*255) / 255
	}
	rgba[3] = unit(alpha)
	return rgba, true
}

// parseNumber reads a number, or a percentage of whole.
func parseNumber(text string, whole float64) (float64, bool) {
	if text == "none" {
		return 0, true
	}
	digits, percent := strings.CutSuffix(text, "%")
	number, err := strconv.ParseFloat(digits, 64)
	if err != nil || math.IsNaN(number) || math.IsInf(number, 0) {
		return 0, false
	}
	if percent {
		number = number / 100 * whole
	}
	return number, true
}

// parseHue returns an angle in turns, from 0 to 1.
func parseHue(text string) (float64, bool) {
	turn := 360.0
	for _, unit := range []struct {
		name string
		turn float64
	}{{"deg", 360}, {"grad", 400}, {"rad", 2 * math.Pi}, {"turn", 1}} {
		if digits, found := strings.CutSuffix(text, unit.name); found {
			text, turn = digits, unit.turn
			break
		}
	}
	number, ok := parseNumber(text, math.NaN())
	if !ok || math.IsNaN(number) {
		return 0, false
	}
	number /= turn
	return number - math.Floor(number), true
}

func fromHSL(hue, saturation, lightness float64) (rgb [3]float64) {
	reach := float64(saturation * min(lightness, 1-lightness))
	for c, shift := range [3]float64{0, 8, 4} {
		k := math.Mod(shift+float64(hue*12), 12)
		rgb[c] = lightness - float64(reach*max(-1, min(k-3, 9-k, 1)))
	}
	return rgb
}

func fromHWB(hue, white, black float64) (rgb [3]float64) {
	if white+black >= 1 {
		gray := white / (white + black)
		return [3]float64{gray, gray, gray}
	}
	rgb = fromHSL(hue, 1, 0.5)
	for c := range rgb {
		rgb[c] = float64(rgb[c]*(1-white-black)) + white
	}
	return rgb
}

func unit(v float64) float64 { return max(0, min(1, v)) }

func parseName(name string) (rgba [4]float64, ok bool) {
	if name == "" {
		return rgba, false
	}
	for i := range len(name) {
		if c := name[i] | 0x20; c < 'a' || c > 'z' {
			return rgba, false
		}
	}
	name = strings.ToLower(name)
	if name == "transparent" {
		return rgba, true
	}
	// Every entry is " name#rrggbb".
	for rest := names; ; {
		at := strings.Index(rest, name)
		if at < 0 {
			return rgba, false
		}
		end := at + len(name)
		if at > 0 && rest[at-1] == ' ' && rest[end] == '#' {
			return parseHex(rest[end+1 : end+7])
		}
		rest = rest[end:]
	}
}
