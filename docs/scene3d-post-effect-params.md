# Scene3D post effect parameters

Change a built-in post effect's numbers while the scene runs, without replacing
the chain. Use it for a focus that follows a subject, or an exposure that eases
between two places.

## Follow a subject with depth of field

```go
patch, err := scene.SetPostEffectParamsCommand([]scene.PostEffectPatch{
    {Kind: scene.PostEffectKindDOF, Params: map[string]float64{
        "focusDistance": distanceToSubject, // yards from the camera
        "aperture":      0.02,
    }},
    {Kind: scene.PostEffectKindTonemap, Params: map[string]float64{"exposure": 1.131}},
})
if err != nil {
    return err
}
// One batch per frame: the camera moves and the focus follows it.
commands := []scene.Command{scene.SetCameraCommand(camera), patch}
```

The chain keeps the effects you declared, in the order you declared them. The
browser merges the numbers into the effects it already runs, and the next frame
draws with them. A patch builds no pipeline, shader module or render target.

## What you can change

| Effect | Kind | Parameters (each above zero) |
|---|---|---|
| Depth of field | `scene.PostEffectKindDOF` | `focusDistance`, `aperture`, `maxBlur` |
| Tone mapping | `scene.PostEffectKindTonemap` | `exposure` |

`scene.PatchablePostEffectParams()` returns this list. Everything else on an
effect stays as declared. The tone mapper's `mode` and `contrast` are compiled
into its shader, so a patch cannot change them: change the chain with
`SetPostEffectsCommand` instead.

## What goes wrong

- The call refuses the whole batch, with an error that names the kind and the
  parameter, when a kind is not patchable, a parameter is unknown or would
  change shader text, or a value is not a finite number above zero. Zero is
  refused because an effect's own constructor reads zero as "use the default".
- A patch for a kind the running chain does not hold changes nothing. The
  browser counts it in `data-gosx-scene3d-post-effect-patch-misses` on the
  scene's mount element and warns once in the console, naming the kind.
  `data-gosx-scene3d-post-effect-patches` counts effects patched.
- A patch applies to every effect of that kind in the chain.

Wire value: `scene.CommandSetPostEffectParams` is command 17.
