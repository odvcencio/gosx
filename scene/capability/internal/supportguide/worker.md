## Draw in a web worker

Set `Props.OffscreenWorker` to run the renderer in a worker on a transferred
canvas. The page keeps the scene, controls, picking and DOM layers, and sends
the worker what changed in each frame.

```go
yes := true
props := scene.Props{OffscreenWorker: &yes}
```

The mount sets `data-gosx-scene3d-offscreen="worker"` when the worker draws.
Otherwise the page draws as usual and
`data-gosx-scene3d-offscreen-fallback` says why: the browser has no
OffscreenCanvas, the scene's renderer needs the page (splats, text atlases,
water, deformables, HTML textures, DOM region effects), or the worker failed.
A worker scene cannot use `setFrameDriver`.
