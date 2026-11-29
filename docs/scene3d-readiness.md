# Scene3D readiness

Hold a still picture until the 3D scene behind it can draw everything it needs.
A title screen or a loading screen does this: it shows an image, and takes the
image away when the scene is ready. Without a report from the renderer the page
has to guess ("the models report their bones, plus 60 frames"). The surface now
says.

## Hold a still until the scene is ready

```go
surface := scene.NewSurface("arena")

// A scene that is already drawing before the handler is set has its answer in
// the frame stats.
if stats, err := surface.FrameStats(); err == nil && stats.CompleteFrames > 0 {
    showScene(stats.FailedResources)
    return
}

cancel, err := surface.OnFirstCompleteFrame(func() {
    stats, _ := surface.FrameStats()
    showScene(stats.FailedResources) // FailedResources > 0: some pictures or models never loaded
})
if err != nil {
    return err // a worker-hosted surface cannot subscribe, as FrameStats cannot read
}
defer cancel()
```

`showScene` removes the still. The handler runs once for each start of the
count: once after the mount starts, and again after a graphics context loss or a
renderer swap restarted it.

## What the numbers mean

`FrameStats` gains four fields (zero means not reported):

| Field | Meaning |
|---|---|
| `PendingResources` | What the scene declares that a draw cannot use yet, as of the last frame: textures still loading (a placeholder stands in), models still hydrating, shader programs and pipelines still compiling (shader warmup included), an image-based light still being built. |
| `FailedResources` | What failed for good: a missing file, a decode error, a pipeline that did not validate. It is not pending and never will load. |
| `CompleteFrames` | Frames submitted since the count started in which `PendingResources` was 0. |
| `FirstCompleteFrameMs` | Milliseconds from the start of the count to the first such frame; 0 until it happens. |

"Complete" means settled, not that everything loaded: a page never waits forever
on a file that is not there. Read `FailedResources` to decide what to do with a
scene drawn with placeholders. "Complete" is about the scene's current
declaration: a change that adds a texture or a model raises `PendingResources`
again, and `CompleteFrames` keeps counting only settled frames.

## From the browser

The mount handle's `getFrameStats()` returns the same fields, and the mount
dispatches `gosx:scene3d:first-complete-frame` with
`{ firstCompleteFrameMs, failedResources }` as its detail.

Shader warmup (`Props.shaderWarmup`) keeps its own progress attributes and
event; its pipelines count in `PendingResources` too.

## Limits

- A worker-hosted surface cannot read the mount: `FrameStats` and
  `OnFirstCompleteFrame` return an error there.
- A texture the renderer builds at run time with a compute kernel does not exist
  today, except the image-based light (`Environment.IBL`), which counts as one
  pending resource while it loads.
