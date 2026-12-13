# Explore deformable materials

In the [deformables demo](/demos/deformable), a rotating brass arm pushes a sheet of cloth against a moving sphere. Turn the camera to see the gap close from the side. This demo needs WebGPU.

## Compare contact and folds

Start with **Hero Cloth**. Use the left and right buttons to orbit, then zoom in on the contact point. **Reset view** restores the camera. With the canvas focused, the arrow keys orbit, plus and minus zoom, and Home resets the view.

Switch to **Cloth Fold** for self-contact. Compare it with **Jelly Drop** to see how a solid volume responds to impact. The [scene definitions](../examples/gosx-docs/app/demos/deformable/scene.go) specify the geometry, constraints, moving colliders and material for each example.

## Separate shading from motion

Choose **Heavy Wool** and **Cyber-Silk Rim**. The blue surface and edge light make the creases easy to follow. Switch to **Brushed Alloy** while keeping the same lighting. The moving highlight makes curvature easier to see. These surface settings change the appearance. The scene preset determines the simulated body.

Copy the URL to share the preset, surface, lighting, checkpoint and solver budget. Reopening it starts the simulation again at the selected settings.

## Compare Eos checkpoints

The demo preloads one FP16 checkpoint, either the default 96-wide NeDO model or its smaller 32-wide counterpart. You can orbit and zoom while the model loads.

For a fair comparison, wait for the scene mount to show `data-gosx-deformable-optimizer="trained"`. If the request fails or takes longer than eight seconds, the demo starts with built-in weights and shows **Using the fallback solver**. A late checkpoint can still take over.

Keep the scene, lighting and iteration count fixed when comparing models. Then fix one model and change the solver iterations. Watch the cloth edge during fast contact for stretching or penetration.

More iterations allow more work per step. The quality ladder can adjust to the device, so the selected budget alone cannot establish frame rate. Use the [Scene3D performance guide](/docs/scene3d-performance) to measure the result.

## Add camera buttons

Set `Controls: scene.ControlOrbit` on the scene props. Put one Scene3D mount and its controls in the same scope. In a GSX page whose loader returns the scene as `data.scene`, use this markup.

```html
<div data-gosx-scene3d-control-scope>
    <Scene3D {...data.scene} />
    <button type="button" data-gosx-scene3d-orbit="left">Orbit left</button>
    <button type="button" data-gosx-scene3d-orbit="right">Orbit right</button>
    <button type="button" data-gosx-scene3d-orbit="reset">Reset view</button>
</div>
```

The same controls also accept `up`, `down`, `zoom-in` and `zoom-out`. Each press uses the camera's orbit limits. Try them on the [orrery](/demos/orrery) with the clock paused.
