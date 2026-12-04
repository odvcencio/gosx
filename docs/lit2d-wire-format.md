# Lit2d wire format, version 1

`render/lit2d.Frame.Encode` produces one little-endian buffer per tick.
`render/lit2d.DecodeFrame` and `client/runtime/lit2d/wire.mts` validate the same
format. The buffer has a 128-byte header, eight fixed class slots, then packed
sections in the order below. There is no implicit alignment or native struct
layout. All unused and reserved bytes are zero. Version 1 rejects unknown
versions, flags and field IDs, nonfinite numbers, bad counts and extra bytes.

This fixes the design's Appendix B proposal: its header grows from 64 to 128
bytes to hold all counts and UI metadata. Sprites grow from 28 to 32 bytes to
preserve G1's 32-bit `AtlasID` and GPU attribute alignment. Static resources
still use the sink's setup calls; their IDs are mount-local.

| Section | Bytes | Contents |
|---|---:|---|
| Header | 128 | Frame, camera, tier, revision, counts, UI bounds |
| Classes | 8 × 24 | Used slots followed by zero slots |
| Sprites | count × 32 | GPU instance records, uploaded unchanged |
| Lights | count × 48 | Three RGBA32F texels per light, uploaded unchanged |
| Layers | count × 32 | Registered layer ID, class, placement, dirty rectangle |
| Casters | count × 16 | Complete world-space sun caster rectangle list |
| Environment deltas | count × 24 | Numeric property replacements |
| Effects | count × 32 | Rect, disc or line overlay records |
| UI | byte count | Tightly packed premultiplied RGBA8 dirty rectangle |

## Header offsets

| Offset | Type | Meaning |
|---:|---|---|
| 0 | 4 bytes | ASCII `L2DF` |
| 4 | u16 | Version, 1 |
| 6 | u16 | Header bytes, 128 |
| 8 | u32 | Total bytes, including header |
| 12 | u32 | Frame index, caller-supplied; may wrap |
| 16 | f64 | Simulation time in seconds |
| 24, 32 | f64 | Camera world x, y |
| 40 | u32 | Camera zoom, 1..2147483647 (also fits wasm32 Go int) |
| 44, 48 | f32 | Shake x, y, in internal pixels; world presentation only |
| 52 | u8 | Quality: high 1, med 2, low 3, flat 4; auto cannot cross the wire |
| 53 | u8 | Used class count, 1..8 |
| 54 | u8 | Sky class index, less than class count |
| 55 | u8 | Reserved, zero |
| 56 | u32 | Environment revision, caller-supplied |
| 60, 64 | u32 | Sprite count, light count (at most 256) |
| 68, 72 | u32 | Layer count, caster count (at most 64) |
| 76, 80 | u32 | Environment delta count, effect count |
| 84 | u32 | UI byte count, equal to width × height × 4 |
| 88, 92 | i32 | UI dirty rectangle x, y; nonnegative |
| 96, 100 | i32 | UI dirty rectangle width, height |
| 104..127 | bytes | Reserved, zero |

UI bounds are all zero when byte count is zero. Positive-area rectangles must
have positive dimensions. Rectangle end coordinates must fit i32. Runtime
resource lookup also checks layer/atlas existence, atlas source bounds, UI
mount bounds and environment revision ordering; those require mount state and
are outside the stateless decoder.

## Record offsets

Offsets in this table are relative to each record's start.

| Record | Offsets and types |
|---|---|
| Class (24) | 0,4: scroll i32; 8,9: Bayer anchor u8; 10: kind u8; 11: zero; 12,16: remainder f32; 20: nominal depth f32 |
| Sprite (32) | 0,4: x,y i32; 8,10,12,14: source x,y,width,height u16; 16: atlas u32; 20: depth u8; 21: flip u8; 22: material u8; 23: emission u8; 24: GI steps u8; 25: occluder u8; 26..27: zero; 28..31: tint RGBA8 |
| Light (48) | 0,4,8,12: x,y,radius,intensity f32; 16,20,24,28: linear r,g,b,aspect f32; 32,36,40,44: kind,GI weight,flags,reserved f32 |
| Layer (32) | 0: ID u32 (index in `Sink.SetLayers`); 4: class u8; 5..7: zero; 8,12: origin x,y i32; 16,20,24,28: dirty x,y,width,height i32 |
| Caster (16) | 0,4,8,12: world x,y,width,height i32 |
| Environment delta (24) | 0: field u16; 2: component count u8; 3: zero; 4,8,12,16: values f32; 20..23: zero |
| Effect (32) | 0: kind u8; 1: blend u8; 2..3: zero; 4,8,12,16,20: x,y,a,b,size f32; 24..27: straight RGBA8; 28..31: zero |

Class kinds are world 0, parallax 1, screen 2. Anchors are 0..3 and remainders
are multiples of 1/4096 in [0,1]. Screen classes have scroll (-1,-1), zero
anchors and zero remainder. Nominal depth is in [0,1]. Class records are
calculated in Go with G1's `ScrollClass.At`, preserving float64 camera math
until the final record. `Frame.Class` deduplicates identical definitions;
the caller assigns layer class indexes and selects the farthest sky class.

Sprite depth is 1..254, material 0..31, GI steps 0..14. Flip bits are X=1, Y=2,
rotate90=4, rotate180=8; combinations compose as G1 specifies. Source dimensions
are positive. Occluder is an arbitrary byte (0 none, 176 form caster, 255 solid).
Tint is straight RGBA8. Atlas albedo/aux/material channels remain in the atlas.

