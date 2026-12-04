// Ported from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
// Changes: literal, source-cited default tables; no execution of pixelcore.

package lit2d

import "testing"

func TestDefaultEnv(t *testing.T) {
	checkPins(t, DefaultEnv(640, 360), []pin{
		{"Sky.Top", [3]float64{0.03, 0.03, 0.03}},    // pixelcore renderer.js:285.
		{"Sky.Bottom", [3]float64{0.05, 0.05, 0.05}}, // pixelcore renderer.js:286.
		{"Sky.Gain", 1.0},                            // pixelcore renderer.js:312.
		{"Sky.Glow.Enabled", false},                  // pixelcore renderer.js:508-510: absent glow is off.
		{"Sky.Glow.X", 0.5},                          // pixelcore renderer.js:288.
		{"Sky.Glow.Y", 0.1},                          // pixelcore renderer.js:288.
		{"Sky.Glow.Radius", 0.6},                     // pixelcore renderer.js:288.
		{"Sky.Glow.Color", [3]float64{}},             // pixelcore renderer.js:287.
		{"Sky.Glow.Levels", int32(3)},                // pixelcore renderer.js:510: enabled-option default.
		{"Sky.Glow.Dither", 0.2},                     // pixelcore renderer.js:511.
		{"Sky.Glow.RadiusY", 0.0},                    // pixelcore renderer.js:511: sentinel for radius inheritance.
		{"Sky.Glow.Ramp", nil},                       // pixelcore renderer.js:507,512.
		{"Ambient.Near", [3]float64{0.3, 0.3, 0.3}},  // pixelcore renderer.js:291.
		{"Ambient.Far", [3]float64{0.4, 0.4, 0.4}},   // pixelcore renderer.js:292.
		{"Ambient.BG", [3]*[3]float64{}},             // pixelcore renderer.js:517-519.
		{"Ambient.Form", 0.0},                        // pixelcore renderer.js:435.
		{"Sun.Enabled", true},                        // pixelcore renderer.js:295.
		{"Sun.Dir", [2]float64{0.35, 0.94}},          // pixelcore renderer.js:298 (travel direction before normalization).
		{"Sun.Color", [3]float64{1, 1, 1}},           // pixelcore renderer.js:296.
		{"Sun.Intensity", 0.6},                       // pixelcore renderer.js:295 (absent sun block).
		{"Sun.Wrap", 0.6},                            // pixelcore renderer.js:303.
		{"Sun.Face", 1.0},                            // pixelcore renderer.js:304.
		{"Sun.ShadowLength", 90.0},                   // pixelcore passes/sun.js:584.
		{"Sun.Softness", 0.5},                        // pixelcore passes/sun.js:587.
		{"Sun.Bias", 0.012},                          // pixelcore passes/sun.js:586.
		{"Sun.Slack", 0.75},                          // pixelcore passes/sun.js:586.
		{"Sun.MaxDist", 48.0},                        // pixelcore passes/sun.js:588.
		{"Sun.CasterMin", 0.24},                      // pixelcore passes/sun.js:588.
		{"Sun.CasterClamp", 0.36},                    // pixelcore passes/sun.js:593; depth.js:44.
		{"Sun.ShadowStrength", 1.0},                  // pixelcore passes/sun.js:594.
		{"Sun.FarFade", [2]float64{0.5750000000000001, 0.6200000000000001}}, // pixelcore passes/sun.js:508,592 (WALL+.015, bgStart).
		{"Sun.FarWellRange", [2]float64{0.05, 0.35}},                        // pixelcore renderer.js:420.
		{"Sun.FarWell", 0.0},                       // pixelcore renderer.js:424.
		{"Sun.FarShadow", 0.15},                    // pixelcore renderer.js:434: enabled-option default.
		{"Sun.FarShadowEnabled", false},            // pixelcore renderer.js:433.
		{"Sun.FarShadowAir", 1.0},                  // pixelcore renderer.js:441.
		{"Sun.Cast.Enabled", true},                 // pixelcore passes/sun.js:596.
		{"Sun.Cast.Self", true},                    // pixelcore passes/sun.js:608.
		{"Sun.Cast.Dist", 160.0},                   // pixelcore passes/sun.js:598.
		{"Sun.Cast.Floor", 0.2},                    // pixelcore passes/sun.js:599.
		{"Sun.Cast.FloorFar", 0.55},                // pixelcore passes/sun.js:604.
		{"Sun.Cast.Spread", 0.06},                  // pixelcore passes/sun.js:600.
		{"Sun.Cast.Near", [2]float64{40, 88}},      // pixelcore passes/sun.js:605.
		{"Sun.Cast.Soak", [2]float64{2.5, 6}},      // pixelcore passes/sun.js:602.
		{"Sun.Cast.TopDist", 160.0},                // pixelcore passes/sun.js:606.
		{"Sun.Cast.CasterDist", 48.0},              // pixelcore passes/sun.js:608.
		{"Sun.Cast.ActorDist", nil},                // pixelcore passes/sun.js:126-130,610: no separate cap.
		{"Sun.Cookie.Cloud", false},                // pixelcore passes/sun.js:627.
		{"Sun.Cookie.Scale", 140.0},                // pixelcore passes/sun.js:612.
		{"Sun.Cookie.Contrast", 0.0},               // pixelcore passes/sun.js:620.
		{"Sun.Cookie.Speed", 0.0},                  // pixelcore passes/sun.js:619.
		{"Sun.Cookie.Coverage", 0.55},              // pixelcore passes/sun.js:613.
		{"Sun.Cookie.Softness", 0.5},               // pixelcore passes/sun.js:622.
		{"Sun.Cookie.Wind", [2]float64{1, 0.25}},   // pixelcore passes/sun.js:617,761.
		{"Sun.Cookie.FPS", 12.0},                   // pixelcore passes/sun.js:614.
		{"Sun.Cookie.Far", 0.0},                    // pixelcore passes/sun.js:601.
		{"Sun.Cookie.Aspect", 1.5},                 // pixelcore passes/sun.js:632.
		{"Sun.Cookie.FarAspect", 3.0},              // pixelcore passes/sun.js:632.
		{"Fog.Enabled", false},                     // pixelcore renderer.js:317: absent fog is off.
		{"Fog.Near", [3]float64{0.21, 0.21, 0.21}}, // pixelcore renderer.js:315.
		{"Fog.Far", [3]float64{0.52, 0.52, 0.52}},  // pixelcore renderer.js:316.
		{"Fog.Density", 0.825},                     // pixelcore renderer.js:317: enabled-option default.
		{"Fog.Start", 0.46},                        // pixelcore renderer.js:317.
		{"Fog.HeightFalloff", 0.0},                 // pixelcore renderer.js:318.
		{"Fog.Mist", 0.0},                          // pixelcore renderer.js:318.
		{"Fog.BaseY", nil},                         // pixelcore renderer.js:319: NaN sentinel becomes optional Go field.
		{"Fog.HeightRange", 360.0},                 // pixelcore renderer.js:319.
		{"Fog.MistScale", 90.0},                    // pixelcore renderer.js:320.
		{"Fog.MistSpeed", 6.0},                     // pixelcore renderer.js:320.
		{"Fog.MistFPS", 10.0},                      // pixelcore renderer.js:429.
		{"Fog.Form", 0.0},                          // pixelcore renderer.js:430.
		{"Fog.Hue", 0.0},                           // pixelcore renderer.js:436.
		{"Fog.KeepShade", 0.0},                     // pixelcore renderer.js:442.
		{"Fog.EmissiveCut", 0.0},                   // pixelcore renderer.js:516.
		{"Fog.Layers", [3]FogLayer{}},              // pixelcore renderer.js:588-594: no band overrides.
		{"Haze.ZNear", 0.5},                        // pixelcore renderer.js:323 (shafts.zNear).
		{"Haze.ZFar", 0.95},                        // pixelcore renderer.js:323 (shafts.zFar).
		{"Haze.Gain", 1.0},                         // pixelcore renderer.js:324 (shafts.gain, enabled-option default).
		{"GI.Intensity", 1.0},                      // pixelcore renderer.js:307.
		{"GI.DepthFalloff", 2.0},                   // pixelcore renderer.js:307.
		{"GI.Normal", 0.7},                         // pixelcore renderer.js:307.
		{"GI.DirSign", 1.0},                        // pixelcore renderer.js:307.
		{"GI.EmissiveGain", 1.0},                   // pixelcore renderer.js:308.
		{"GI.BGGain", 0.3},                         // pixelcore renderer.js:308 (before multiplying by emissiveGain).
		{"GI.LightGain", 0.35},                     // pixelcore renderer.js:309.
		{"GI.Far", 0.55},                           // pixelcore renderer.js:270,403.
		{"GI.Sky", [3]float64{}},                   // pixelcore renderer.js:392,404.
		{"Lights.Enabled", true},                   // pixelcore renderer.js:456.
		{"Lights.K", 3.0},                          // pixelcore renderer.js:456.
		{"Lights.Falloff", 0.55},                   // pixelcore renderer.js:456.
		{"Lights.Cutoff", 2.0},                     // pixelcore renderer.js:457.
		{"Lights.Penumbra", 0.0},                   // pixelcore renderer.js:438.
		{"Lights.Budget", int32(0)},                // pixelcore renderer.js:458: 0 selects POINT_BUDGET.
		{"Lights.Levels", int32(0)},                // pixelcore renderer.js:470.
		{"Lights.Steps", [3][2]float64{{0.635, 1.1}, {0.32, 0.42}, {0.15, 0.15}}}, // pixelcore renderer.js:268,461.
		{"Lights.ShadowMin", 0.0},                      // pixelcore renderer.js:463.
		{"Lights.Soak", 28.0},                          // pixelcore renderer.js:463.
		{"Lights.Shadow", 6.0},                         // pixelcore renderer.js:464.
		{"Lights.Free", 3.0},                           // pixelcore renderer.js:464.
		{"Lights.Normal", 0.3},                         // pixelcore renderer.js:465.
		{"Lights.Stride", 2.0},                         // pixelcore renderer.js:465.
		{"Lights.Tint", [3]float64{1, 1, 1}},           // pixelcore renderer.js:466.
		{"Lights.TintNear", [3]float64{1, 1, 1}},       // pixelcore renderer.js:468.
		{"Lights.Color", nil},                          // pixelcore renderer.js:467.
		{"Lights.Fade", 0.4},                           // pixelcore renderer.js:470.
		{"Lights.Dither", 0.02},                        // pixelcore renderer.js:491.
		{"Lights.Wobble", 0.4},                         // pixelcore renderer.js:498.
		{"Lights.WobbleScale", 9.0},                    // pixelcore renderer.js:499.
		{"Lights.Arrive", -1.0},                        // pixelcore renderer.js:503.
		{"Lights.Breath", 0.02},                        // pixelcore renderer.js:504.
		{"Lights.BreathPeriod", 4.2},                   // pixelcore renderer.js:505.
		{"Lights.Spark.Enabled", true},                 // pixelcore renderer.js:472.
		{"Lights.Spark.K", 0.5},                        // pixelcore renderer.js:472.
		{"Lights.Spark.Reach", 1.5},                    // pixelcore renderer.js:472.
		{"Lights.Spark.Lit", 0.12},                     // pixelcore renderer.js:473.
		{"Lights.Spark.Self", 0.2},                     // pixelcore renderer.js:471.
		{"Lights.Spark.Levels", int32(3)},              // pixelcore renderer.js:492.
		{"Lights.Spark.Dither", 0.1},                   // pixelcore renderer.js:493.
		{"Lights.Spark.Wobble", 0.35},                  // pixelcore renderer.js:498.
		{"Lights.Pool.Enabled", true},                  // pixelcore renderer.js:485.
		{"Lights.Pool.Own", true},                      // pixelcore renderer.js:487.
		{"Lights.Pool.K", 2.2},                         // pixelcore renderer.js:485 (before darkness modulation).
		{"Lights.Pool.Reach", 1.8},                     // pixelcore renderer.js:487.
		{"Lights.Pool.Min", 0.2},                       // pixelcore renderer.js:487.
		{"Lights.Pool.Normal", 0.55},                   // pixelcore renderer.js:499.
		{"Lights.Pool.Levels", int32(0)},               // pixelcore renderer.js:501.
		{"Lights.Pool.Dither", 0.0},                    // pixelcore renderer.js:501.
		{"Lights.Pool.Wobble", 0.4},                    // pixelcore renderer.js:502,498 (inherits lights.wobble).
		{"Lights.Glow.K", 1.0},                         // pixelcore renderer.js:495.
		{"Lights.Glow.Reach", 0.6},                     // pixelcore renderer.js:495.
		{"Shafts.Enabled", false},                      // pixelcore renderer.js:324,423: absent shafts are off.
		{"Shafts.OverlayFar", false},                   // pixelcore renderer.js:325.
		{"Shafts.Intensity", 0.75},                     // pixelcore renderer.js:414 (before multiplying by .4).
		{"Shafts.Color", [3]float64{1, 1, 1}},          // pixelcore renderer.js:415.
		{"Shafts.StreakContrast", 0.26},                // pixelcore renderer.js:417.
		{"Shafts.Levels", int32(3)},                    // pixelcore renderer.js:419.
		{"Shafts.LevelTop", 0.9},                       // pixelcore renderer.js:419.
		{"Shafts.Sky", 1.0},                            // pixelcore renderer.js:437.
		{"Bloom.Enabled", true},                        // pixelcore renderer.js:342.
		{"Bloom.Gain", 1.0},                            // pixelcore renderer.js:342.
		{"Bloom.Threshold", 0.95},                      // pixelcore renderer.js:446.
		{"Bloom.Knee", 0.5},                            // pixelcore passes/bloom.js:350.
		{"Bloom.Intensity", 1.6},                       // pixelcore passes/bloom.js:341.
		{"Bloom.Radius", 10.0},                         // pixelcore passes/bloom.js:360.
		{"Bloom.Halo", 0.1},                            // pixelcore passes/bloom.js:357.
		{"Bloom.Tight", 1.4},                           // pixelcore passes/bloom.js:390.
		{"Bloom.Emissive", 0.8},                        // pixelcore passes/bloom.js:351.
		{"Bloom.Sky", 0.1},                             // pixelcore passes/bloom.js:351.
		{"Bloom.Max", 6.0},                             // pixelcore passes/bloom.js:352.
		{"Bloom.Quant", 0.05},                          // pixelcore renderer.js:597.
		{"Bloom.Hyst", 0.2},                            // pixelcore passes/bloom.js:409.
		{"Bloom.Half", false},                          // pixelcore passes/bloom.js:409.
		{"Bloom.Dither", 0.0},                          // pixelcore passes/bloom.js:413.
		{"Bloom.DitherFar", 0.0},                       // pixelcore passes/bloom.js:413.
		{"Bloom.Land", 0.85},                           // pixelcore renderer.js:273,599.
		{"Bloom.LandGain", 4.0},                        // pixelcore renderer.js:273,599.
		{"Bloom.LandMax", 1.5},                         // pixelcore renderer.js:600.
		{"Bloom.Glow.Points", true},                    // pixelcore passes/bloom.js:373.
		{"Bloom.Glow.Gain", 1.8},                       // pixelcore passes/bloom.js:363.
		{"Bloom.Glow.Radius", 8.0},                     // pixelcore passes/bloom.js:368.
		{"Bloom.Glow.Window", 10.0},                    // pixelcore passes/bloom.js:373.
		{"Bloom.Glow.Threshold", 0.02},                 // pixelcore passes/bloom.js:369.
		{"Bloom.Glow.Knee", 0.04},                      // pixelcore passes/bloom.js:369.
		{"Bloom.Glow.Step", 0.0},                       // pixelcore passes/bloom.js:414.
		{"Bloom.Glow.StepDither", 0.0},                 // pixelcore passes/bloom.js:415.
		{"Grade.Exposure", 1.0},                        // pixelcore renderer.js:328.
		{"Grade.Contrast", 1.0},                        // pixelcore renderer.js:328.
		{"Grade.Saturation", 1.0},                      // pixelcore renderer.js:328.
		{"Grade.Shoulder", 0.6},                        // pixelcore renderer.js:339.
		{"Grade.Tint", [3]float64{1, 1, 1}},            // pixelcore renderer.js:337.
		{"Grade.Dither", 0.03},                         // pixelcore renderer.js:329.
		{"Grade.DitherFar", 0.0},                       // pixelcore renderer.js:597.
		{"Grade.Bands", 0.0},                           // pixelcore renderer.js:312.
		{"AreaGlow.Enabled", true},                     // pixelcore renderer.js:523.
		{"AreaGlow.Pool", false},                       // pixelcore renderer.js:534.
		{"AreaGlow.Color", [3]float64{0.2, 0.2, 0.2}},  // pixelcore renderer.js:159,526.
		{"AreaGlow.Gain", 1.0},                         // pixelcore renderer.js:523.
		{"AreaGlow.Spread", 1.0},                       // pixelcore renderer.js:526.
		{"AreaGlow.Wobble", 0.25},                      // pixelcore renderer.js:527.
		{"AreaGlow.Height", 110.0},                     // pixelcore renderer.js:539.
		{"AreaGlow.BeamWidth", 40.0},                   // pixelcore renderer.js:539 (before half-width conversion).
		{"AreaGlow.PoolWidth", 80.0},                   // pixelcore renderer.js:537 (before half-width conversion).
		{"AreaGlow.OnMaterial", 0.0},                   // pixelcore renderer.js:545.
		{"AreaGlow.Falloff", 1.0},                      // pixelcore renderer.js:546.
		{"AreaGlow.Levels", [3]float64{1, 0.55, 0.25}}, // pixelcore renderer.js:551.
		{"Areas", nil},                                 // pixelcore renderer.js:523-525.
		{"Casters", nil},                               // pixelcore references/framework.md:272: no rectangles until supplied.
		{"DOF.Enabled", false},                         // pixelcore renderer.js:331-336.
		{"DOF.Focus", 0.405},                           // pixelcore renderer.js:334 ((playMin+playMax)/2).
		{"DOF.Range", 0.17500000000000002},             // pixelcore renderer.js:333 ((playMax-playMin)*.5+.02).
		{"DOF.Strength", 0.6},                          // pixelcore renderer.js:335.
		{"WarmCap.Enabled", false},                     // pixelcore renderer.js:448-453.
		{"WarmCap.Clamp", 0.45},                        // pixelcore renderer.js:451: enabled-option default.
		{"WarmCap.Knee", 0.6},                          // pixelcore renderer.js:451.
		{"WarmCap.Ratio", [2]float64{1.15, 1.6}},       // pixelcore renderer.js:452.
		{"Rim.Enabled", false},                         // pixelcore renderer.js:556.
		{"Rim.Plane", false},                           // pixelcore renderer.js:565.
		{"Rim.Line", false},                            // pixelcore renderer.js:582.
		{"Rim.Bloom", false},                           // pixelcore renderer.js:584.
		{"Rim.Gain", 1.0},                              // pixelcore renderer.js:556: enabled-option default.
		{"Rim.Dir", nil},                               // pixelcore renderer.js:558-559: inherit sun direction.
		{"Rim.Color", nil},                             // pixelcore renderer.js:573: inherit sun colour.
		{"Rim.Width", 1.0},                             // pixelcore renderer.js:562.
		{"Rim.PlaneWidth", 2.0},                        // pixelcore renderer.js:164,567.
		{"Rim.MinThick", 10.0},                         // pixelcore renderer.js:164,570.
		{"Rim.Solid", 0.5},                             // pixelcore renderer.js:161,583.
		{"Rim.PlaneSolid", 0.3},                        // pixelcore renderer.js:164,583.
		{"Rim.FG", nil},                                // pixelcore renderer.js:562; nil selects the per-mode default (:571).
		{"Rim.Emissive", 0.0},                          // pixelcore renderer.js:577.
		{"Rim.Glow", 0.0},                              // pixelcore renderer.js:577.
		{"Well", nil},                                  // pixelcore renderer.js:346-348.
		{"Frame", nil},                                 // pixelcore renderer.js:408-412.
		{"ActorLight", nil},                            // pixelcore renderer.js:475.
		{"Toe", nil},                                   // pixelcore renderer.js:478-481.
		{"ToeAlbedo", nil},                             // pixelcore renderer.js:514-516.
		{"PaletteB", nil},                              // pixelcore renderer.js:338.
		{"PaletteMix", 0.0},                            // pixelcore renderer.js:340.
		{"FGLight", 0.1},                               // pixelcore renderer.js:312.
		{"EmissiveGain", 0.5},                          // pixelcore renderer.js:312.
		{"Dark", 0.0},                                  // pixelcore renderer.js:370.
		{"DarkGain", 1.0},                              // pixelcore renderer.js:370.
		{"DarkFar", nil},                               // pixelcore renderer.js:373-374: follows play-plane darkness.
		{"DarkFarGain", 1.0},                           // pixelcore renderer.js:375.
		{"DarkFarRate", 3.5},                           // pixelcore renderer.js:378.
		{"DarkAmbient", 0.6},                           // pixelcore renderer.js:388.
		{"LitClamp", 0.7},                              // pixelcore renderer.js:429.
		{"Occlusion.Fill", 0.6},                        // pixelcore renderer.js:445.
		{"Occlusion.Key", 0.3},                         // pixelcore renderer.js:445.
		{"Loop", 0.0},                                  // pixelcore lightenv.js:130-131 (no loop).
	})
}

