// @ts-check
// Camera turning (Props.AutoRotate and DragToRotate) and the mount-time camera
// orbit. Ships with the controls chunk.

  const SCENE_TURN_SPEED = Math.PI / 15; // radians a second at ControlRotateSpeed 1: a turn in 30 s

  // A drag turns the camera only while no program takes the drag signals.
  function sceneDragTurnsCamera(props: any) {
    return sceneBool(props.dragToRotate, false) && !String(props.dragSignalNamespace || "").trim();
  }

  // sceneTurnControls turns the camera about the controls target. Orbit controls
  // take the turn as yaw; a fixed camera keeps its own facing and circles with it.
  // A drag in progress holds the camera still.
  function sceneTurnControls(controls: any, radians: number, readSourceCamera: any) {
    if (!controls || controls.active || !radians) return false;
    if (controls.mode === "orbit") {
      syncSceneControlsFromSource(controls, readSourceCamera);
      if (!controls.orbit) return false;
      controls.orbit.yaw += radians;
    } else if (controls.mode === "fixed") {
      const camera = controls.currentCamera(), target = controls.target;
      const x = camera.x - target.x, z = camera.z - target.z, cos = Math.cos(radians), sin = Math.sin(radians);
      controls.camera = Object.assign({}, camera, {
        x: target.x + x * cos + z * sin, z: target.z - x * sin + z * cos, rotationY: sceneNumber(camera.rotationY, 0) + radians,
      });
    } else {
      return false; // a first-person or fly camera is the player's own view
    }
    controls.touched = true;
    return true;
  }

  // sceneSetupTurn finishes a controller: it applies the camera's own orbit,
  // turns it for AutoRotate, and lets a drag turn a scene without controls.
  function sceneSetupTurn(base: any, canvas: any, props: any, readViewport: any, readSourceCamera: any, scheduleRender: any) {
    const controls = base.controller;
    if (!controls) return base;
    if (props.camera && props.camera.orbit) sceneControlsApplyOrbit(controls, props.camera.orbit);
    // ControlRotateSpeed scales the turn. It is not raised to the drag minimum,
    // so that scene.Zero holds the camera still.
    const speed = sceneNumber(props.controlRotateSpeed, 1);
    if (sceneBool(props.autoRotate, false) && !base.advance) {
      let last: number | null = null, source = "";
      // The scene clock stands still while paused and under reduced motion.
      base.advance = function(_delta: any, _now: any, _budget: any, _paused: any, seconds: number) {
        // A camera the program sends replaces the turned one.
        const next = JSON.stringify(sceneRenderCamera(readSourceCamera()));
        if (source && next !== source) controls.touched = false;
        source = next;
        if (last !== null) sceneTurnControls(controls, (seconds - last) * speed * SCENE_TURN_SPEED, readSourceCamera);
        last = seconds;
      };
    }
    if (controls.mode !== "fixed" || !sceneDragTurnsCamera(props) || !canvas) return base;
    let lastX = 0;
    const listeners: Array<[string, any]> = [];
    const listen = (name: string, fn: any) => { canvas.addEventListener(name, fn); listeners.push([name, fn]); };
    const finish = (event: any) => {
      if (!sceneDragMatchesActivePointer(controls, event)) return;
      controls.active = false;
      controls.pointerId = null;
      canvas.style.cursor = "grab";
    };
    canvas.style.cursor = "grab";
    canvas.style.touchAction = "pan-y"; // only a horizontal drag turns, so the page still scrolls
    listen("pointerdown", (event: any) => {
      if (event.defaultPrevented || controls.active || !scenePointerCanStartDrag(controls, event)) return;
      controls.active = true;
      controls.pointerId = event.pointerId;
      lastX = event.clientX;
      canvas.style.cursor = "grabbing";
      try { canvas.setPointerCapture?.(event.pointerId); } catch (_error) {}
      consumeScenePointer(event);
    });
    listen("pointermove", (event: any) => {
      if (!sceneDragMatchesActivePointer(controls, event)) return;
      const width = sceneControlsMetrics(readViewport, props).width;
      const radians = (event.clientX - lastX) / width * Math.PI * sceneControlsRotateSpeed(props) * sceneControlsRotateDirection(props);
      lastX = event.clientX;
      controls.active = false;
      sceneTurnControls(controls, radians, readSourceCamera);
      controls.active = true;
      consumeScenePointer(event);
      scheduleRender("controls");
    });
    for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) listen(name, finish);
    const dispose = base.dispose;
    base.dispose = () => {
      for (const [name, fn] of listeners) canvas.removeEventListener(name, fn);
      canvas.style.cursor = canvas.style.touchAction = "";
      dispose();
    };
    return base;
  }