Light kind is plain 0, point 1, spark 2, glow 3. Kind and flags are **numeric
float32 values** (positive zero for zero), not integer bit reinterpretations: flag bit 0 is soft, bit 1
is important. Reserved is positive zero. Radius is positive, intensity and RGB
nonnegative, aspect 0.125..8 and GI weight 0..4. The Go API keeps float64 values;
only wire/GPU rows round to float32. Area-light samples count against 256.
Outlines are closed polygons, sampled at equal-perimeter segment centers;
explicit sample counts are 3..12. Auto spacing uses radius × 0.3 for soft lights
or × 0.15 otherwise, with spacing at least 4 px and count clamped to 3..12.
Intensity is per sample. An over-budget expansion fails atomically.

Effect kinds: rect 0 (`a,b` are positive width,height; size zero), disc 1 (`a`
positive radius; b,size zero), line 2 (`a,b` are world endpoint; size positive
stroke width). Blend is source-over 0 or additive 1. These are transport
contracts; the effect passes are separate renderer work.

## Environment updates and resource lifetime

`SetEnv` supplies the full G1 environment, including optional blocks and
resource references. V1 deltas update these numeric fields; all unused values
are zero. Other fields require `SetEnv`; adding delta IDs requires a schema
revision agreed with both decoders.

| Field ID | Property | Components |
|---:|---|---:|
| 1 | Grade.Exposure | 1 |
| 2 | Grade.Contrast | 1 |
| 3 | Grade.Saturation | 1 |
| 4 | Grade.Tint | 3 |
| 5 | Ambient.Near | 3 |
| 6 | Ambient.Far | 3 |
| 7 | Sun.Dir | 2 |
| 8 | Sun.Color | 3 |
| 9 | Sun.Intensity | 1 |
| 10 | GI.Intensity | 1 |
| 11 | Bloom.Intensity | 1 |
| 12 | Fog.Density | 1 |
| 13 | PaletteMix | 1 |

The layer and caster lists describe the complete submitted frame; omit a
registered layer from the frame to hide it. A layer's empty dirty rectangle
means no art upload. Nonempty rectangles identify art already changed through
the sink's layer-update API, without embedding duplicate texture bytes.
Apply environment deltas in order (last duplicate wins); the header revision
identifies the resulting environment. An omitted delta retains its value.
An omitted UI rectangle retains the UI texture; send transparent pixels to
erase pixels. UI is composed after grade and never shakes, snaps or scrolls.

`Frame.Reset` clears every frame section, all errors, shake and UI update;
index/revision reset to zero and quality to high. Define at least one class,
then set the frame metadata and append records. `Encode` returns borrowed
builder storage valid until the next `Encode`; copy it for retention. Staging
slices and the wire buffer grow to their high-water sizes, then allocate zero
times per repeated frame. Hard limits fail instead of silently dropping data.
The Go decoder also allocates zero times and borrows bytes. The TypeScript
decoder validates records without constructing per-sprite/light objects;
its record accessors allocate objects for tests and inspection only. Runtime
allocation and GPU upload budgets still require measurement in the bridge.

Regenerate Go-produced fixtures with:

```sh
GOWORK=off LIT2D_WRITE_FIXTURES=1 go test ./render/lit2d -run TestWireFixtures
node --test --test-isolation=none client/runtime/lit2d/wire.test.mts
```

## Quality governor timing

`Governor.Frame` takes a displayed wall-time interval; it never reads a clock.
Supply the actual display interval to `NewGovernor`. The slow threshold is
`max(1.11 × display interval, 1.3 × best floor window average)`. A window is
120 frames or 2 s, at least three samples; more than 10% slow frames marks it
slow. Two consecutive slow windows step down high → med → low → flat.
An unsuccessful step (less than 15% improvement) returns to the former tier
and learns a machine baseline, preventing CPU/display-bound oscillation.

High uses five radiance cascades, 1 px probes and a 48 px guard; med uses 2 px
cells with no guard; low uses analytic light pools; flat uses constant ambient.
These meanings and the provisional device start table come from design 4.3.3
and 4.5.3. `StartQuality` selects high/med/low at 320×180/640×360/960×540 on
integrated devices, and med/low/flat on phones, by pixel area. Software rendering
or missing float targets selects flat. These are estimates pending GPU timings.
The caller owns device facts and persistence of the last good tier.

The hysteresis constants come from pixelcore's `assets/engine/gfx/governor.js`
at commit `0f429331b51c02bf42aece0c371ec30704129adc`:

| Rule | Value |
|---|---|
| Emergency floor drop | All current samples ≥66 ms, plus ≥3 samples spanning 1 s or ≥2 spanning 3 s; alternatively one ≥2 s frame before any fast frame on that tier |
| Long frames | Count up to 20 s; cap only the average contribution at 250 ms; verification uses the uncapped mean |
| Hidden page | Explicitly skip the next interval after `Hidden`; gaps >20 s are also skipped |
| Warm-up | Initially 30 frames / 500 ms; switches and scenes 45 frames / 750 ms, whichever ends first |
| Upgrade | Only `NewScene`, after 20 s good windows |
| Failed upgrade | Double wait multiplier, capped at 16× |
| Stable upgrade | More than 8 s good windows resets multiplier to 1× |

**Design discrepancy:** section 4.5.4 proposed ignoring intervals >250 ms, but
the cited source deliberately counts those intervals to detect hopelessly
slow rendering. V1 retains the source's emergency behavior and uses explicit
visibility notification. This choice needs owner sign-off before runtime wiring.
Tier switches signal the host to reset GI history; no resolution changes occur.

The governor and polygon spacing adapt [pixelcore](https://github.com/xikhar/pixelcore),
MIT License, Copyright (c) 2026 Shikhar. See `THIRD_PARTY_NOTICES.md`.
