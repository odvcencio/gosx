// mount-live-events.ts — hub events for a mounted scene.

// createSceneAudioCues returns the dedicated "audio" hub-event delivery path
// documented on scene.AudioCue (scene/audio.go): it lets any
// server-driven scene fire a sample-clip or synth cue independent of
// the fight-specific hub input controller's own hard-coded tick
// parsing (createHubInputController.onHubMessage, 30-tail.js), which
// remains untouched. window.__gosx.audio and window.__gosx.arcadeAudio
// are looked up dynamically (not imported) because this file is also
// compiled standalone into bootstrap-feature-scene3d.js, which does not
// itself carry either engine's source — both are expected to already
// be installed on window by whatever base runtime bundle loaded first,
// same as the pre-existing props.audio manifest wiring in the mount.
function createSceneAudioCues() {
  // De-dupes by AudioCue.Seq (scene/audio.go), mirroring the fight demo's own
  // lastFeedbackSeq check in 30-tail.js's onHubMessage — a cue redelivered on
  // an unchanged seq is a no-op here.
  let lastSeq = 0;
  return function applySceneAudioCue(data: any) {
    const cue = data && typeof data === "object" ? data : null;
    if (!cue) {
      return;
    }
    const seq = Math.floor(sceneNumber(cue.seq, 0));
    if (seq > 0) {
      if (seq === lastSeq) {
        return;
      }
      lastSeq = seq;
    }
    const clip = typeof cue.clip === "string" ? cue.clip.trim() : "";
    const gosxAudio = window.__gosx && window.__gosx.audio;
    if (clip && gosxAudio && typeof gosxAudio.play === "function") {
      gosxAudio.play(clip, {
        volume: cue.volume,
        rate: cue.rate,
        loop: cue.loop,
        bus: cue.bus,
        pan: cue.pan,
        position: cue.position,
        handle: cue.handle,
      });
      return;
    }
    const arcadeAudio = window.__gosx && window.__gosx.arcadeAudio;
    if (!arcadeAudio) {
      return;
    }
    const synthOptions = { intensity: cue.intensity, pan: cue.pan, depth: cue.depth, rate: cue.rate, bus: cue.bus };
    if (cue.patch && typeof cue.patch === "object" && typeof arcadeAudio.playPatch === "function") {
      arcadeAudio.playPatch(cue.patch, synthOptions);
      return;
    }
    const name = typeof cue.cue === "string" ? cue.cue.trim() : "";
    if (name && name !== "none" && typeof arcadeAudio.play === "function") {
      arcadeAudio.play(name, synthOptions);
    }
  };
}

// observeSceneHubEvents hands each gosx:hub:event to the scene. Motion events
// wait for the next display frame, and only the last one before it counts. The
// returned function stops listening.
function observeSceneHubEvents(disposed: () => boolean, playCue: (data: any) => void, apply: (name: string, data: any, reason: string) => void): () => void {
  let pendingMotionData: any = null;
  let pendingMotionHandle: any = null;
  function flushPendingMotionEvent() {
    const data = pendingMotionData;
    pendingMotionHandle = pendingMotionData = null;
    if (!disposed() && data) apply("motion", data, "hub-motion");
  }
  const listener = function(event: any) {
    if (disposed()) {
      return;
    }
    const detail = event && event.detail && typeof event.detail === "object" ? event.detail : null;
    if (!detail || typeof detail.event !== "string") {
      return;
    }
    if (detail.event === "motion") {
      pendingMotionData = detail.data;
      if (pendingMotionHandle == null) {
        pendingMotionHandle = engineFrame(flushPendingMotionEvent);
      }
      return;
    }
    if (detail.event === "audio") {
      playCue(detail.data);
      return;
    }
    apply(detail.event, detail.data, "hub-event");
  };
  document.addEventListener("gosx:hub:event", listener);
  return function() {
    document.removeEventListener("gosx:hub:event", listener);
    if (pendingMotionHandle != null) cancelEngineFrame(pendingMotionHandle);
    pendingMotionHandle = null;
  };
}
