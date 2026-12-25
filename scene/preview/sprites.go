package preview

import (
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/internal/sceneaffine"
	"m31labs.dev/gosx/render/bundle"
	"m31labs.dev/gosx/scene"
)

// spriteDefault reads a missing size like the browser runtime, which draws
// nothing smaller than 0.05.
func spriteDefault(value, unset float64) float64 {
	if value == 0 {
		value = unset
	}
	return max(0.05, value)
}

// pageDrift is where a sprite or a label stands and how it floats.
type pageDrift struct{ x, y, z, shiftX, shiftY, shiftZ, speed, phase float64 }

// project returns the pixel and the depth of the anchor.
func (d pageDrift) project(parent *[16]float64, camera engine.RenderCamera, opts Options) (px, py, depth float64, ok bool) {
	at, _, _ := sceneaffine.Motion{Shift: [3]float64{d.shiftX, d.shiftY, d.shiftZ}, DriftSpeed: d.speed, DriftPhase: d.phase}.
		At([3]float64{d.x, d.y, d.z}, [3]float64{}, opts.Time)
	x, y, z := at[0], at[1], at[2]
	if m := parent; m != nil {
		x, y, z = float64(m[0]*x)+float64(m[4]*y)+float64(m[8]*z)+m[12],
			float64(m[1]*x)+float64(m[5]*y)+float64(m[9]*z)+m[13],
			float64(m[2]*x)+float64(m[6]*y)+float64(m[10]*z)+m[14]
	}
	return bundle.ProjectPoint(camera, opts.Width, opts.Height, x, y, z)
}

// renderSprite places a sprite on the screen. It returns ok = false for one that
// lies outside the view.
func renderSprite(sprite scene.SpriteIR, parent *[16]float64, camera engine.RenderCamera, opts Options) (engine.RenderSprite, bool) {
	drift := pageDrift{sprite.X, sprite.Y, sprite.Z, sprite.ShiftX, sprite.ShiftY, sprite.ShiftZ, sprite.DriftSpeed, sprite.DriftPhase}
	px, py, depth, ok := drift.project(parent, camera, opts)
	if !ok {
		return engine.RenderSprite{}, false
	}
	worldWidth := spriteDefault(sprite.Width, 1.25)
	worldHeight, scale := spriteDefault(sprite.Height, worldWidth), spriteDefault(sprite.Scale, 1)
	width, height := bundle.SpriteSize(camera, opts.Width, opts.Height, float64(worldWidth*scale), float64(worldHeight*scale), depth)
	marginX, marginY := max(24, width), max(24, height)
	if width <= 0 || px < -marginX || px > float64(opts.Width)+marginX || py < -marginY || py > float64(opts.Height)+marginY {
		return engine.RenderSprite{}, false
	}
	return engine.RenderSprite{
		ID: sprite.ID, Src: strings.TrimSpace(sprite.Src), ClassName: sprite.ClassName,
		Position: engine.RenderPoint{X: px, Y: py}, Depth: depth, Priority: sprite.Priority,
		Width: width, Height: height, Opacity: defaultOpacity(sprite.Opacity),
		OffsetX: sprite.OffsetX, OffsetY: sprite.OffsetY, AnchorX: sprite.AnchorX, AnchorY: sprite.AnchorY,
		Occlude: sprite.Occlude, Fit: sprite.Fit,
	}, true
}
