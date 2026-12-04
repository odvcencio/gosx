// Ported from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
// Source: assets/engine/gfx/depth.js:40-160.
// Changes: ordered Go bands, float64 arithmetic, no shader generation.

package lit2d

import "m31labs.dev/gosx/det"

// SkySnapZ is the painting threshold for the reserved sky byte. DepthByte
// itself does not apply this snap, matching pixelcore's zToByte.
const SkySnapZ = 0.97

// DepthBand is one nominal depth and its parallax factor.
type DepthBand struct {
	Name        string
	Z, Parallax float64
}

// DepthModel contains nominal roles and thresholds. Bands are ordered near to
// far. Custom models must keep roles, thresholds and Bands consistent; building
// and validating arbitrary models is outside the core type contract.
type DepthModel struct {
	Near, Fore, Front, Hero, Actor, Surface, Prop, Wall float64
	BG1, BG2, BG3, Sky                                  float64
	PlayMin, PlayMax, Behind, FrameZ, FullFG            float64
	BGStart, BGSplit1, BGSplit2, SkyZ, AirZ, Far, Tol   float64
	ActorByteMin, ActorByteMax, HeroByteMax             float64
	Bands                                               []DepthBand
}

// DefaultDepth returns an independent copy of pixelcore's default model.
func DefaultDepth() DepthModel {
	d := DepthModel{
		Near: 0.06, Fore: 0.14, Front: 0.30, Hero: 0.36, Actor: 0.38,
		Surface: 0.42, Prop: 0.46, Wall: 0.56,
		BG1: 0.68, BG2: 0.80, BG3: 0.92, Sky: 1,
		FrameZ: 0.18, SkyZ: SkySnapZ, AirZ: 0.5, Tol: 0.045,
	}
	d.PlayMin, d.PlayMax = d.Front-0.05, d.Wall
	d.Behind, d.FullFG = d.Wall+0.02, d.Front-0.02
	d.BGStart = (d.Wall + d.BG1) / 2
	d.BGSplit1, d.BGSplit2 = (d.BG1+d.BG2)/2, (d.BG2+d.BG3)/2
	d.Far = d.BG3
	h, a := float64(DepthByte(d.Hero)), float64(DepthByte(d.Actor))
	d.ActorByteMin, d.ActorByteMax, d.HeroByteMax = h-1, a+1, h+1.5
	d.Bands = []DepthBand{
		{"NEAR", d.Near, 1.25}, {"FORE", d.Fore, 1.10},
		{"FRONT", d.Front, 1}, {"HERO", d.Hero, 1}, {"ACTOR", d.Actor, 1},
		{"SURFACE", d.Surface, 1}, {"PROP", d.Prop, 1}, {"WALL", d.Wall, 1},
		{"BG1", d.BG1, 0.75}, {"BG2", d.BG2, 0.50},
		{"BG3", d.BG3, 0.25}, {"SKY", d.Sky, 0.05},
	}
	return d
}

// DepthByte rounds z*255 and clamps to 1..255. Nonpositive values and NaN
// return 1. Painting should separately snap z >= model.SkyZ to 255.
func DepthByte(z float64) uint8 {
	if !(z > 0) {
		return 1
	}
	if z >= 1 {
		return 255
	}
	return uint8(max(1, det.Round(float64(z*255))))
}

// ByteDepth decodes the depth byte, including 0 (empty) and 255 (sky).
func ByteDepth(b uint8) float64 { return float64(b) / 255 }

// ParallaxOf is the step function whose thresholds lie halfway between bands
// of different parallax. An exact threshold takes the farther band's value.
// A model with no Bands falls back to the play-plane factor of 1.
func (d DepthModel) ParallaxOf(z float64) float64 {
	for i := 0; i+1 < len(d.Bands); i++ {
		b, n := d.Bands[i], d.Bands[i+1]
		if b.Parallax != n.Parallax && z < (b.Z+n.Z)/2 {
			return b.Parallax
		}
	}
	if len(d.Bands) > 0 {
		return d.Bands[len(d.Bands)-1].Parallax
	}
	return 1
}
