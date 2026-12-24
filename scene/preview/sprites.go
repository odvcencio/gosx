package preview

import (
	"strings"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/engine"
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

// renderSprite places a sprite on the screen. It returns ok = false for one that
// lies outside the view.
func renderSprite(sprite scene.SpriteIR, parent *[16]float64, camera engine.RenderCamera, opts Options) (engine.RenderSprite, bool) {
	x, y, z := sprite.X, sprite.Y, sprite.Z
	if sprite.ShiftX != 0 || sprite.ShiftY != 0 || sprite.ShiftZ != 0 {
		angle := sprite.DriftPhase + float64(opts.Time*sprite.DriftSpeed)
		x += float64(det.Cos(angle) * sprite.ShiftX)
		y += float64(det.Sin(float64(angle*0.82)+float64(sprite.DriftPhase*0.35)) * sprite.ShiftY)
		z += float64(det.Sin(angle) * sprite.ShiftZ)
	}
	if m := parent; m != nil {
		x, y, z = float64(m[0]*x)+float64(m[4]*y)+float64(m[8]*z)+m[12],
			float64(m[1]*x)+float64(m[5]*y)+float64(m[9]*z)+m[13],
			float64(m[2]*x)+float64(m[6]*y)+float64(m[10]*z)+m[14]
	}
	px, py, depth, ok := bundle.ProjectPoint(camera, opts.Width, opts.Height, x, y, z)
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
