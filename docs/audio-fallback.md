# Procedural audio reference

`game/audio/synth` ports the sound effect recipes and naming tables from
[pixelcore](https://github.com/xikhar/pixelcore), commit
`0f429331b51c02bf42aece0c371ec30704129adc` (MIT License,
Copyright (c) 2026 Shikhar). The samples are placeholders; replace frequently
heard sounds with recorded or designed assets when ready.

`audio.NewSFX` renders nothing and creates no fallback cache. A pool that only
plays decoded assets pays no rendering or buffer-storage cost for placeholders.
On the first missing, pending or failed asset, `SFX.Play` resolves the ID with
`synth.Resolve`, renders and uploads that sound on the calling game goroutine,
then caches the host buffer per (recipe, pitch, sample rate) in that pool. IDs
with the same resolver result share a buffer; other pools have their own cache.
The first miss includes rendering time, which is longer in WASM. Subsequent
plays reuse the buffer. Assets still load in the background; once decoded, the
next play uses the real asset and existing one-shots finish normally.

For a loading screen that must avoid that first-miss cost, warm only the IDs
you expect to need before their real assets are ready:

```go
sfx := audio.NewSFX(mixer, player, audio.SFXConfig{})
if err := sfx.PrepareFallback("jump", "door_slam", "coin_get"); err != nil {
    return err
}
```

`PrepareFallback` renders and uploads synchronously without starting voices or
fetching assets. Repeated IDs and aliases reuse cached results. It returns the
first render or upload/decode error; errors are cached too. Passing no IDs does
nothing. `SFXConfig{DisableFallback: true}` disables both lazy rendering and
warm-up and preserves errors and synchronous loading for missing assets.

`Play` and `PrepareFallback` are control APIs; call them on a game/loading
goroutine, never in an audio callback. The audio worklet renders its own backend;
SFX source-ended callbacks only release voices. Hosts implementing `host.PCMHost`
upload float32 directly. Older custom hosts decode PCM16 WAV on the first miss
or during warm-up and must support that format.

`Resolve(id)` returns `(Recipe, pitch)`. `Render(recipe, pitch, sampleRate)`
returns mono `[]float32` in [-1, 1] or an error. Rates are 8000–192000 Hz and
pitches are 0.1–4. `Cache.Render` retains immutable buffers by recipe, pitch and
rate; `Variants()` enumerates every one-shot resolver result for manual use.
`Recipes()` includes all one-shots and beds; `Duration(recipe)` returns seconds.

## One-shot durations

| Recipe | Seconds | Recipe | Seconds |
| --- | ---: | --- | ---: |
| jump | .12 | land | .16 |
| land_hard | .26 | whoosh | .19 |
| hit | .13 | hurt | .30 |
| pickup | .40 | ignite | .85 |
| ui_move | .06 | ui_select | .19 |
| ui_back | .19 | dash | .22 |
| step | .05 | blip | .05 |
| error | .22 | death | .95 |
| splash | .40 | growl | .62 |
| explosion | .95 | generic | .10 |

Duration is rounded to the nearest sample and does not change with recipe pitch.
Playback rate changes duration through the normal source node.

## Aliases

Exact recipes take precedence. Hyphens become underscores; case is significant.
These are all of pixelcore's built-in aliases. The number multiplies frequency.

| IDs | Recipe × pitch |
| --- | --- |
| land_soft / land_heavy | land × 1 / land_hard × 1 |
| double_jump / wall_jump | jump × 1.5 / 1.18 |
| swing / swish / throw / flap / gust | whoosh × 1 / 1.2 / 1.3 / .6 / .4 |
| footstep / footstep_stone / footstep_metal / footstep_wood / footstep_soft | step × 1 / 1.2 / 1.6 / 1 / .8 |
| footstep_water / ladder_step | splash × 2.2 / step × 1.4 |
| break / smash / crumble | hit × .8 / .7 / .6 |
| coin / save | pickup × 1.2 / .75 |
| power_on / power_up | ignite × 1 / 1.3 |
| ui_pause / ui_open / ui_close | ui_select × .75 / ui_select × 1.25 / ui_back × 1 |
| splash_in / splash_out / drip | splash × 1 / splash × 1.3 / pickup × 2.2 |
| thunder / boom / roar / creak | explosion × .5 / explosion × 1 / growl × .8 / growl × 1.8 |

## Keywords, in priority order

Each row searches for any listed substring, with pitch 1. The first matching
row wins. `^ui` matches only the beginning of the ID.

| Substrings | Recipe |
| --- | --- |
| step, foot | step |
| jump, bounce, boing, hop | jump |
| land, thud, drop | land |
| explo, boom, blast, thunder | explosion |
| swing, whip, swish, whoosh, throw, gust, flap, puff, vent, slash, swipe | whoosh |
| hit, smash, break, clank, fire, impact, punch, slam, knock | hit |
| hurt, pain, damage | hurt |
| pickup, chime, coin, gem, collect, get, recover, read | pickup |
| ignite, light, power, burn, activate | ignite |
| select, confirm, open | ui_select |
| back, cancel, close | ui_back |
| ^ui, move, tick, hover | ui_move |
| dash, charge, rush | dash |
| die, death | death |
| splash, water, drip, swim | splash |
| blip, talk, voice | blip |
| fail, error, deny | error |
| roar, growl, rumble, creak | growl |

Otherwise, `generic` uses pixelcore's uint32 hash over normalized UTF-16 code
units: `h = h*31 + unit`, starting at zero; pitch is `.7 + (h % 13)/12`.
There are thirteen possible pitches, so some unknown IDs share a pitch.

## Loop beds

`ResolveLoop(id)` uses an exact bed name, then searches contained names in this
order: hum, machine, rain, wind, water, fire. Anything else gets `default`.
All beds render eight seconds. Register their PCM with `Player.RegisterBuffer`
using a `host.PCMHost`'s `CreatePCMBuffer` and play with `Loop: true`.
`SFX` remains a one-shot pool and ignores `Playback.Loop`.

| Bed | Filter | Hz | Q | Noise gain | Triangle Hz | Filter LFO Hz / depth Hz |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| hum | lowpass | 260 | 1.2 | .14 | 55 | 0 / 0 |
| machine | lowpass | 320 | 1.5 | .18 | 48 | 3.3 / 80 |
| rain | highpass | 2400 | .5 | .12 | 0 | 0 / 0 |
| wind | bandpass | 520 | .8 | .16 | 0 | .13 / 320 |
| water | lowpass | 900 | .7 | .12 | 0 | .4 / 260 |
| fire | bandpass | 1300 | .6 | .10 | 0 | 7 / 500 |
| default | lowpass | 800 | .6 | .10 | 0 | 0 / 0 |

## Port differences and listening

Go renders finite PCM instead of scheduling WebAudio oscillators. Square and
sawtooth use polyBLEP to reduce aliasing; filters use WebAudio's low/high-pass
Q in dB and bandpass Q as a linear ratio. Frequencies clamp below Nyquist.
Noise uses the same mulberry32 seed (`0x5eed`). Recipe timings, layers, sweeps,
levels, offsets and naming tables are preserved, but samples are not bit-identical
to a browser's built-in oscillators. The sum is scaled only if it would exceed 1.

One-shots fade their last 2 ms to zero. Beds use a 250 ms equal-power overlap
and a 32-sample seam correction; live oscillator/LFO tails cannot be stored in
a finite looping buffer. Music voices and mutable alias registration are outside
this port. GoSX replaces assets on subsequent plays rather than interrupting a
one-shot or briefly waiting for decode. Browser autoplay still requires a gesture.

Fallback selection allocates nothing once that sound is cached. `SFX.Play`
still allocates a voice handle and a single-use host source, as the asset path
does.

Write every recipe to WAV under the shared temporary directory:

```sh
GOWORK=off nice -n 15 go test ./game/audio/synth -run '^TestWriteWAV$' -count=1 -v -args -synth-wav-dir="$TMPDIR/sfx-wav"
```

Each file is mono PCM16 at 48 kHz. Listen at the game's intended volume; numeric
tests establish signal, bounds, duration and join continuity, not sound quality.