func TestEnvironmentResolutionDefaults(t *testing.T) {
	// pixelcore core/scale.js:10-11,63: use the shorter side, including portrait.
	for _, size := range [][2]int{{320, 180}, {270, 480}, {960, 540}} {
		e := DefaultEnv(size[0], size[1])
		k := float64(min(size[0], size[1])) / 360
		for _, p := range []struct{ got, base float64 }{
			{e.Sun.ShadowLength, 90},                           // pixelcore passes/sun.js:584.
			{e.Sun.MaxDist, 48},                                // pixelcore passes/sun.js:588.
			{e.Sun.Cast.Dist, 160},                             // pixelcore passes/sun.js:598.
			{e.Sun.Cast.TopDist, 160},                          // pixelcore passes/sun.js:606.
			{e.Sun.Cast.CasterDist, 48},                        // pixelcore passes/sun.js:608.
			{e.Sun.Cast.Near[0], 40}, {e.Sun.Cast.Near[1], 88}, // pixelcore passes/sun.js:605.
			{e.Sun.Cookie.Scale, 140},                   // pixelcore passes/sun.js:612.
			{e.Fog.MistScale, 90}, {e.Fog.MistSpeed, 6}, // pixelcore renderer.js:320.
			{e.Lights.Soak, 28},                      // pixelcore renderer.js:463.
			{e.Lights.Shadow, 6}, {e.Lights.Free, 3}, // pixelcore renderer.js:464.
			{e.Lights.WobbleScale, 9},                           // pixelcore renderer.js:499.
			{e.Bloom.Radius, 10},                                // pixelcore passes/bloom.js:360.
			{e.Bloom.Glow.Radius, 8}, {e.Bloom.Glow.Window, 10}, // pixelcore passes/bloom.js:368,373.
			{e.AreaGlow.Height, 110}, {e.AreaGlow.BeamWidth, 40}, {e.AreaGlow.PoolWidth, 80}, // pixelcore renderer.js:537-539.
			{e.Rim.MinThick, 10}, // pixelcore renderer.js:570.
		} {
			if p.got != p.base*k {
				t.Errorf("size %v: scaled %v = %v, want %v", size, p.base, p.got, p.base*k)
			}
		}
		if e.Fog.HeightRange != float64(size[1]) || e.Sun.Cast.Soak != [2]float64{2.5, 6} || e.Rim.Width != 1 {
			t.Errorf("size %v: height or unscaled line weights changed", size)
		}
	}
	if got := DefaultSun(640, 360).Intensity; got != 1 { // pixelcore renderer.js:295: present sun block.
		t.Fatalf("explicit sun intensity = %v, want 1", got)
	}
}
