interface GosxCountdownTier {
  seconds: number;
  token: string;
}
type GosxCountdownFormat = "dhms" | "mm:ss";
interface GosxCountdownState {
  root: Element;
  targetMs: number;
  hasSegments: boolean;
  segments: Record<string, Element[]>;
  format: GosxCountdownFormat | null;
  warnTiers: GosxCountdownTier[];
  cueTiers: GosxCountdownTier[];
  then: boolean;
}
interface GosxCountdownApi {
  AUDIO_CUE_NAMES: Record<string, unknown>;
  COUNTDOWN_ATTR: string;
  COUNTDOWN_THEN_ATTR: string;
  countdownTarget: (root: Element) => number | null;
  findCountdownRootElements: () => Element[];
  isValidCountdownWarnClassToken: (token: string) => boolean;
  playCountdownCue: (token: string) => void;
  reportNavigationFailure: (operation: string, error: unknown, details: { source: string }) => void;
  requestCountdownRevalidation: (callback: (error: unknown) => void) => boolean;
  retargetCountdownRoot: (target: Node) => void;
  setElementClassActive: (element: Element, token: string, active: boolean) => void;
  toArray: <T>(value: ArrayLike<T>) => T[];
  windowLocationHref: () => string;
}
interface GosxCountdownCompanion {
  scan: () => void;
  cancel: () => void;
  retarget: (root: Element, targetMs: number) => void;
}
interface GosxCountdownWindow {
  __gosx: {
    host: {
      navigationCompanions: {
        register: (name: string, install: (api: GosxCountdownApi) => GosxCountdownCompanion) => void;
      };
    };
  };
}
// GoSX navigation countdown companion.
(window as unknown as GosxCountdownWindow).__gosx.host.navigationCompanions.register("countdown", function install(api: GosxCountdownApi) {
  const {
    AUDIO_CUE_NAMES, COUNTDOWN_ATTR, COUNTDOWN_THEN_ATTR, countdownTarget,
    findCountdownRootElements, isValidCountdownWarnClassToken,
    playCountdownCue, reportNavigationFailure, requestCountdownRevalidation, retargetCountdownRoot,
    setElementClassActive, toArray, windowLocationHref,
  } = api;

  const COUNTDOWN_FORMAT_ATTR = "data-gosx-countdown-format";
  const COUNTDOWN_SEGMENT_ATTR = "data-gosx-countdown-segment";
  // COUNTDOWN_WARN_ATTR and COUNTDOWN_CUE_ATTR (gosx#213) share one
  // grammar: a comma-separated list of threshold:token pairs. -warn's
  // token is a CSS class the runtime toggles on the countdown root at or
  // below the threshold; -cue's token is a name from the fixed synthesized
  // tone vocabulary (see "Shared synthesized audio cues" below), fired
  // once the first time the remainder crosses at or below the threshold.
  // Before gosx#213 COUNTDOWN_WARN_ATTR took one bare duration and always
  // toggled a single fixed class (gosx-countdown--warn); that single-value
  // form is no longer accepted; see the CHANGELOG entry for gosx#213.
  const COUNTDOWN_WARN_ATTR = "data-gosx-countdown-warn";
  const COUNTDOWN_CUE_ATTR = "data-gosx-countdown-cue";
  const COUNTDOWN_SEGMENT_NAMES = ["days", "hours", "minutes", "seconds"];
  const COUNTDOWN_TICK_MS = 1000;

  // countdownRoots holds one state record per data-gosx-countdown element
  // discovered by the current generation's setupPageCountdowns() call; a
  // single shared setInterval (countdownTimerHandle) ticks all of them
  // together every second. countdownGeneration is bumped every time
  // setupPageCountdowns runs (page boot, every soft navigation, and every
  // gosx:region:after rescan) — see its own doc comment and
  // revalidateGeneration above. It discards a
  // countdown-triggered revalidation's failure report once navigation has
  // moved past the generation that started it (see triggerCountdownThen);
  // the then="revalidate" trigger's own re-fire guard lives in
  // countdownFiredTargets below instead, deliberately OUTSIDE this
  // per-generation counter — see its doc comment for why.
  let countdownRoots: GosxCountdownState[] = [];
  let countdownTimerHandle: ReturnType<typeof setInterval> | null = null;
  let countdownObserver: MutationObserver | null = null;
  let countdownGeneration = 0;
  // countdownFiredTargets and countdownThenLastFiredAt back
  // then="revalidate" (gosx#178 review finding B1): see triggerCountdownThen
  // and updateCountdownState's doc comments for the full design. Both are
  // module-level and deliberately never reset by setupPageCountdowns or
  // countdownGeneration — their whole job is to survive the very rescan a
  // countdown's own trigger causes.
  const countdownFiredTargets = new Set<number>();
  // countdownCueFiredKeys backs data-gosx-countdown-cue (gosx#213): a
  // one-shot-per-crossing Set exactly like countdownFiredTargets above,
  // keyed by "<targetMs>|<thresholdSeconds>|<cueName>" instead of just
  // targetMs, since one countdown can carry several independently-firing
  // cue tiers. A fixed targetMs's remainder only ever counts down, never
  // back up, so once a tier's key is in this Set it can never legitimately
  // need to fire again FOR THAT INSTANT — a rescan that rebuilds a fresh
  // state record for the same still-elapsed instant (see
  // countdownFiredTargets' own doc comment for why that happens) must not
  // replay it. A genuinely new instant (the countdown resets to a later
  // target) mints an entirely new key, which is what "re-arms when the
  // countdown resets" means here. Deliberately never reset by
  // countdownGeneration, for the same reason countdownFiredTargets never
  // is.
  const countdownCueFiredKeys = new Set<string>();

  // ---------------------------------------------------------------------
  // Declarative countdown (data-gosx-countdown, gosx#178)
  //
  // The author writes the element's initial text (compact) or each
  // segment's initial value directly, so the page already shows a
  // correct value with no JavaScript at all — see the runtime guide's
  // declarative countdown section for the recipe that computes that
  // initial text from the server's own clock in the page loader. This
  // block only keeps the value moving from there: one shared 1-second
  // timer drives every countdown root on the page at once,
  // generation-guarded across navigations the same way setupPageRevalidation
  // guards revalidateGeneration above. A root is left exactly as it was
  // written until the first tick fires one second later — setup never
  // blanks it or writes NaN text.
  // ---------------------------------------------------------------------


  // parseCountdownThresholdSeconds accepts the same small Go-style
  // duration subset parseRevalidateInterval does above (whole-number
  // amounts), extended to combine hour/minute/second components in one
  // value ("1m30s") and to accept a bare integer as whole seconds ("30"),
  // per gosx#178. Named for what it now parses generically — one
  // threshold half of a data-gosx-countdown-warn or data-gosx-countdown-cue
  // pair (gosx#213) — rather than only the warn attribute, which used to
  // be its only caller.
  function parseCountdownThresholdSeconds(value: string | null | undefined): number | null {
    const trimmed = String(value == null ? "" : value).trim();
    if (!trimmed) return null;
    if (/^[0-9]+$/.test(trimmed)) {
      return Number(trimmed);
    }
    const match = /^(?:([0-9]+)h)?(?:([0-9]+)m)?(?:([0-9]+)s)?$/.exec(trimmed);
    if (!match || (!match[1] && !match[2] && !match[3])) {
      return null;
    }
    return Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
  }

  // isValidCountdownCueToken accepts only a name from the fixed
  // synthesized tone vocabulary (see "Shared synthesized audio cues"
  // above) for data-gosx-countdown-cue (gosx#213).
  function isValidCountdownCueToken(token: string): boolean {
    return Object.prototype.hasOwnProperty.call(AUDIO_CUE_NAMES, token);
  }

  // parseCountdownTierPairs parses the shared "threshold:token[,threshold:
  // token]..." grammar data-gosx-countdown-warn and data-gosx-countdown-cue
  // both use (gosx#213): a comma-separated list of pairs, each a threshold
  // (parseCountdownThresholdSeconds' small duration subset) and a token
  // the caller's own isValidToken predicate accepts — a CSS class for
  // -warn, a fixed cue name for -cue.
  //
  // Returns null — not a partial list — the instant ANY pair in the value
  // fails to parse. Partial application of a tier ladder (some thresholds
  // live, one silently dropped) is a worse silent surprise than dropping
  // the whole declaration and warning once: the same fail-closed choice
  // buildCountdownState already makes for every other countdown attribute
  // below.
  function parseCountdownTierPairs(value: string | null | undefined, isValidToken: (token: string) => boolean): GosxCountdownTier[] | null {
    const trimmed = String(value == null ? "" : value).trim();
    if (!trimmed) return null;
    const tiers: GosxCountdownTier[] = [];
    for (const rawPair of trimmed.split(",")) {
      const pair = rawPair.trim();
      const splitAt = pair.indexOf(":");
      if (splitAt <= 0 || splitAt === pair.length - 1) return null;
      const seconds = parseCountdownThresholdSeconds(pair.slice(0, splitAt));
      const token = pair.slice(splitAt + 1).trim();
      if (seconds == null || !token || !isValidToken(token)) return null;
      tiers.push({ seconds: seconds, token: token });
    }
    return tiers;
  }

  function countdownPad2(n: number): string {
    return String(n).padStart(2, "0");
  }

  function countdownComponents(totalSeconds: number): { days: number; hours: number; minutes: number; seconds: number } {
    const clamped = Math.max(0, totalSeconds);
    return {
      days: Math.floor(clamped / 86400),
      hours: Math.floor((clamped % 86400) / 3600),
      minutes: Math.floor((clamped % 3600) / 60),
      seconds: Math.floor(clamped % 60),
    };
  }

  function formatCountdownDHMS(totalSeconds: number): string {
    const c = countdownComponents(totalSeconds);
    return c.days + "d " + countdownPad2(c.hours) + ":" + countdownPad2(c.minutes) + ":" + countdownPad2(c.seconds);
  }

  function formatCountdownMMSS(totalSeconds: number): string {
    const clamped = Math.max(0, totalSeconds);
    const minutes = Math.floor(clamped / 60);
    const seconds = Math.floor(clamped % 60);
    return minutes + ":" + countdownPad2(seconds);
  }


  // findCountdownSegments collects every descendant of root carrying
  // data-gosx-countdown-segment, keyed by its segment name. The app owns
  // this markup entirely — the runtime only ever writes textContent on an
  // element already carrying the attribute, so anything else under root
  // (whitespace, labels, other children) is left untouched.
  //
  // The walk stops descending at a NESTED data-gosx-countdown root (gosx#178
  // review finding m9): that element owns its own descendants through its
  // own findCountdownRootElements/buildCountdownState call, so an outer
  // root's scan must never claim an inner root's segment children. This
  // uses its own recursive walk rather than the shared walkElements helper
  // because walkElements' `visit() === false` return aborts the ENTIRE
  // walk (used by findElement to stop at the first match); this needs the
  // narrower "skip this subtree, keep scanning its siblings" behavior
  // instead.
  //
  // `segments` is created with Object.create(null) and every lookup goes
  // through hasOwnProperty (gosx#178 review finding B2): a segment name is
  // untrusted, author-controlled attribute data, and a plain object
  // literal answers `segments["constructor"]` and `segments["toString"]`
  // truthy without ever calling .push — the old `if (segments[name])`
  // guard let a data-driven segment name reach `.push` on a function
  // value and throw, taking the whole navigation runtime's boot down with
  // it (see setupPageCountdowns' try/catch below for the second layer of
  // the same defense). A null-prototype object has no such inherited
  // properties to collide with, and the explicit hasOwnProperty check
  // means only the four names this object was seeded with can ever match,
  // even for a value like "__proto__" that behaves unusually as a plain
  // object's live key.
  function findCountdownSegments(root: Element): Record<string, Element[]> {
    const segments: Record<string, Element[]> = Object.create(null);
    for (const name of COUNTDOWN_SEGMENT_NAMES) {
      segments[name] = [];
    }
    collectCountdownSegments(root, segments);
    return segments;
  }

  function collectCountdownSegments(node: Node, segments: Record<string, Element[]>): void {
    for (const child of toArray(node.childNodes)) {
      if (!child || child.nodeType !== 1) continue;
      const element = child as unknown as Element;
      if (element.hasAttribute && element.hasAttribute(COUNTDOWN_ATTR)) {
        continue;
      }
      if (element.hasAttribute && element.hasAttribute(COUNTDOWN_SEGMENT_ATTR)) {
        const name = element.getAttribute(COUNTDOWN_SEGMENT_ATTR);
        if (Object.prototype.hasOwnProperty.call(segments, name as string)) {
          segments[name as string].push(element);
        }
      }
      collectCountdownSegments(element, segments);
    }
  }


  // buildCountdownState turns one data-gosx-countdown element into the
  // internal record runCountdownTick reads every second, or returns null
  // for an invalid instant — the element is then left exactly as the
  // server rendered it, matching data-gosx-revalidate-interval's own
  // "disabled, not an error" handling of a bad declarative value.
  function buildCountdownState(root: Element): GosxCountdownState | null {
    const rawInstant = root.getAttribute(COUNTDOWN_ATTR);
    const targetMs = countdownTarget(root);
    if (targetMs == null) {
      console.warn(
        "[gosx] invalid " + COUNTDOWN_ATTR + " value " + JSON.stringify(String(rawInstant || ""))
        + "; this countdown is disabled",
      );
      return null;
    }

    const segments = findCountdownSegments(root);
    const hasSegments = COUNTDOWN_SEGMENT_NAMES.some(function(name) { return segments[name].length > 0; });

    let format: GosxCountdownFormat | null = null;
    const hasFormatAttr = root.hasAttribute(COUNTDOWN_FORMAT_ATTR);
    if (!hasSegments) {
      const rawFormat = root.getAttribute(COUNTDOWN_FORMAT_ATTR);
      if (rawFormat === "dhms" || rawFormat === "mm:ss") {
        format = rawFormat;
      }
    }

    const thenRevalidate = root.getAttribute(COUNTDOWN_THEN_ATTR) === "revalidate";

    // gosx#178 review finding m6: a root with no segment children and no
    // valid compact format renders nothing at all — the timer still ticks
    // every second for no visible effect. That is silent and easy to miss
    // in review, so warn once at setup, unless then="revalidate" makes the
    // countdown useful for its side effect alone even with nothing to
    // render.
    if (!hasSegments && format == null && !thenRevalidate) {
      if (hasFormatAttr) {
        console.warn(
          "[gosx] invalid " + COUNTDOWN_FORMAT_ATTR + " value " + JSON.stringify(String(root.getAttribute(COUNTDOWN_FORMAT_ATTR) || ""))
          + "; this countdown renders nothing (no valid format and no " + COUNTDOWN_SEGMENT_ATTR + " children)",
        );
      } else {
        console.warn(
          "[gosx] " + COUNTDOWN_ATTR + " has no " + COUNTDOWN_FORMAT_ATTR + " and no " + COUNTDOWN_SEGMENT_ATTR
          + " children; this countdown renders nothing",
        );
      }
    }

    // gosx#178 review finding m7: a segment set missing one or more of the
    // four names still renders — each present segment just shows its own
    // remainder modulo its own unit (a seconds-only segment on a 5 minute
    // countdown shows "59", not "299"), which reads as a bug to an author
    // who did not intend it. Warn once at setup so an incomplete set is a
    // deliberate choice, not a silent surprise.
    if (hasSegments) {
      const missing = COUNTDOWN_SEGMENT_NAMES.filter(function(name) { return segments[name].length === 0; });
      if (missing.length > 0) {
        console.warn(
          "[gosx] " + COUNTDOWN_ATTR + " segment set on this element is missing " + missing.join(", ")
          + "; each present segment shows only its own remainder (for example seconds wraps at 60), not the total across the missing units",
        );
      }
    }

    // warnTiers and cueTiers (gosx#213) share parseCountdownTierPairs'
    // fail-closed-as-a-whole behavior: an empty array here means "this
    // countdown has no live tiers of this kind", whether because the
    // author never wrote the attribute or because what they wrote failed
    // to parse.
    let warnTiers: GosxCountdownTier[] = [];
    if (root.hasAttribute(COUNTDOWN_WARN_ATTR)) {
      const rawWarn = root.getAttribute(COUNTDOWN_WARN_ATTR);
      const parsedWarn = parseCountdownTierPairs(rawWarn, isValidCountdownWarnClassToken);
      if (parsedWarn == null) {
        console.warn(
          "[gosx] invalid " + COUNTDOWN_WARN_ATTR + " value " + JSON.stringify(String(rawWarn || ""))
          + "; must be a comma-separated list of threshold:class pairs, such as \"30s:is-warn,10s:is-critical\""
          + "; the warn thresholds are disabled for this countdown",
        );
      } else {
        warnTiers = parsedWarn;
      }
    }

    let cueTiers: GosxCountdownTier[] = [];
    if (root.hasAttribute(COUNTDOWN_CUE_ATTR)) {
      const rawCue = root.getAttribute(COUNTDOWN_CUE_ATTR);
      const parsedCue = parseCountdownTierPairs(rawCue, isValidCountdownCueToken);
      if (parsedCue == null) {
        console.warn(
          "[gosx] invalid " + COUNTDOWN_CUE_ATTR + " value " + JSON.stringify(String(rawCue || ""))
          + "; must be a comma-separated list of threshold:cue pairs using \"beep\" or \"chime\", such as \"10s:beep\""
          + "; the cue thresholds are disabled for this countdown",
        );
      } else {
        cueTiers = parsedCue;
      }
    }

    return {
      root: root,
      targetMs: targetMs,
      hasSegments: hasSegments,
      segments: segments,
      format: format,
      warnTiers: warnTiers,
      cueTiers: cueTiers,
      then: thenRevalidate,
    };
  }

  function renderCountdownState(state: GosxCountdownState, remainderSeconds: number): void {
    if (state.hasSegments) {
      const c = countdownComponents(remainderSeconds);
      const values: Record<string, number> = { days: c.days, hours: c.hours, minutes: c.minutes, seconds: c.seconds };
      COUNTDOWN_SEGMENT_NAMES.forEach(function(name: string) {
        const text = countdownPad2(values[name]);
        state.segments[name].forEach(function(el: Element) {
          el.textContent = text;
        });
      });
      return;
    }
    if (state.format === "dhms") {
      state.root.textContent = formatCountdownDHMS(remainderSeconds);
    } else if (state.format === "mm:ss") {
      state.root.textContent = formatCountdownMMSS(remainderSeconds);
    }
  }


  // updateCountdownState renders one tick for one countdown and reports
  // whether that countdown is now fully "finished": its remainder has
  // clamped to zero AND (it has no then="revalidate" action, or that
  // action has already fired). A finished countdown can never change
  // again — render output stays clamped, warn class stays set, and the
  // then action (if any) has run — so runCountdownTick below stops the
  // shared timer once every countdown on the page is finished (gosx#178
  // review finding m8).
  //
  // then="revalidate" firing is keyed by the countdown's OWN target
  // instant (countdownFiredTargets), not a flag on this per-generation
  // record (gosx#178 review finding B1). setupPageCountdowns rebuilds a
  // fresh record — with no memory of any previous firing — every time it
  // runs, including after the very revalidation a countdown's own trigger
  // just caused; if the refreshed document still shows the same expired
  // instant (the common real case: a draft pick's clock at zero while the
  // server has not advanced yet), a per-record flag re-arms and fires
  // again next tick, forever. Keying by the immutable target value itself,
  // in a Set that lives for the page's whole lifetime (never reset by
  // setupPageCountdowns/countdownGeneration), means the SAME instant is
  // recognized as already handled no matter how many times a rescan
  // rebuilds a state record for it.
  function updateCountdownState(state: GosxCountdownState, nowMs: number): boolean {
    const remainderMs = Math.max(0, state.targetMs - nowMs);
    const remainderSeconds = Math.floor(remainderMs / 1000);
    renderCountdownState(state, remainderSeconds);
    // warnTiers are level-triggered, recomputed every tick from the
    // current remainder — a countdown that resets to a later target
    // re-arms every tier for free, with no crossing memory needed at all.
    for (const tier of state.warnTiers) {
      setElementClassActive(state.root, tier.token, remainderSeconds <= tier.seconds);
    }
    // cueTiers are edge-triggered: see countdownCueFiredKeys' own doc
    // comment for why a (targetMs, threshold, cue) key, not a per-tick
    // level comparison, is what "fires once per downward crossing" means
    // here.
    for (const tier of state.cueTiers) {
      if (remainderSeconds > tier.seconds) continue;
      const cueKey = state.targetMs + "|" + tier.seconds + "|" + tier.token;
      if (countdownCueFiredKeys.has(cueKey)) continue;
      countdownCueFiredKeys.add(cueKey);
      playCountdownCue(tier.token);
    }
    if (state.then && remainderMs <= 0 && !countdownFiredTargets.has(state.targetMs)) {
      if (triggerCountdownThen()) {
        countdownFiredTargets.add(state.targetMs);
      }
    }
    return remainderMs <= 0 && (!state.then || countdownFiredTargets.has(state.targetMs));
  }


  function triggerCountdownThen(): boolean {
    const generation = countdownGeneration;
    return requestCountdownRevalidation(function(error: unknown) {
      if (generation !== countdownGeneration) return;
      reportNavigationFailure("countdown revalidation", error, { source: windowLocationHref() });
    });
  }

  function updateCountdownTarget(root: Element, targetMs: number): void {
    const state = countdownRoots.find(candidate => candidate.root === root);
    if (state) {
      state.targetMs = targetMs;
      ensureCountdownTimer();
    }
  }

  function ensureCountdownTimer(): void {
    if (countdownTimerHandle == null && countdownRoots.length) {
      countdownTimerHandle = setInterval(runCountdownTick, COUNTDOWN_TICK_MS);
    }
  }

  function observeCountdownRoots(): void {
    if (countdownObserver) countdownObserver.disconnect();
    countdownObserver = null;
    if (typeof MutationObserver !== "function" || !countdownRoots.length) return;
    countdownObserver = new MutationObserver(function(records: MutationRecord[]) {
      for (const entry of records) {
        if (entry && entry.type === "attributes" && entry.attributeName === COUNTDOWN_ATTR) retargetCountdownRoot(entry.target);
      }
    });
    for (const state of countdownRoots) {
      countdownObserver.observe(state.root, { attributes: true, attributeFilter: [COUNTDOWN_ATTR] });
    }
  }

  function runCountdownTick(): void {
    const now = Date.now();
    let allFinished = true;
    for (const state of countdownRoots) {
      if (!updateCountdownState(state, now)) {
        allFinished = false;
      }
    }
    if (allFinished && countdownTimerHandle != null) {
      // gosx#178 review finding m8: nothing left on the page can ever
      // change again — stop paying for a 1-second timer that would only
      // ever re-render the same clamped, already-final values.
      clearInterval(countdownTimerHandle);
      countdownTimerHandle = null;
    }
  }

  function teardownPageCountdowns(): void {
    if (countdownTimerHandle != null) {
      clearInterval(countdownTimerHandle);
    }
    countdownTimerHandle = null;
    countdownGeneration += 1;
    countdownRoots = [];
    if (countdownObserver) countdownObserver.disconnect();
    countdownObserver = null;
  }

  // setupPageCountdowns scans for every data-gosx-countdown element on
  // page boot, after every soft navigation (see finalizeNavigation and the
  // initial-document replay below), and after every gosx:region:after
  // rescan (see the listener near the bottom of this file). It never
  // writes to a countdown element itself: the server-rendered text (or
  // segment values) stays exactly as rendered until the shared interval
  // below next fires. On page boot that interval is freshly created, so
  // the first update lands close to one second later. On a later rescan
  // that finds the interval already running, a newly-registered countdown
  // instead inherits that interval's CURRENT phase — see the interval-reuse
  // comment below — so its own first update can land sooner than a full
  // second after THIS call; the interval is deliberately never restarted
  // just because a rescan ran.
  function setupPageCountdowns(): void {
    // Every call — page boot, every soft navigation, and every
    // gosx:region:after rescan — starts a new generation, even one that
    // ends up finding no countdown roots at all. See countdownGeneration's
    // declaration for why.
    countdownGeneration += 1;
    const states: GosxCountdownState[] = [];
    for (const root of findCountdownRootElements()) {
      // gosx#178 review finding B2, second layer: buildCountdownState (and
      // everything it calls) must never be able to take the whole
      // navigation runtime's boot down. findCountdownSegments' own guard
      // (Object.create(null) plus hasOwnProperty) is the primary defense
      // for the known prototype-collision shape; this try/catch is the
      // backstop for any other countdown defect this or a future change
      // introduces — one bad root must degrade to "this countdown is
      // disabled", never to "window.__gosx.navigation never publishes".
      let state: GosxCountdownState | null = null;
      try {
        state = buildCountdownState(root);
      } catch (error) {
        reportNavigationFailure("countdown setup", error, {
          source: windowLocationHref(),
        });
      }
      if (state) states.push(state);
    }
    if (!states.length) {
      teardownPageCountdowns();
      return;
    }
    countdownRoots = states;
    observeCountdownRoots();
    // Keep an already-running shared interval running across this rescan,
    // rather than unconditionally clearing and recreating it: a fresh
    // setInterval restarts its own 1-second phase from the moment it is
    // created, so any two rescans landing under 1000ms apart would push
    // the next real tick out indefinitely. gosx:region:after is the case
    // that actually hits this — neither a signal- nor a hub-event-
    // triggered region rate-limits its own refetch, and a polled region's
    // own floor is exactly 1000ms — so a page with an active region could
    // rescan just often enough to starve the tick forever, freezing every
    // countdown on the page, not only the one inside the region. Only a
    // rescan that finds zero roots (teardownPageCountdowns above) or
    // runCountdownTick's own "every countdown finished" branch ever stops
    // this interval; a later rescan that still (or again) has roots
    // reuses it unchanged.
    ensureCountdownTimer();
  }

  return { scan: setupPageCountdowns, cancel: teardownPageCountdowns, retarget: updateCountdownTarget };
});
