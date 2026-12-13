// GoSX navigation cues companion.
(window.__gosx as any).host.navigationCompanions.register("cues", function install(api: any) {
  const {
    audioCueMixer, cueContextForPlayback,
  } = api;

  const AUDIO_CUE_DEBUG_LOG_LIMIT = 200;

  // audioCueDebugLog is the small, honest test hook the runtime exposes
  // for proving a cue actually fired instead of a test only trusting that
  // playCountdownCue was CALLED: window.__gosx.navigation.debugCueLog()
  // returns a copy of every {cue, at} entry recorded the moment a named
  // tone was actually scheduled (never for a call that no-opped for want
  // of a primed context or an unrecognized name). Capped at
  // AUDIO_CUE_DEBUG_LOG_LIMIT entries, oldest dropped first, the same
  // bounded-growth shape missingPatchPathWarnings uses in patch.ts.
  let audioCueDebugLog: any[] = [];

  function recordAudioCueDebug(name: any) {
    audioCueDebugLog.push({ cue: name, at: Date.now() });
    if (audioCueDebugLog.length > AUDIO_CUE_DEBUG_LOG_LIMIT) {
      audioCueDebugLog.shift();
    }
  }

  // scheduleAudioCueTone plays one sine tone with a short linear gain
  // envelope — a 5ms attack, then a decay to silence by the tone's own end
  // — so it starts and stops with no audible click. startOffset is
  // seconds from now, on the SAME context.currentTime base every tone in
  // one playNamedCue call shares, so a multi-tone cue's notes land in the
  // sequence its own definition below describes.
  function scheduleAudioCueTone(context: any, frequency: any, startOffset: any, duration: any) {
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "sine";
    const startAt = context.currentTime + startOffset;
    if (oscillator.frequency && typeof oscillator.frequency.setValueAtTime === "function") {
      oscillator.frequency.setValueAtTime(frequency, startAt);
    } else if (oscillator.frequency) {
      oscillator.frequency.value = frequency;
    }
    const peakAt = startAt + 0.005;
    const endAt = startAt + duration;
    if (gain.gain && typeof gain.gain.setValueAtTime === "function") {
      gain.gain.setValueAtTime(0.0001, startAt);
      gain.gain.linearRampToValueAtTime(0.25, peakAt);
      gain.gain.linearRampToValueAtTime(0.0001, endAt);
    } else if (gain.gain) {
      gain.gain.value = 0.25;
    }
    oscillator.connect(gain);
    const mixer = audioCueMixer();
    gain.connect((mixer && mixer.context() === context && mixer.input("ui")) || context.destination);
    oscillator.start(startAt);
    oscillator.stop(endAt + 0.02);
  }

  // playNamedCue holds the fixed, tiny synthesized tone vocabulary
  // data-gosx-countdown-cue and data-gosx-watch's "cue" effect both draw
  // from (gosx#213 / gosx#214): "beep" is one short tone; "chime" is two,
  // a rising fifth (660Hz then 990Hz), for a friendlier two-note alert.
  // Every duration and frequency here is deliberately hard-coded — this is
  // not a general sound design API, just the two names the two
  // declarative attributes need. Returns whether name was recognized (and
  // therefore actually scheduled), so playCountdownCue below only logs a
  // debug entry for a cue that really played.
  function playNamedCue(context: any, name: any) {
    if (name === "beep") {
      scheduleAudioCueTone(context, 880, 0, 0.14);
      return true;
    }
    if (name === "chime") {
      scheduleAudioCueTone(context, 660, 0, 0.12);
      scheduleAudioCueTone(context, 990, 0.11, 0.16);
      return true;
    }
    return false;
  }

  // playCountdownCue is the single entry point data-gosx-countdown-cue
  // (below) and data-gosx-watch's "cue" effect (see "Attention watcher")
  // both call. It is a silent no-op — never a thrown error, never a
  // console warning — when no AudioContext has been primed yet, when
  // construction failed, or when this browser exposes no AudioContext at
  // all: a page nobody has clicked or typed into yet is the expected
  // common case for a countdown or a watcher whose threshold or condition
  // is reached before the visitor's first gesture, not a bug to report.
  // A muted cue (D1 item 7) is dropped here too, before it ever reaches
  // audioCueContext — the crossing that triggered it is NOT remembered
  // for replay, so unmuting only ever plays the next crossing, never a
  // past one.
  function playCountdownCue(name: any) {
    const audioCueContext = cueContextForPlayback();
    if (!audioCueContext) return;
    if (typeof audioCueContext.createOscillator !== "function" || typeof audioCueContext.createGain !== "function") return;
    let played = false;
    try {
      played = playNamedCue(audioCueContext, name);
    } catch (_e) {
      played = false;
    }
    if (played) {
      recordAudioCueDebug(name);
    }
  }

  return { play: playCountdownCue, debugLog: () => Array.from(audioCueDebugLog) };
});
