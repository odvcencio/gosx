package displaylist

import "testing"

func TestZeroValueEffectDefaults(t *testing.T) {
	b := NewBuilder(320, 240, 1, Color{})
	b.FillRect(Rect{X: 0, Y: 0, W: 100, H: 50}, UniformRadius(4), RGBA(10, 20, 30, 255), 0, Color{}, Gradient{})
	b.BoxShadow(Rect{X: 0, Y: 0, W: 100, H: 50}, UniformRadius(4), RGBA(0, 0, 0, 128), 2, 4, 8, 1)

	cmds := b.Frame().Commands
	if len(cmds) != 2 {
		t.Fatalf("got %d commands, want 2", len(cmds))
	}
	for i, cmd := range cmds {
		if cmd.InsetShadow {
			t.Errorf("cmd[%d].InsetShadow = true, want false", i)
		}
		if cmd.BackdropBlur != 0 {
			t.Errorf("cmd[%d].BackdropBlur = %v, want 0", i, cmd.BackdropBlur)
		}
		if cmd.FilterBlur != 0 {
			t.Errorf("cmd[%d].FilterBlur = %v, want 0", i, cmd.FilterBlur)
		}
		if cmd.FilterBrightness != 0 {
			t.Errorf("cmd[%d].FilterBrightness = %v, want 0", i, cmd.FilterBrightness)
		}
		if cmd.FilterGrayscale != 0 {
			t.Errorf("cmd[%d].FilterGrayscale = %v, want 0", i, cmd.FilterGrayscale)
		}
	}
}

func TestInsetBoxShadow(t *testing.T) {
	b := NewBuilder(200, 100, 2, Color{})
	r := Rect{X: 10, Y: 20, W: 80, H: 40}
	rad := UniformRadius(6)
	c := RGBA(0, 0, 0, 96)

	// Empty rect and transparent color should be ignored.
	b.InsetBoxShadow(Rect{}, rad, c, 1, 2, 4, 0)
	b.InsetBoxShadow(r, rad, Color{}, 1, 2, 4, 0)
	if len(b.Frame().Commands) != 0 {
		t.Fatalf("expected skipped commands, got %d", len(b.Frame().Commands))
	}

	b.InsetBoxShadow(r, rad, c, 1, 2, 6, 3)
	cmds := b.Frame().Commands
	if len(cmds) != 1 {
		t.Fatalf("got %d commands, want 1", len(cmds))
	}
	cmd := cmds[0]
	if cmd.Kind != CmdBoxShadow || !cmd.InsetShadow {
		t.Fatalf("got kind=%v inset=%v, want CmdBoxShadow inset=true", cmd.Kind, cmd.InsetShadow)
	}
	if cmd.Rect != r || cmd.Radii != rad || cmd.Color != c {
		t.Fatalf("geometry/color mismatch: %+v", cmd)
	}
	if cmd.ShadowOffsetX != 1 || cmd.ShadowOffsetY != 2 || cmd.ShadowBlur != 6 || cmd.ShadowSpread != 3 {
		t.Fatalf("shadow params mismatch: %+v", cmd)
	}
	if cmd.Opacity != 1 {
		t.Fatalf("Opacity = %v, want 1", cmd.Opacity)
	}
}

func TestFillRectWithBackdrop(t *testing.T) {
	b := NewBuilder(200, 100, 1, Color{})
	r := Rect{X: 4, Y: 8, W: 120, H: 60}
	rad := UniformRadius(12)
	bg := RGBA(255, 255, 255, 180)
	border := RGBA(255, 255, 255, 64)
	grad := Gradient{Enabled: true, AngleDeg: 180, From: bg, To: RGBA(200, 210, 220, 120)}

	// Empty rect should be skipped.
	b.FillRectWithBackdrop(Rect{}, rad, bg, 1, border, grad, 10)
	if len(b.Frame().Commands) != 0 {
		t.Fatalf("expected empty rect to be skipped, got %d", len(b.Frame().Commands))
	}

	b.FillRectWithBackdrop(r, rad, bg, 1.5, border, grad, 16)
	b.FillRectWithBackdrop(r, rad, bg, 0, Color{}, Gradient{}, -5)

	cmds := b.Frame().Commands
	if len(cmds) != 2 {
		t.Fatalf("got %d commands, want 2", len(cmds))
	}
	if cmds[0].Kind != CmdFillRect || cmds[0].BackdropBlur != 16 || cmds[0].BorderWidth != 1.5 || cmds[0].BorderColor != border || cmds[0].Gradient != grad || cmds[0].Opacity != 1 {
		t.Fatalf("unexpected frosted rect command: %+v", cmds[0])
	}
	if cmds[1].BackdropBlur != 0 {
		t.Fatalf("negative backdrop blur should clamp to 0, got %v", cmds[1].BackdropBlur)
	}
}

func TestSetLastCommandFilter(t *testing.T) {
	b := NewBuilder(200, 100, 1, Color{})

	// Safe no-op on empty builder.
	b.SetLastCommandFilter(4, 1.2, 0.5)
	if len(b.Frame().Commands) != 0 {
		t.Fatalf("expected no-op on empty builder, got %d commands", len(b.Frame().Commands))
	}

	b.FillRect(Rect{X: 0, Y: 0, W: 50, H: 50}, Radii{}, RGBA(100, 100, 100, 255), 0, Color{}, Gradient{})
	b.FillRect(Rect{X: 60, Y: 0, W: 50, H: 50}, Radii{}, RGBA(200, 200, 200, 255), 0, Color{}, Gradient{})

	b.SetLastCommandFilter(6.5, 0, 0.4)
	cmds := b.Frame().Commands
	if cmds[0].FilterBlur != 0 || cmds[0].FilterBrightness != 0 || cmds[0].FilterGrayscale != 0 {
		t.Fatalf("first command should be untouched: %+v", cmds[0])
	}
	if cmds[1].FilterBlur != 6.5 || cmds[1].FilterBrightness != 0 || cmds[1].FilterGrayscale != 0.4 {
		t.Fatalf("unexpected filter values: %+v", cmds[1])
	}

	// Clamping negative blur and out-of-range grayscale.
	b.SetLastCommandFilter(-3, 1.5, 2.0)
	if cmds[1].FilterBlur != 0 || cmds[1].FilterBrightness != 1.5 || cmds[1].FilterGrayscale != 1 {
		t.Fatalf("expected blur=0 brightness=1.5 grayscale=1, got %+v", cmds[1])
	}

	b.SetLastCommandFilter(2, 0.8, -0.5)
	if cmds[1].FilterBlur != 2 || cmds[1].FilterBrightness != 0.8 || cmds[1].FilterGrayscale != 0 {
		t.Fatalf("expected blur=2 brightness=0.8 grayscale=0, got %+v", cmds[1])
	}
}
