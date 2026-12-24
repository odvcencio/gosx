package preview

import (
	"cmp"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// renderLabel places a label on the screen. It returns ok = false for one that
// lies outside the view.
func renderLabel(label scene.LabelIR, parent *[16]float64, camera engine.RenderCamera, opts Options) (engine.RenderLabel, bool) {
	drift := pageDrift{label.X, label.Y, label.Z, label.ShiftX, label.ShiftY, label.ShiftZ, label.DriftSpeed, label.DriftPhase}
	marginX := max(48, cmp.Or(label.MaxWidth, 180))
	marginY := max(24, 2*max(12, cmp.Or(label.LineHeight, 18)))
	px, py, depth, ok := drift.project(parent, camera, opts)
	if !ok || px < -marginX || px > float64(opts.Width)+marginX || py < -marginY || py > float64(opts.Height)+marginY {
		return engine.RenderLabel{}, false
	}
	return engine.RenderLabel{
		ID: label.ID, Text: label.Text, ClassName: label.ClassName,
		Position: engine.RenderPoint{X: px, Y: py}, Depth: depth, Priority: label.Priority,
		MaxWidth: label.MaxWidth, MaxLines: label.MaxLines, Overflow: label.Overflow,
		Font: label.Font, LineHeight: label.LineHeight, Color: label.Color, Background: label.Background, BorderColor: label.BorderColor,
		OffsetX: label.OffsetX, OffsetY: label.OffsetY, AnchorX: label.AnchorX, AnchorY: label.AnchorY,
		Collision: label.Collision, Occlude: label.Occlude, WhiteSpace: label.WhiteSpace, TextAlign: label.TextAlign,
	}, true
}
