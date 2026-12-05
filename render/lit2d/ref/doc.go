// Ported from pixelcore, https://github.com/xikhar/pixelcore,
// commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
// Sources: assets/engine/gfx/passes/gbuffer.js, shaders/gbuffer.glsl.js,
// shaders/common.glsl.js (scroll classes, home view).
// Changes: CPU rasteriser; integer-only sky and class rules; textured sprites.

//gosx:deterministic

// Package ref is the CPU reference ("oracle") of the lit2d G-buffer pass and
// the unlit path (mode D). It implements lit2d.Sink. A test feeds a
// lit2d.Frame to an Oracle and gets the three G-buffer targets and the
// snapped final image as plain byte slices. The GPU passes in the browser
// runtime must reproduce those bytes exactly, so every rule below is written
// in whole numbers. The package is for tests and tools; it is not linked into
// the WebAssembly engine.
//
// # Targets
//
// The buffer is BUF = (Width+2) x (Height+2) pixels. Row 0 is the top. The
// extra pixel on each side (lit2d.Padding) lets the present pass shift a class
// by a sub-pixel remainder. View pixel (vx, vy) is buffer pixel (vx+1, vy+1).
// A pixel is "buffer pixel (bx, by)" in every rule below.
//
//	gAlbedo  RGBA8  sRGB r, g, b; a = occluder byte
//	gAux     RGBA8  depth byte, emissive, normal x, normal y (128 = 0)
//	gMat     RG8    material id, baked occlusion
//	gDepth   R8     depth byte (the GPU depth attachment holds byte/255)
//	final    RGBA8  snapped sRGB palette colour; a = scroll class index
//
// Clear values: gAlbedo 0,0,0,0; gAux 0,0,128,128; gMat 0,0; gDepth 255
// (pixelcore passes/gbuffer.js:38-41). The sky then covers every pixel.
//
// # Draw order and depth test
//
// One frame draws, in this order: the sky, the frame's layers in the order the
// frame lists them (the caller lists them far to near, as pixelcore draws
// them, passes/gbuffer.js:446-447), then the frame's sprites in the order the
// frame lists them. Blending is off. A fragment with depth byte z is written
// when z <= the stored depth byte (the GPU's LEQUAL test with fragment depth
// z/255, pixelcore passes/gbuffer.js:439-441). So at equal depth the later
// draw wins. The fragment writes gAlbedo, gAux, gMat and gDepth together.
//
// # Layers
//
// A frame layer names registered art (Sink.SetLayers, index = LayerState.ID),
// a scroll class and an origin. Let s be the class's integer scroll from the
// frame (lit2d.ClassScroll: layer pixel = buffer pixel + s) and o = the
// registered Layer.Origin + LayerState.Origin (a decision of this package:
// the static and per-frame origins add). Buffer pixel (bx, by) shows texel
//
//	tx = bx + s.x - o.x,  ty = by + s.y - o.y
//
// when 0 <= tx < W and 0 <= ty < H of the layer art, and nothing otherwise.
// There is no filtering and no rounding: art moves in whole pixels (rule 1 of
// the design's determinism section; shaders/gbuffer.glsl.js:61-80). A texel
// with depth byte 0 is skipped (discard). Otherwise the fragment copies the
// texel's albedo and aux bytes unchanged, writes gMat = (mat.r, mat.g) when the
// layer has material bytes and (0, 0) when it has none, and has depth
// byte aux.r. The GPU draws a layer as 128 px chunks and skips empty chunks;
// that changes nothing in the output.
//
// # Sprites
//
// A sprite copies the atlas rectangle Src, transformed, to the world position
// (X, Y). The play plane's integer scroll is floor(camera) (the camera's
// zoom, shake and sub-pixel remainder act only at present), so the sprite's
// top-left corner is at
//
//	bx0 = X - floor(cam.X) + 1,  by0 = Y - floor(cam.Y) + 1
//
// (pixelcore batch flush origin, passes/gbuffer.js:424). The Flip bits are
// applied to the source rectangle first (FlipX mirrors left-right, FlipY
// top-bottom), then it turns clockwise by 90 degrees x (Rotate90 ? 1 : 0) +
// 180 degrees x (Rotate180 ? 1 : 0). The destination is Dx x Dy texels, or
// Dy x Dx after an odd number of quarter turns. Destination texel (dx, dy)
// reads source texel (sx, sy) from the rectangle, found by the inverse:
//
//	quarter turns q = 0: u = dx,        v = dy
//	              q = 1: u = dy,        v = sh-1-dx
//	              q = 2: u = sw-1-dx,   v = sh-1-dy
//	              q = 3: u = sw-1-dy,   v = dx
//	sx = FlipX ? sw-1-u : u,   sy = FlipY ? sh-1-v : v
//
// where sw x sh is the source rectangle. A source texel outside the atlas, or
// with atlas depth byte 0, is skipped. Otherwise (decisions of this package,
// because the design leaves the sprite fragment open):
//
//   - depth byte = Sprite.Z, written to gAux.r and gDepth;
//   - albedo rgb = atlas albedo rgb x tint: (a*t + 127) / 255 in integers when
//     Tint.A != 0; Tint.A == 0 (the zero Tint) means no tint. Tint.A is
//     otherwise ignored;
//   - gAlbedo.a = 1 + EmitsGI when EmitsGI > 0 (the "glows with its own light
//     level" bytes of pixelcore batch.js:20-25, and the sprite then never
//     occludes), else Sprite.Occluder when it is not 0, else the atlas texel's
//     alpha. Step 0 of pixelcore ("glows, casts no light") has no sprite
//     encoding;
//   - gAux.g = (atlas emissive * Emission + 127) / 255 (Emission 255 keeps the
//     atlas value, 0 turns emission off);
//   - gAux.b, gAux.a = the atlas normal with the same flips and turns applied
//     to it: a mirrored component n becomes min(255, 256-n), and a quarter
//     turn maps (x, y) to (-y, x) in screen axes;
//   - gMat.r = Sprite.Material when it is not 0, else the atlas material id
//     (0 without atlas material bytes); gMat.g = the atlas baked occlusion
//     (0 without atlas material bytes).
//
// # Sky
//
// The sky is a vertical gradient plus a smooth glow, drawn at depth byte 255
// with albedo alpha 0, aux (255, 0, 128, 128) and mat (0, 0)
// (shaders/gbuffer.glsl.js:34-47). pixelcore evaluates both in floating point
// with pow(), which two GPUs do not agree on, so this package defines the sky
// in whole numbers (see SkyTables): the CPU fills per-column, per-row and
// per-glow tables once per frame, and each pixel is then integer additions,
// one shift and table reads. The positions follow pixelcore's "home view"
// (shaders/common.glsl.js:161-166): the sky belongs to the frame's SkyClass,
// and a pixel at layer position lp is evaluated at
//
//	hv = lp - clamp((lp - half) / par, 0, range) * par
//
// per axis, where lp = buffer pixel + the sky class's scroll, half is half the
// view size, par is the class parallax and range is the camera travel. Both
// come from the registered layers of the sky class: par is the parallax of the
// layer with the greatest Z among them, range = max(0, round((layer size -
// view size) / par)) from that layer; with no such layer par = 1 and range =
// 0. A ScrollScreen sky class has par = 1 and range = 0. Note that the formula
// puts hv at the view centre across the interior of a scrolling layer; this
// package reproduces it as written. Glow Levels, Dither, RadiusY and Ramp are
// not read by pixelcore's G-buffer sky shader, and env.Well scrolling of the
// glow is not implemented.
//
// # Scroll class of a pixel
//
// The unlit path needs each pixel's class (it picks the Bayer anchor and goes
// into final.a). pixelcore compares depth in floating point
// (shaders/common.glsl.js:134-145); here the rule is integer. Let zb be the
// pixel's depth byte, tol = floor(Depth.Tol * 255) (11 for the default model)
// and cz_i = lit2d.DepthByte(class z) for each class of Kind ScrollParallax.
// If zb == 255 the class is the frame's SkyClass. Otherwise start with the
// first ScrollWorld class (class 0 when there is none) and distance tol+1;
// walk the classes in index order and take class i when |zb - cz_i| is
// strictly less than the best distance so far.
//
// # Unlit path (mode D)
//
// final = Snap(grade(gAlbedo)). Grade is the identity here: the albedo is
// already final sRGB colour, and exposure, shoulder, contrast and saturation
// belong to the lit pipeline's float grade (design P9, built in G6), so no
// float operation can break byte equality. Each pixel then takes its
// class (above), its Bayer index k = ((by + anchor.y) & 3) * 4 +
// ((bx + anchor.x) & 3) with the class's dither anchor, and the palette's
// integer snap rule (render/palette GPUSnap.Pixel, design Appendix A). Without
// a palette the albedo passes through. final.a is the class index. The UI
// layer is not composed here: it belongs to present.
//
// # Determinism
//
// All pixel arithmetic is integer. Floating point appears only in per-frame
// table setup, with the det package, and every step there is a correctly
// rounded IEEE operation or a det function, so amd64, arm64 and js/wasm agree.
// The goldens in testdata are compared byte for byte.
package ref
