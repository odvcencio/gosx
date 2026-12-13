// Heartbeat, watch, filter, and live-region services share the navigation lifecycle.
  // data-gosx-watch (gosx#214): see "Attention watcher" below for the full
  // grammar and lifecycle.
  const WATCH_ATTR = "data-gosx-watch";
  const WATCH_EFFECT_ATTR = "data-gosx-watch-effect";
  const WATCH_TITLE_ATTR = "data-gosx-watch-title";
  const WATCH_TITLE_FLASH_INTERVAL_MS = 1000;

  // Live-bound text regions (data-gosx-live-*, gosx#217). See "Live-bound
  // regions" below for the full contract; these are the attribute
  // constants it reads.
  const LIVE_SRC_ATTR = "data-gosx-live-src";
  const LIVE_INTERVAL_ATTR = "data-gosx-live-interval";
  const LIVE_BIND_ATTR = "data-gosx-live-bind";
  const LIVE_FLASH_CLASS_ATTR = "data-gosx-live-flash-class";
  const LIVE_BIND_ATTRIBUTE_ATTR = "data-gosx-live-bind-attr";
  const LIVE_BIND_CLASS_ATTR = "data-gosx-live-bind-class";
  // LIVE_SIGNAL_ATTR and LIVE_ON_ATTR (gosx#228) are the manual-refresh
  // triggers, mirroring data-gosx-region's own -signal/-on grammar in
  // regions.ts exactly (same shared-signal subscription, same
  // "gosx:hub:event" listener matched against a space/comma-separated name
  // list) rather than inventing a second trigger vocabulary. See the "Live
  // region manual refresh" comment ahead of setupLiveRegions below.
  const LIVE_SIGNAL_ATTR = "data-gosx-live-signal";
  const LIVE_ON_ATTR = "data-gosx-live-on";
  // LIVE_MODE_ATTR (gosx#217 extension) selects event mode:
  // data-gosx-live-mode="event" applies a matching gosx:hub:event's own
  // object payload directly to the binds under root, with no fetch at
  // all — data-gosx-live-src becomes optional in that mode, serving only
  // the public window.__gosx.live.refresh(element) manual-refresh path.
  // Any other data-gosx-live-mode value warns once and is treated as
  // unset (fetch mode).
  const LIVE_MODE_ATTR = "data-gosx-live-mode";
  // LIVE_HUB_ATTR optionally scopes event mode to one hub by name:
  // data-gosx-hub-name (see server/navigation_contract.go) does not exist
  // — the value is whatever string the page's own hub manifest gave that
  // connection, matched against detail.hubName on the gosx:hub:event
  // CustomEvent. Event NAMES share one page-global namespace across every
  // connected hub (fetch mode always has, unchanged here): with no
  // LIVE_HUB_ATTR, a same-named event from ANY hub on the page applies —
  // fine for a page with exactly one hub, a real hazard for a page with
  // two ("draft-live" and "chat-hub" both emitting a generic "update"
  // event, for example). LIVE_HUB_ATTR is the opt-in fix for that case;
  // it has no effect at all outside event mode, where every trigger
  // still only ever calls runLiveRegionFetch — there is no payload
  // identity to check.
  const LIVE_HUB_ATTR = "data-gosx-live-hub";
  // Declarative list filter (data-gosx-filter, gosx#215). See "Declarative
  // list filter" below for the full contract; these are the attribute,
  // class-hook, and timing constants it reads and writes.
  const FILTER_ATTR = "data-gosx-filter";
  const FILTER_TEXT_ATTR = "data-gosx-filter-text";
  const FILTER_ANNOUNCE_ATTR = "data-gosx-filter-announce";
  const FILTER_HIDDEN_CLASS = "gosx-filter-row--hidden";
  const FILTER_DEBOUNCE_MS = 150;
  // Visibility-aware heartbeat ping (data-gosx-heartbeat, gosx#216). See
  // "Visibility-aware heartbeat" below for the full contract.
  const HEARTBEAT_ATTR = "data-gosx-heartbeat";
  const HEARTBEAT_INTERVAL_ATTR = "data-gosx-heartbeat-interval";
  const HEARTBEAT_HIDDEN_INTERVAL_ATTR = "data-gosx-heartbeat-hidden-interval";
  // Sent, with value "hidden", on every ping the hidden cadence starts; a
  // ping the visible cadence starts carries no such header. A server reads
  // this to tell a backgrounded tab from a closed browser — both look
  // identical (silence) under a pure ping-count signal, since a browser
  // already throttles a hidden tab's timers on its own.
  const HEARTBEAT_VISIBILITY_HEADER = "X-GoSX-Heartbeat-Visibility";
  // The hidden cadence's default period when HEARTBEAT_HIDDEN_INTERVAL_ATTR
  // is absent: slow enough to matter for battery and bandwidth, frequent
  // enough that a server's presence timeout can still treat "hidden" as
  // "still here" rather than as silence.
  const HEARTBEAT_DEFAULT_HIDDEN_INTERVAL_MS = 60000;

  // watchRoots/watchGeneration mirror countdownRoots/countdownGeneration:
  // one record per data-gosx-watch element, rebuilt by setupPageWatchers on
  // every boot, soft navigation, and gosx:region:after rescan. See
  // setupPageWatchers' own doc comment.
  let watchRoots: any[] = [];
  let watchGeneration = 0;
  // watchActiveState survives across watchGeneration the same way
  // countdownCueFiredKeys survives across countdownGeneration: a watcher's
  // DOM node is destroyed and rebuilt fresh on every revalidation swap (see
  // replaceBody), so "was this condition already true" cannot live on the
  // node itself. Keyed by each record's own key (its id, or its position
  // among data-gosx-watch elements when it has none — see buildWatchState).
  const watchActiveState: any = new Map();
  // titleFlashHandle/titleFlashOriginalTitle/titleFlashOwnerKey/
  // titleFlashMessage/titleFlashShowingMessage back data-gosx-watch-effect's
  // "title" effect (gosx#214). document.title is one shared global
  // resource, so only one watcher flashes it at a time; a later transition
  // takes ownership from an earlier still-flashing one rather than
  // stacking. titleFlashMessage/titleFlashShowingMessage together record
  // what the flash mechanism itself most recently intended document.title
  // to hold (message when true, titleFlashOriginalTitle when false) — a
  // repeated call for the SAME owner (setupPageWatchers re-evaluates every
  // record on every rescan: a real soft navigation, or a gosx:region:after
  // rescan an unrelated region swap now also triggers) compares
  // document.title's actual CURRENT value against that expectation and
  // only writes when they disagree. See startTitleFlash's own doc comment
  // for why that distinction, rather than an unconditional reassert, is
  // required.
  let titleFlashHandle: any = null;
  let titleFlashOriginalTitle: any = null;
  let titleFlashOwnerKey: any = null;
  let titleFlashMessage: any = null;
  let titleFlashShowingMessage = false;
  // filterRoots/filterGeneration mirror watchRoots/watchGeneration: one
  // record per data-gosx-filter input, rebuilt by setupPageFilters on every
  // boot, soft navigation, and gosx:region:after rescan — see its own doc
  // comment below.
  let filterRoots: any[] = [];
  let filterGeneration = 0;
  // filterQueryState survives across filterGeneration the same way
  // watchActiveState survives across watchGeneration above: a revalidation
  // swap destroys and rebuilds the filter input's own DOM node wholesale
  // (replaceBody clones a fresh document's body contents — see replaceBody
  // below), so the text a visitor already typed cannot live on the node
  // itself. Keyed by each record's own key (its id, or its position among
  // data-gosx-filter elements when it has none — see buildFilterState).
  const filterQueryState: any = new Map();
  // filterHoverRow is the one data-gosx-filter-text row the pointer
  // currently sits over, kept live by the delegated onFilterPointerOver /
  // onFilterPointerOut listeners below — see rowIsFilterGuarded's own doc
  // comment for why. null when the pointer is over no row at all.
  let filterHoverRow: any = null;
  // heartbeatTimerHandle/heartbeatSrc/heartbeatIntervalMs/
  // heartbeatHiddenIntervalMs are the heartbeat's own state (gosx#216): a
  // same-origin poll on one of two intervals — the normal one while the
  // document is visible, a slower one while it is hidden — with the
  // currently armed timer swapped between the two on every
  // visibilitychange. See setupPageHeartbeat's own doc comment for what
  // differs from periodic revalidation.
  let heartbeatTimerHandle: any = null;
  let heartbeatSrc = "";
  let heartbeatIntervalMs: any = 0;
  let heartbeatHiddenIntervalMs: any = 0;
  // True while a heartbeat GET's fetch await is unresolved — guards against
  // an interval tick or a visibility catch-up starting a second overlapping
  // ping, exactly like revalidatePollInFlight above.
  let heartbeatPingInFlight = false;
  // Bumped by every setupPageHeartbeat call, the same way revalidateGeneration
  // is bumped by setupPageRevalidation: a ping's fetch that settles after
  // navigation has moved on to a page with a different (or no) heartbeat
  // must not clear heartbeatPingInFlight for the generation current now.
  let heartbeatGeneration = 0;

  // ---------------------------------------------------------------------
  // Visibility-aware heartbeat ping (data-gosx-heartbeat, gosx#216)
  //
  // HEARTBEAT_ATTR, on an element (or on <body> itself — findElement below
  // walks the root it is given too, so body qualifies with no special
  // case), names a same-origin endpoint the runtime pings with a plain GET
  // while the document is visible. HEARTBEAT_INTERVAL_ATTR, alongside it
  // on the same element, is the ping period in the same small duration
  // grammar data-gosx-revalidate-interval accepts (parseRevalidateInterval
  // above): a bare whole-second or whole-minute literal ("30s", "2m").
  // Anything else, under one second, or past the 32-bit timer bound leaves
  // the heartbeat disabled with one console.warn — the same fail-closed
  // shape every other declarative attribute in this file uses for a value
  // it cannot parse at all. Unlike data-gosx-revalidate-interval, an
  // over-long value is not clamped to a 1-hour ceiling: a heartbeat GET is
  // a cheap, single small request, not a full-page re-render, so there is
  // no equivalent cost runaway to guard against beyond the shared parser's
  // own 32-bit timer bound.
  //
  // A backgrounded tab and a closed browser both produce silence under a
  // heartbeat that stops entirely while hidden. A server acting on that
  // silence — shortening a session timer, marking a player absent —
  // punishes an engaged visitor whose tab simply lost focus. So the
  // heartbeat never stops; it slows down instead.
  //
  // While the document is visible, it pings on HEARTBEAT_INTERVAL_ATTR.
  // The instant the document goes hidden (onHeartbeatVisibilityChange,
  // driven by the "visibilitychange" event), the runtime tears down that
  // timer and arms a second one on HEARTBEAT_HIDDEN_INTERVAL_ATTR. This
  // interval is deliberately much longer, so a backgrounded tab still
  // costs little battery or bandwidth, and still never wakes a sleeping
  // machine on the old cadence. Each ping the hidden timer starts carries
  // HEARTBEAT_VISIBILITY_HEADER with the value "hidden". A ping the
  // visible timer starts carries no such header at all. A server that
  // never reads the header keeps seeing the pings it already sees, at
  // the pace it already sees, while a tab is visible. The instant the
  // document becomes visible again, the runtime tears down the hidden
  // timer and rearms the normal one at once. Recovery never waits out
  // whatever time was left on the hidden cadence.
  //
  // documentIsHidden() decides, at the moment each ping fires
  // (runHeartbeatTick), whether that ping carries the header. It never
  // trusts which timer the runtime believes is currently armed. A
  // browser throttles a background tab's timers on its own, often to
  // about once a minute, independently of the interval this file
  // requested. A tick can therefore land after visibility already
  // changed underneath it. Trusting "the hidden timer fired, so this
  // must be hidden" would mislabel that tick. Checking the real state at
  // fire time cannot.
  //
  // Never more than one ping is in flight at a time — an interval tick
  // that lands while the previous ping's fetch has not settled is skipped
  // outright rather than queued or raced (heartbeatPingInFlight, mirroring
  // revalidatePollInFlight above). A ping never mutates the page: this is
  // presence detection, not content staleness, so its response is read and
  // discarded, and BOTH a network failure and a non-2xx response are
  // silent by contract — presence is a best-effort signal a visitor's
  // dropped connection or a transient server error must never surface as a
  // console error for.
  // ---------------------------------------------------------------------

  function findHeartbeatElement() {
    return findElement(document.body, function(node: any) {
      return node.hasAttribute && node.hasAttribute(HEARTBEAT_ATTR);
    });
  }

  function teardownPageHeartbeat() {
    if (heartbeatTimerHandle != null) {
      clearInterval(heartbeatTimerHandle);
    }
    heartbeatTimerHandle = null;
    heartbeatSrc = "";
    heartbeatIntervalMs = 0;
    heartbeatHiddenIntervalMs = 0;
  }

  // armHeartbeatTimer replaces whatever timer is currently armed (if any)
  // with a fresh setInterval at intervalMs. setupPageHeartbeat calls this
  // once to arm the cadence matching the document's state at setup time;
  // onHeartbeatVisibilityChange calls it again on every visibility flip to
  // swap between the visible and hidden cadence. Always rearming fresh,
  // rather than only rearming when the target interval differs from
  // whatever is already running, means a return to visible always starts
  // its next normal-interval tick a full HEARTBEAT_INTERVAL_ATTR from now
  // — not from whenever the hidden timer last happened to fire.
  function armHeartbeatTimer(intervalMs: any) {
    if (heartbeatTimerHandle != null) {
      clearInterval(heartbeatTimerHandle);
    }
    heartbeatTimerHandle = setInterval(runHeartbeatTick, intervalMs);
  }

  // pingHeartbeat is the whole GET: no body, credentials "same-origin" so
  // an authenticated session's cookies ride along the way any other
  // same-origin fetch on this page would, and — only when hidden is true —
  // one header, HEARTBEAT_VISIBILITY_HEADER: "hidden". Both branches of
  // the settle — success or failure — only ever clear
  // heartbeatPingInFlight, and only for the generation that started this
  // ping; see heartbeatGeneration's own declaration for why a stale settle
  // must not touch state a later setupPageHeartbeat call now owns.
  function pingHeartbeat(hidden: any) {
    if (heartbeatPingInFlight) {
      return;
    }
    heartbeatPingInFlight = true;
    const generation = heartbeatGeneration;
    const requestInit: RequestInit = {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
    };
    if (hidden) {
      const headers: Record<string, string> = {};
      headers[HEARTBEAT_VISIBILITY_HEADER] = "hidden";
      requestInit.headers = headers;
    }
    gosxRuntimeRequest(heartbeatSrc, requestInit).catch(function() {
      // Silent by contract — see this section's own doc comment above.
    }).then(function() {
      if (generation !== heartbeatGeneration) return;
      heartbeatPingInFlight = false;
    });
  }

  // runHeartbeatTick is the callback both the visible and the hidden timer
  // share. It never trusts which timer invoked it: documentIsHidden() is
  // the live, authoritative signal a ping is marked against — see this
  // section's own doc comment for why a browser's own background-timer
  // throttling makes that the only correct source.
  function runHeartbeatTick() {
    pingHeartbeat(documentIsHidden());
  }

  // onHeartbeatVisibilityChange swaps the armed timer between the visible
  // and the hidden cadence on every "visibilitychange" event. A no-op
  // before setupPageHeartbeat has found a heartbeat target at all
  // (heartbeatSrc still empty).
  function onHeartbeatVisibilityChange() {
    if (!heartbeatSrc) return;
    armHeartbeatTimer(documentIsHidden() ? heartbeatHiddenIntervalMs : heartbeatIntervalMs);
  }

  // setupPageHeartbeat scans for the FIRST element carrying HEARTBEAT_ATTR
  // on page boot and after every soft navigation (see finalizeNavigation
  // and the initial-document replay below) — the same lifecycle
  // setupPageRevalidation follows just above, tearing down any previous
  // timer first so a page without the attribute, or with new attribute
  // values, always gets a fresh read.
  function setupPageHeartbeat() {
    heartbeatGeneration += 1;
    teardownPageHeartbeat();
    const target: Element | any = findHeartbeatElement();
    if (!target) {
      return;
    }
    const rawSrc = target.getAttribute(HEARTBEAT_ATTR);
    if (!rawSrc || !isSameOriginNavigation(rawSrc, windowLocationHref())) {
      console.warn(
        "[gosx] " + HEARTBEAT_ATTR + " must be a same-origin URL: " + JSON.stringify(String(rawSrc || ""))
        + "; the heartbeat is disabled for this page",
      );
      return;
    }
    const parsedSrc = navigationURLParts(rawSrc);
    if (!parsedSrc) {
      return;
    }
    const rawInterval = target.getAttribute(HEARTBEAT_INTERVAL_ATTR);
    const intervalMs = parseRevalidateInterval(rawInterval);
    if (intervalMs == null) {
      console.warn(
        "[gosx] invalid " + HEARTBEAT_INTERVAL_ATTR + " value " + JSON.stringify(String(rawInterval || ""))
        + "; the heartbeat is disabled for this page",
      );
      return;
    }
    let hiddenIntervalMs: number | null = HEARTBEAT_DEFAULT_HIDDEN_INTERVAL_MS;
    if (target.hasAttribute(HEARTBEAT_HIDDEN_INTERVAL_ATTR)) {
      const rawHiddenInterval = target.getAttribute(HEARTBEAT_HIDDEN_INTERVAL_ATTR);
      hiddenIntervalMs = parseRevalidateInterval(rawHiddenInterval);
      if (hiddenIntervalMs == null) {
        console.warn(
          "[gosx] invalid " + HEARTBEAT_HIDDEN_INTERVAL_ATTR + " value " + JSON.stringify(String(rawHiddenInterval || ""))
          + "; the heartbeat is disabled for this page",
        );
        return;
      }
    }
    heartbeatSrc = parsedSrc.href;
    heartbeatIntervalMs = intervalMs;
    heartbeatHiddenIntervalMs = hiddenIntervalMs;
    armHeartbeatTimer(documentIsHidden() ? heartbeatHiddenIntervalMs : heartbeatIntervalMs);
  }


  // ---------------------------------------------------------------------
  // Attention watcher (data-gosx-watch, gosx#214)
  //
  // An element declares a condition over one of its own attributes with
  // data-gosx-watch="<attrName>=<valueRef>": <attrName> is read live off
  // the watch element itself, and <valueRef> is either a literal string
  // (compared verbatim) or a reference to another element's live content
  // or attribute, written "@<selector>" (that element's trimmed
  // textContent) or "@<selector>[<attrName>]" (that element's own named
  // attribute). See parseWatchCondition below for the exact grammar. This
  // is deliberately the smallest condition contract that covers the first
  // consumer — gridiron-2000's draft pick clock, whose data-on-clock
  // attribute the SERVER already renders as "true" or "false" per viewer,
  // so the common case is the plain literal form
  // data-gosx-watch="data-on-clock=true" — while still covering a
  // same-page cross-element comparison (for example against another
  // element's rendered seat id) without requiring the app to pre-compute
  // a boolean for every such comparison server-side.
  //
  // data-gosx-watch-effect declares what happens on a false-to-true
  // transition, a comma-separated list of:
  //   - "class:<name>"            add <name> to the watch element itself.
  //   - "class:<name>@<selector>" add <name> to the FIRST element matched
  //                               by <selector> instead.
  //   - "title"                   flash document.title with the message
  //                               from data-gosx-watch-title on the same
  //                               element, until window focus or the
  //                               condition returns to false, then restore
  //                               the original title exactly.
  //   - "cue:<name>"              play a named cue from the shared
  //                               synthesized tone vocabulary above
  //                               ("beep" or "chime").
  // "class" and "title" effects both track the condition directly — level-
  // triggered, re-evaluated on every rescan, the same model
  // data-gosx-countdown-warn's tiers use for their own class toggle. A
  // class effect is unaffected by anything BUT this runtime (nothing else
  // here ever touches an author-added class), so "re-evaluated every
  // rescan" and "fired once on the edge, undone once on the reverse edge"
  // are externally indistinguishable for it. document.title is different:
  // a soft navigation applies the incoming page's own <title> before
  // watchers evaluate (the same way a real browser navigation updates the
  // tab title), so "title" MUST re-assert itself on every rescan where the
  // condition is still true, or an unrelated swap silently overwrites an
  // in-progress flash — see startTitleFlash's own doc comment. Only "cue"
  // is genuinely one-shot: an audible alert firing again on a swap whose
  // condition merely stays true would be a real, user-visible bug, so it
  // fires exactly once, strictly on the false-to-true edge.
  // An unrecognized or malformed token is dropped on its own, with one
  // console.warn — unlike data-gosx-countdown-warn/-cue's pairs, these are
  // independent side effects rather than one coherent tier ladder, so a
  // broken "cue:bogus" token should not also disable a valid "class:..."
  // token in the same list.
  //
  // SCOPE: a watch condition is evaluated exactly twice per page
  // lifetime-unit — once at setupPageWatchers' own call (page boot, and
  // again after every soft navigation or revalidation swap; see
  // finalizeNavigation and the initial-document replay below) — the same
  // rescan lifecycle data-gosx-countdown follows, and matches the issue's
  // own first consumer exactly ("...becomes true...after a revalidation
  // swap"). It is NOT a live MutationObserver: this runtime already runs
  // on pages with high-frequency DOM writes of their own (Scene3D/WebGL
  // telemetry, in-place patch ops — see patch.ts), and an unfiltered
  // subtree attribute observer sitting under all of that is a real,
  // ongoing cost for a condition this contract only promises to notice
  // "after a swap". An attribute changed by hand-authored script with no
  // swap in between is not observed until the next one.
  // ---------------------------------------------------------------------

  const WATCH_CUE_NAMES = AUDIO_CUE_NAMES;

  function safeQuerySelector(selector: any) {
    if (!selector || typeof document.querySelector !== "function") return null;
    try {
      return document.querySelector(selector);
    } catch (_e) {
      return null;
    }
  }

  // parseWatchCondition splits data-gosx-watch's value at the FIRST "="
  // (an attribute name cannot itself contain "="). A valueRef beginning
  // with "@" is a selector reference, optionally followed by "[<attrName>]"
  // to read that target's named attribute instead of its textContent; any
  // other valueRef is a literal, compared verbatim including the empty
  // string. Returns null for a value with no "=" or an empty attrName —
  // buildWatchState below disables the whole watcher and warns once, the
  // same fail-closed shape every other declarative attribute in this file
  // uses for a value it cannot parse at all.
  function parseWatchCondition(rawValue: any) {
    const raw = String(rawValue == null ? "" : rawValue);
    const splitAt = raw.indexOf("=");
    if (splitAt <= 0) return null;
    const attrName = raw.slice(0, splitAt).trim();
    if (!attrName) return null;
    const rawValueRef = raw.slice(splitAt + 1);
    if (rawValueRef.charAt(0) !== "@") {
      return { attrName: attrName, selector: null, refAttr: null, literal: rawValueRef };
    }
    const ref = rawValueRef.slice(1);
    const bracket = ref.indexOf("[");
    if (bracket === -1) {
      if (!ref) return null;
      return { attrName: attrName, selector: ref, refAttr: null, literal: null };
    }
    if (bracket === 0 || ref.charAt(ref.length - 1) !== "]") return null;
    const selector = ref.slice(0, bracket);
    const refAttr = ref.slice(bracket + 1, ref.length - 1).trim();
    if (!selector || !refAttr) return null;
    return { attrName: attrName, selector: selector, refAttr: refAttr, literal: null };
  }

  // resolveWatchValueRef reads the LIVE comparison value a condition's
  // valueRef currently points at: the literal string itself, or a fresh
  // document.querySelector lookup's textContent/attribute. A selector that
  // currently matches nothing resolves to null, which evaluateWatchCondition
  // below treats as "never equal" rather than throwing — a target that has
  // not rendered yet (or was removed) is an ordinary false condition, not
  // an error.
  function resolveWatchValueRef(condition: any) {
    if (condition.selector == null) return condition.literal;
    const target = safeQuerySelector(condition.selector);
    if (!target) return null;
    if (condition.refAttr) {
      return typeof target.getAttribute === "function" ? target.getAttribute(condition.refAttr) : null;
    }
    const text = target.textContent;
    return text == null ? null : String(text).trim();
  }

  // evaluateWatchCondition is the whole condition contract: strict string
  // equality between the watch element's own live attrName attribute and
  // the resolved valueRef. A missing attrName attribute (getAttribute
  // returns null) never matches anything, including a literal empty
  // string — an absent attribute and an explicitly empty one are
  // different states, and only the latter is "equal to \"\"".
  function evaluateWatchCondition(record: any) {
    const condition = record.condition;
    const el = record.root;
    if (!el || typeof el.getAttribute !== "function") return false;
    const current = el.getAttribute(condition.attrName);
    if (current == null) return false;
    const expected = resolveWatchValueRef(condition);
    if (expected == null) return false;
    return current === expected;
  }

  // parseWatchEffects parses data-gosx-watch-effect's comma-separated
  // token list. Each token is validated and normalized independently;
  // an unrecognized or malformed token is dropped with one console.warn,
  // and every other valid token in the same list still applies — see this
  // section's own doc comment above for why that differs from
  // parseCountdownTierPairs' fail-the-whole-attribute choice.
  function parseWatchEffects(rawValue: any, root: any) {
    const raw = String(rawValue == null ? "" : rawValue);
    const effects: any[] = [];
    for (const rawToken of raw.split(",")) {
      const token = rawToken.trim();
      if (!token) continue;
      if (token === "title") {
        const message = root.getAttribute && root.getAttribute(WATCH_TITLE_ATTR);
        if (!message) {
          console.warn(
            "[gosx] " + WATCH_EFFECT_ATTR + " \"title\" has no " + WATCH_TITLE_ATTR
            + " on this element; the title effect is disabled",
          );
          continue;
        }
        effects.push({ kind: "title", message: message });
        continue;
      }
      if (token.indexOf("class:") === 0) {
        const rest = token.slice("class:".length);
        const at = rest.indexOf("@");
        const name = (at === -1 ? rest : rest.slice(0, at)).trim();
        const selector = at === -1 ? null : rest.slice(at + 1).trim();
        if (!name || (at !== -1 && !selector)) {
          console.warn(
            "[gosx] invalid " + WATCH_EFFECT_ATTR + " token " + JSON.stringify(token) + "; this effect is disabled",
          );
          continue;
        }
        effects.push({ kind: "class", name: name, selector: selector });
        continue;
      }
      if (token.indexOf("cue:") === 0) {
        const name = token.slice("cue:".length).trim();
        if (!Object.prototype.hasOwnProperty.call(WATCH_CUE_NAMES, name)) {
          console.warn(
            "[gosx] invalid " + WATCH_EFFECT_ATTR + " cue name " + JSON.stringify(name)
            + "; must be \"beep\" or \"chime\"",
          );
          continue;
        }
        effects.push({ kind: "cue", name: name });
        continue;
      }
      console.warn("[gosx] unrecognized " + WATCH_EFFECT_ATTR + " token " + JSON.stringify(token) + "; this effect is disabled");
    }
    return effects;
  }

  function findWatchRootElements() {
    const found: any[] = [];
    walkElements(document.body, function(node: any) {
      if (node.hasAttribute && node.hasAttribute(WATCH_ATTR)) {
        found.push(node);
      }
      return true;
    });
    return found;
  }

  // buildWatchState turns one data-gosx-watch element into the internal
  // record evaluateWatchRecord reads, or null for a condition that fails
  // to parse at all.
  //
  // record.key is what watchActiveState (module-level, never reset by
  // watchGeneration) uses to remember whether this watcher was already
  // active across a rescan: the watch element's own id when it has one
  // ("id:" prefix), or its position among data-gosx-watch elements in
  // document order otherwise ("pos:" prefix). A DOM node carrying
  // data-gosx-watch does not survive a revalidation swap (replaceBody
  // clones a fresh document's body contents wholesale — see replaceBody
  // above), so node identity itself cannot back this memory across a
  // swap; id or document position are the two stable-enough proxies for
  // "the same logical watcher" available with no further author
  // cooperation. An app whose watch elements have no id AND whose count
  // or order can change between renders will not get correct cross-swap
  // transition memory from the positional fallback — give a watch element
  // a stable id whenever its position in the document can change.
  function buildWatchState(root: any, index: any) {
    const rawCondition = root.getAttribute(WATCH_ATTR);
    const condition = parseWatchCondition(rawCondition);
    if (!condition) {
      console.warn(
        "[gosx] invalid " + WATCH_ATTR + " value " + JSON.stringify(String(rawCondition || ""))
        + "; must be \"<attrName>=<value>\" or \"<attrName>=@<selector>[<attrName>]\""
        + "; this watcher is disabled",
      );
      return null;
    }
    const effects = root.hasAttribute(WATCH_EFFECT_ATTR)
      ? parseWatchEffects(root.getAttribute(WATCH_EFFECT_ATTR), root)
      : [];
    const key = root.id ? ("id:" + root.id) : ("pos:" + index);
    return { root: root, key: key, condition: condition, effects: effects };
  }

  function applyWatchClassEffect(record: any, effect: any, active: any) {
    const target = effect.selector ? safeQuerySelector(effect.selector) : record.root;
    if (!target) return;
    setElementClassActive(target, effect.name, active);
  }

  // startTitleFlash begins alternating document.title between `message`
  // and the pre-flash original every WATCH_TITLE_FLASH_INTERVAL_MS, the
  // classic "New message!" tab-flash pattern. Only one flash runs at a
  // time (document.title is one shared global) — a later watcher's
  // false-to-true transition takes ownership and replaces the message,
  // but the ORIGINAL title captured here is only ever the one seen before
  // the FIRST flash of the current run, never an already-flashing value.
  //
  // Called on every evaluation where the owning record's condition is
  // active, not only on the false-to-true edge (see applyWatchTitleEffect
  // below) — setupPageWatchers re-evaluates every record on EVERY rescan:
  // a real soft navigation, or (since gosx:region:after) an unrelated
  // region's own swap, which for a polled region can land every second. A
  // same-owner call while already flashing compares document.title's
  // CURRENT value against titleFlashShowingMessage's own expectation
  // (message, or titleFlashOriginalTitle) and writes only on a mismatch —
  // covering two real cases with one check: a soft navigation applies the
  // incoming document's own <title> BEFORE setupPageWatchers runs (the
  // same way a real browser navigation updates the tab title), which
  // knocks document.title away from what the toggle last set and must be
  // reasserted immediately; a gosx:region:after rescan never touches
  // document.title at all, so it always matches and this function leaves
  // the toggle's current phase — "on" or "off" — completely undisturbed.
  // Without that distinction, an unconditional reassert (this function's
  // behavior before the gosx:region:after fix) would stomp the "off" phase
  // back to `message` on every single region-triggered rescan, and a
  // polled region's own rescan can land close to once a second — often
  // enough that the "off" phase would never actually get a chance to show.
  function startTitleFlash(ownerKey: any, message: any) {
    if (typeof document === "undefined" || typeof document.title !== "string") return;
    if (titleFlashOwnerKey === ownerKey && titleFlashHandle != null) {
      titleFlashMessage = message;
      const expected = titleFlashShowingMessage ? titleFlashMessage : titleFlashOriginalTitle;
      if (document.title !== expected) {
        titleFlashShowingMessage = true;
        document.title = message;
      }
      return;
    }
    if (titleFlashHandle == null) {
      titleFlashOriginalTitle = document.title;
    } else {
      clearInterval(titleFlashHandle);
    }
    titleFlashOwnerKey = ownerKey;
    titleFlashMessage = message;
    titleFlashShowingMessage = true;
    document.title = message;
    titleFlashHandle = setInterval(function() {
      titleFlashShowingMessage = !titleFlashShowingMessage;
      document.title = titleFlashShowingMessage ? titleFlashMessage : titleFlashOriginalTitle;
    }, WATCH_TITLE_FLASH_INTERVAL_MS);
  }

  // stopTitleFlash restores the original title exactly and clears the
  // timer, but only if `ownerKey` is still the flash's current owner — a
  // stale stop request (for example a watcher whose condition already
  // cleared once, arriving after another watcher has since taken over the
  // flash) must not cut off the CURRENT owner's alert.
  function stopTitleFlash(ownerKey: any) {
    if (titleFlashOwnerKey !== ownerKey) return;
    if (titleFlashHandle != null) {
      clearInterval(titleFlashHandle);
      titleFlashHandle = null;
    }
    if (titleFlashOriginalTitle != null) {
      document.title = titleFlashOriginalTitle;
    }
    titleFlashOwnerKey = null;
    titleFlashOriginalTitle = null;
    titleFlashMessage = null;
    titleFlashShowingMessage = false;
  }

  function onTitleFlashWindowFocus() {
    if (titleFlashOwnerKey != null) {
      stopTitleFlash(titleFlashOwnerKey);
    }
  }

  // applyWatchTitleEffect is "title"'s half of evaluateWatchRecord's
  // per-effect dispatch below — level-tied to `active`, exactly like
  // applyWatchClassEffect, and for the same reason startTitleFlash's own
  // doc comment above explains: unlike a CSS class (nothing else in this
  // runtime ever touches one an author added), document.title is reset by
  // navigation itself on every swap, so "only fire on the edge" would lose
  // the flash on the very next swap where the condition simply stays true.
  function applyWatchTitleEffect(record: any, effect: any, active: any) {
    if (active) {
      startTitleFlash(record.key, effect.message);
    } else if (titleFlashOwnerKey === record.key) {
      stopTitleFlash(record.key);
    }
  }

  // evaluateWatchRecord is the entire per-watcher evaluation
  // setupPageWatchers below runs once per record, at page boot and after
  // every soft navigation/revalidation swap (see this section's own scope
  // note above). "class" and "title" effects are level-tied — reapplied
  // every call from the current `active` value, regardless of whether it
  // differs from the last evaluation. Only "cue" is genuinely
  // edge-triggered: an audible alert must never replay on a swap whose
  // condition merely stays true, so it fires exactly once, on the specific
  // false-to-true edge watchActiveState's remembered value reveals.
  function evaluateWatchRecord(record: any) {
    const active = evaluateWatchCondition(record);
    const wasActive = watchActiveState.get(record.key) === true;
    for (const effect of record.effects) {
      if (effect.kind === "class") {
        applyWatchClassEffect(record, effect, active);
      } else if (effect.kind === "title") {
        applyWatchTitleEffect(record, effect, active);
      }
    }
    if (active && !wasActive) {
      for (const effect of record.effects) {
        if (effect.kind === "cue") {
          playCountdownCue(effect.name);
        }
      }
    }
    watchActiveState.set(record.key, active);
  }

  function teardownPageWatchers() {
    watchRoots = [];
  }

  // setupPageWatchers scans for every data-gosx-watch element on page
  // boot, after every soft navigation (see finalizeNavigation and the
  // initial-document replay below), and after every gosx:region:after
  // rescan (see the listener near the bottom of this file) — the same
  // lifecycle setupPageCountdowns follows just above, and the mechanism
  // this section's own scope note documents. Each record is built AND
  // evaluated in the same pass: this
  // is what lets a watcher whose condition is already true the first time
  // it is ever seen (the primary gosx#214 scenario — a revalidation swap
  // that introduces a freshly-true data-on-clock attribute) fire its
  // effects immediately, since watchActiveState.get(key) reads undefined
  // (never "already active") for a key it has not seen before.
  function setupPageWatchers() {
    // Every call — page boot, every soft navigation, and every
    // gosx:region:after rescan — starts a new generation, even one that
    // ends up finding no watch roots at all. See watchGeneration's
    // declaration for why.
    watchGeneration += 1;
    teardownPageWatchers();
    const records: any[] = [];
    const roots = findWatchRootElements();
    for (let i = 0; i < roots.length; i += 1) {
      // Mirrors setupPageCountdowns' own try/catch below: one bad watcher
      // must degrade to "this watcher is disabled", never take down the
      // rest of the navigation runtime's boot.
      let record: any = null;
      try {
        record = buildWatchState(roots[i], i);
      } catch (error) {
        reportNavigationFailure("watch setup", error, { source: windowLocationHref() });
      }
      if (record) records.push(record);
    }
    watchRoots = records;
    for (const record of watchRoots) {
      try {
        evaluateWatchRecord(record);
      } catch (error) {
        reportNavigationFailure("watch evaluate", error, { source: windowLocationHref() });
      }
    }
  }

  // ---------------------------------------------------------------------
  // Declarative list filter (data-gosx-filter, gosx#215)
  //
  // An input declares FILTER_ATTR set to the list it filters: an element
  // id, or (when no element carries that id) a CSS selector — the same
  // "try an id first, fall back to a selector" convenience
  // resolveFilterTarget below gives an author who does not want to write
  // "#" for the common case. Each row inside that target — any descendant,
  // not only a direct child, so a <table>/<tbody>/<tr> shape works exactly
  // like a flat list — carries FILTER_TEXT_ATTR with the text to search;
  // the runtime reads this attribute, never a row's own rendered
  // textContent, so the server can normalize case, whitespace, and fold in
  // search terms (a player's team or position) that never render visibly.
  //
  // Filtering itself is a case-insensitive substring match against the
  // trimmed, lower-cased input value, applied FILTER_DEBOUNCE_MS after the
  // last keystroke (via the delegated "input" listener below) so a fast
  // typist does not force a reflow on every character. An empty input
  // (after trimming) matches every row — "shows all" is the literal empty
  // case of the same match rule, not a special path.
  //
  // A row that would be hidden is instead left alone — never fought out
  // from under the visitor — while it is under active interaction:
  // rowIsFilterGuarded below covers a row containing the focused control
  // (document.activeElement) and a row the pointer currently sits over
  // (filterHoverRow, kept live by the delegated "mouseover"/"mouseout"
  // listeners below — the same delegation shape onMouseOver above already
  // uses for prefetch, rather than a live ":hover" match this runtime
  // would otherwise have to re-derive per row on every apply). The guard
  // is re-checked on every apply, not cached — so the very next apply
  // (another keystroke, or the next rescan) hides a once-guarded row as
  // soon as the interaction has actually ended by then. Leaving an
  // interaction does not itself trigger a fresh apply; the row waits for
  // whatever apply comes next.
  //
  // FILTER_HIDDEN_CLASS is a class hook, exactly like the reorder section's
  // own class hooks below: the runtime toggles the class, the application's
  // own CSS decides what a hidden row actually looks like (display: none,
  // an animated collapse, or something else entirely). FILTER_ANNOUNCE_ATTR
  // (any truthy value under managedFormShorthandTruthy's rule) opts an
  // input into an "N of M shown" live-region announcement after every
  // apply, reusing the shared aria-live region announceNavigation already
  // maintains — the cheapest possible accessible count, one shared region
  // rather than a second one this feature would otherwise have to own —
  // except a gosx:region:after rescan's own apply, which suppresses the
  // announcement (see setupPageFilters' and applyFilterRecord's own doc
  // comments).
  //
  // Like data-gosx-watch, a filter is rebuilt from scratch at page boot and
  // after every soft navigation or revalidation swap (setupPageFilters,
  // called from finalizeNavigation and the initial-document replay below)
  // — replaceBody clones a fresh document's body contents wholesale, so
  // neither the input's typed value nor the rows' hidden state survives a
  // swap on their own. filterQueryState (module-level, keyed the same way
  // watchActiveState is — see its own declaration above) remembers the
  // query text ACROSS that rebuild: setupPageFilters restores it onto the
  // freshly-rendered input's own .value and re-applies it against the
  // freshly-rendered rows in the same pass, so a swap mid-search neither
  // loses what the visitor already typed nor reverts an already-filtered
  // list back to showing everything.
  // ---------------------------------------------------------------------

  // resolveFilterTarget tries `value` as an element id first (the common,
  // no-punctuation-required case: data-gosx-filter="draft-pool-list") and
  // falls back to a CSS selector (data-gosx-filter=".draft-pool tbody")
  // when no element has that id. Returns null for an empty value or one
  // that matches nothing either way.
  function resolveFilterTarget(rawValue: any) {
    const value = String(rawValue == null ? "" : rawValue).trim();
    if (!value) return null;
    if (typeof document.getElementById === "function") {
      const byId = document.getElementById(value);
      if (byId) return byId;
    }
    return safeQuerySelector(value);
  }

  function findFilterInputElements() {
    return collectElements(document.body, function(node: any) {
      return node.hasAttribute && node.hasAttribute(FILTER_ATTR);
    });
  }

  // buildFilterState turns one data-gosx-filter input into the internal
  // record applyFilterRecord below reads, or null for a target that fails
  // to resolve at all. record.key mirrors buildWatchState's own key
  // (gosx#214): the input's own id ("id:" prefix) when it has one, or its
  // position among data-gosx-filter inputs in document order otherwise
  // ("pos:" prefix) — see filterQueryState's declaration above for why
  // this key, not the DOM node, is what carries the query across a swap.
  function buildFilterState(input: any, index: any) {
    const rawTarget = input.getAttribute(FILTER_ATTR);
    const target = resolveFilterTarget(rawTarget);
    if (!target) {
      console.warn(
        "[gosx] " + FILTER_ATTR + " target " + JSON.stringify(String(rawTarget || ""))
        + " does not match any element id or selector; this filter is disabled",
      );
      return null;
    }
    const key = input.id ? ("id:" + input.id) : ("pos:" + index);
    const rawQuery = filterQueryState.has(key) ? filterQueryState.get(key) : "";
    return {
      input: input,
      target: target,
      key: key,
      rawQuery: rawQuery,
      announce: input.hasAttribute(FILTER_ANNOUNCE_ATTR)
        && managedFormShorthandTruthy(input.getAttribute(FILTER_ANNOUNCE_ATTR)),
      debounceHandle: null,
    };
  }

  function normalizeFilterQuery(raw: any) {
    return String(raw == null ? "" : raw).trim().toLowerCase();
  }

  function filterRowsOf(target: any) {
    return collectElements(target, function(node: any) {
      return node.hasAttribute && node.hasAttribute(FILTER_TEXT_ATTR);
    });
  }

  // closestFilterRow walks up from `node` to the nearest ancestor (or
  // `node` itself) carrying FILTER_TEXT_ATTR — mirrors closestLink's own
  // ancestor walk above, applied to filter rows instead of managed links.
  function closestFilterRow(node: any) {
    let current: any = node;
    while (current) {
      if (current.hasAttribute && current.hasAttribute(FILTER_TEXT_ATTR)) {
        return current;
      }
      current = current.parentNode;
    }
    return null;
  }

  // onFilterPointerOver keeps filterHoverRow live: every "mouseover" (which
  // bubbles and re-fires as the pointer crosses each descendant) recomputes
  // the current row from the live event target, so this stays correct
  // through a drag or a scroll with no polling of its own.
  function onFilterPointerOver(event: any) {
    filterHoverRow = closestFilterRow(event.target);
  }

  // onFilterPointerOut clears filterHoverRow only when the pointer has
  // actually left the current row — not on every "mouseout" a move between
  // two descendants OF THE SAME row also fires. event.relatedTarget is the
  // element the pointer is entering; if that element (or one of its
  // ancestors) is still the same row, onFilterPointerOver above already
  // re-asserts it as part of the same pointer move and there is nothing to
  // clear here.
  function onFilterPointerOut(event: any) {
    if (closestFilterRow(event.relatedTarget) === filterHoverRow) {
      return;
    }
    filterHoverRow = null;
  }

  // rowIsFilterGuarded reports whether `row` is under active interaction
  // right now — see this section's own doc comment above for why a
  // guarded row is left alone rather than hidden.
  function rowIsFilterGuarded(row: any) {
    const active = document.activeElement;
    if (active && typeof row.contains === "function" && row.contains(active)) {
      return true;
    }
    return row === filterHoverRow;
  }

  // applyFilterRecord is the whole match-and-hide pass for one filter
  // input: read every row's FILTER_TEXT_ATTR, compare it against the
  // record's current query, and toggle FILTER_HIDDEN_CLASS accordingly — a
  // row that fails the match but is currently guarded (see
  // rowIsFilterGuarded above) keeps its current visibility instead of
  // being hidden out from under the visitor. Called after every debounced
  // keystroke and once per record on every rescan (setupPageFilters
  // below), so an empty query (or a guard that has since cleared) always
  // converges to the correct shown/hidden state within one apply.
  // announceEnabled defaults to true — both call sites that omit it
  // (onFilterInput's own debounced apply below, and any future direct
  // caller) always want the announcement a real keystroke earns.
  // setupPageFilters is the only caller that ever passes false, and only
  // for its own gosx:region:after rescan pass; see its own doc comment for
  // why.
  function applyFilterRecord(record: any, announceEnabled?: any) {
    if (!record.target) return;
    const rows = filterRowsOf(record.target);
    const query = normalizeFilterQuery(record.rawQuery);
    let shown = 0;
    for (const row of rows) {
      const text = String((row.getAttribute && row.getAttribute(FILTER_TEXT_ATTR)) || "").toLowerCase();
      const matches = !query || text.indexOf(query) !== -1;
      const hide = !matches && !rowIsFilterGuarded(row);
      setElementClassActive(row, FILTER_HIDDEN_CLASS, hide);
      if (!hide) shown += 1;
    }
    if (record.announce && announceEnabled !== false) {
      announceNavigation(shown + " of " + rows.length + " shown");
    }
  }

  function findFilterRecordForInput(node: any) {
    for (const record of filterRoots) {
      if (record.input === node) return record;
    }
    return null;
  }

  // onFilterInput is the delegated "input" listener every data-gosx-filter
  // input shares (see the document.addEventListener call near the bottom
  // of this file), the same delegation shape onClick/onMouseOver/onFocusIn
  // already use. The raw value is remembered — both on the record and in
  // filterQueryState, so a swap mid-debounce still carries the visitor's
  // latest keystroke — immediately; only the actual match-and-hide pass
  // (applyFilterRecord) waits out FILTER_DEBOUNCE_MS of quiet.
  function onFilterInput(event: any) {
    const record = findFilterRecordForInput(event.target);
    if (!record) return;
    const raw = String(event.target.value == null ? "" : event.target.value);
    record.rawQuery = raw;
    filterQueryState.set(record.key, raw);
    if (record.debounceHandle != null) {
      clearTimeout(record.debounceHandle);
    }
    record.debounceHandle = setTimeout(function() {
      record.debounceHandle = null;
      applyFilterRecord(record);
    }, FILTER_DEBOUNCE_MS);
  }

  function teardownPageFilters() {
    for (const record of filterRoots) {
      if (record.debounceHandle != null) {
        clearTimeout(record.debounceHandle);
      }
    }
    filterRoots = [];
  }

  // setupPageFilters scans for every data-gosx-filter input on page boot,
  // after every soft navigation (see finalizeNavigation and the
  // initial-document replay below), and after every gosx:region:after
  // rescan (see the listener near the bottom of this file) — the same
  // rescan lifecycle setupPageWatchers follows just above. Each record
  // restores its remembered query (filterQueryState) onto the
  // freshly-rendered input's own .value and re-applies it against the
  // freshly-rendered rows in the same pass — see this section's own doc
  // comment for why both halves of that are necessary.
  //
  // options.announce defaults to true: page boot and a real soft
  // navigation both still announce "N of M shown" for every
  // data-gosx-filter-announce input, exactly as before this parameter
  // existed. The gosx:region:after listener is the one caller that passes
  // { announce: false } — announceNavigation's shared aria-live region is
  // meant for a result the visitor's own action changed (a keystroke, a
  // real page navigation), not a rescan some unrelated region's own swap
  // silently triggered elsewhere on the page; a polled region can rescan
  // every second, and re-reading out the same unchanged count that often
  // would drown out anything else the page announces.
  function setupPageFilters(options?: any) {
    const opts = options || {};
    const announce = opts.announce !== false;
    filterGeneration += 1;
    teardownPageFilters();
    const inputs = findFilterInputElements();
    const records: any[] = [];
    for (let i = 0; i < inputs.length; i += 1) {
      // Mirrors setupPageWatchers' own try/catch above: one bad filter
      // must degrade to "this filter is disabled", never take down the
      // rest of the navigation runtime's boot.
      let record: any = null;
      try {
        record = buildFilterState(inputs[i], i);
      } catch (error) {
        reportNavigationFailure("filter setup", error, { source: windowLocationHref() });
      }
      if (!record) continue;
      if (record.rawQuery && typeof record.input.value !== "undefined") {
        record.input.value = record.rawQuery;
      }
      records.push(record);
    }
    filterRoots = records;
    for (const record of filterRoots) {
      try {
        applyFilterRecord(record, announce);
      } catch (error) {
        reportNavigationFailure("filter apply", error, { source: windowLocationHref() });
      }
    }
  }

  // ---------------------------------------------------------------------
  // Live-bound regions (data-gosx-live-*, gosx#217)
  //
  // A live region declares LIVE_SRC_ATTR (a same-origin JSON object) and
  // LIVE_INTERVAL_ATTR (the same whole-seconds/whole-minutes duration
  // subset parseRevalidateInterval accepts) on its own root. Every
  // descendant carrying LIVE_BIND_ATTR — the root itself counts as its own
  // descendant here — has its text kept in sync with one key from that
  // object: a bare top-level key ("mode"), or a "."-separated chain
  // through nested objects for one level of grouping ("status.mode").
  // There is no array-index or selector syntax; a record keyed by an
  // identity the app cares about (a team, a matchup) is the app's own flat
  // key server-side ("score:t42"), the same way the polled object's shape
  // is already the app's choice. Only a string, number, or boolean value
  // is bindable — a missing key, a null value, or an object/array value
  // leaves the element's current text untouched rather than blanking it.
  // LIVE_FLASH_CLASS_ATTR, on the same bound element, names a class the
  // runtime removes and re-adds (retriggering a CSS animation) whenever
  // that element's resolved text actually changes.
  //
  // Unlike REVALIDATE_INTERVAL_ATTR's single page-wide root, MANY
  // independent live regions can exist on one page — findLiveRegionRoots
  // below returns every one — each on its own timer, because each is
  // free to poll a different source at a different cadence (a fast score
  // tick, a slower roster note). And unlike the page-wide poll, each
  // fires its first tick immediately at setup (subject to the same
  // guards below), rather than waiting out a full interval, because the
  // tick's own action here is the cheap text patch itself, not a
  // decision about whether a much heavier full-page revalidation is
  // worth doing.
  //
  // A tick skips entirely, with no fetch and no DOM write, in the same
  // cases a page-wide revalidate tick does (document hidden, a
  // navigation or form submission in flight), plus one more scoped to
  // the region itself: the document's focused element, or an element
  // under an active pointer, anywhere inside the region root. This is
  // the same "never disturb an interaction in progress" contract
  // REORDER_CONTAINER_ATTR's own periodic-revalidation pause
  // (suspendRevalidation above) enforces for its drag gesture, scoped
  // here to the one region instead of the whole page — patching a
  // sibling's score text should never stall because a manager is filling
  // in a form somewhere else on the page, but it must never land under a
  // pointer or a focused control it would otherwise disturb.
  //
  // Each region also sends `If-None-Match` once a response has carried
  // an `ETag`, treating a 304 as "unchanged", and skips re-applying a
  // response whose body is byte-identical to the last one even without
  // an `ETag` — the same body-diff short-circuit pollRevalidateSrc above
  // already uses for the page-wide poll.
  //
  // Manual refresh (gosx#228): LIVE_SIGNAL_ATTR and LIVE_ON_ATTR give a
  // live region the same trigger vocabulary data-gosx-region already has —
  // see regions.ts's own RegionSignalAttr/RegionEventsAttr — instead of
  // interval polling being the only way to force a fetch. A managed
  // action's result can update a shared signal a region declares with
  // LIVE_SIGNAL_ATTR, or broadcast a hub event a region names in
  // LIVE_ON_ATTR (space/comma-separated), and either one refetches that one
  // region immediately: the "Sync now" control an app used to need bespoke
  // JS for is just a managed action wired to the signal or hub event a live
  // region is already listening for. Both are optional and compose with
  // LIVE_INTERVAL_ATTR and with each other; LIVE_INTERVAL_ATTR itself is no
  // longer required — a region with only a signal or event trigger polls
  // never and refreshes only on that trigger. A signal- or
  // hub-event-triggered refresh is a deliberately different case from the
  // interval poll above: an explicit, discrete, user-caused trigger is not
  // a background poll, so it is allowed to land even while the document is
  // hidden, a navigation is in flight, or the region holds focus or an
  // active pointer — the same distinction regions.ts's own docs draw
  // between its interval trigger and its signal/hub-event triggers (see
  // runLiveRegionFetch vs. runLiveRegionIntervalTick below). The one guard
  // every trigger kind shares, manual or not, is record.inFlight: a region
  // already mid-fetch never starts a second, overlapping one:
  // record.inFlight simply stays a boolean skip-if-busy latch here (unlike
  // regions.ts's own AbortController-backed abort-and-restart for a signal
  // or hub-event trigger) — a live region's own tick is a cheap read-only
  // GET with no per-request state to discard, so a trigger that lands
  // mid-fetch is dropped rather than restarted, and whichever fetch is
  // already in flight is left to finish and apply normally.
  let liveRegionRecords: any[] = [];

  // activeLivePointerTarget tracks the element under a currently-held
  // pointer, document-wide, for the interaction guard below — one
  // delegated listener pair for every live region, not one per region,
  // mirroring the reorder section's own single delegated pointerdown
  // listener pattern above. Installed lazily, at most once, the first time
  // setupLiveRegions actually finds a live region — never on a page that
  // carries no data-gosx-live-interval element at all, so a page without
  // this feature adds no listener overhead for it.
  let activeLivePointerTarget: any = null;
  let livePointerListenersInstalled = false;

  function clearActiveLivePointerTarget() {
    activeLivePointerTarget = null;
  }

  function ensureLivePointerListeners() {
    if (livePointerListenersInstalled) return;
    livePointerListenersInstalled = true;
    document.addEventListener("pointerdown", function(event: any) {
      activeLivePointerTarget = (event && event.target) || null;
    }, { passive: true });
    document.addEventListener("pointerup", clearActiveLivePointerTarget, { passive: true });
    document.addEventListener("pointercancel", clearActiveLivePointerTarget, { passive: true });
  }

  function elementContainsNode(root: any, node: any) {
    if (!root || !node) return false;
    if (root === node) return true;
    return !root.contains || root.contains(node);
  }

  // liveRegionInteractionActive is the region-scoped counterpart to
  // focusedControlBlocksRevalidation above: true while the document's own
  // focused element (ignoring the default "nothing focused" state, where
  // document.activeElement reads as <body> and would otherwise match
  // every region) or the element under an active pointer sits anywhere
  // inside root.
  function liveRegionInteractionActive(root: any) {
    const active = document.activeElement;
    if (active && active !== document.body && elementContainsNode(root, active)) {
      return true;
    }
    return elementContainsNode(root, activeLivePointerTarget);
  }

  // A candidate root is any element carrying LIVE_INTERVAL_ATTR (unchanged:
  // this is also how a -interval set with no -src still reaches
  // createLiveRegionRecord's own "requires data-gosx-live-src" warning
  // below) OR LIVE_SRC_ATTR, LIVE_SIGNAL_ATTR, or LIVE_ON_ATTR alone — a
  // live region no longer needs an interval at all when a signal or
  // hub-event trigger is its only refresh source (gosx#228).
  function findLiveRegionRoots() {
    const found: any[] = [];
    walkElements(document.body, function(node: any) {
      if (
        node.hasAttribute
        && (
          node.hasAttribute(LIVE_SRC_ATTR)
          || node.hasAttribute(LIVE_INTERVAL_ATTR)
          || node.hasAttribute(LIVE_SIGNAL_ATTR)
          || node.hasAttribute(LIVE_ON_ATTR)
          || node.hasAttribute(LIVE_MODE_ATTR)
        )
      ) {
        found.push(node);
      }
      return true;
    });
    return found;
  }

  // splitLiveEvents mirrors regions.ts's own splitEvents byte for byte —
  // this file resolves runtime globals independently of that one (see this
  // section's own header comment), so the small parse is duplicated here
  // rather than imported.
  function splitLiveEvents(spec: any) {
    return String(spec || "")
      .split(/[\s,]+/)
      .map(function(segment: any) { return segment.trim(); })
      .filter(Boolean);
  }

  function findLiveBindElements(root: any) {
    const found: any[] = [];
    walkElements(root, function(node: any) {
      if (node.hasAttribute && (node.hasAttribute(LIVE_BIND_ATTR) || node.hasAttribute(LIVE_BIND_ATTRIBUTE_ATTR) || node.hasAttribute(LIVE_BIND_CLASS_ATTR))) found.push(node);
      return true;
    });
    return found;
  }

  // resolveLiveBindValue walks a "."-separated key chain through plain
  // objects only — never through an array, and never past a missing key
  // — mirroring isValidLiveBindKeyValue's own shape check in
  // ir/validate.go.
  function resolveLiveBindValue(payload: any, key: any) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return undefined;
    }
    let cursor: any = payload;
    for (const segment of String(key || "").split(".")) {
      if (!segment || cursor == null || typeof cursor !== "object" || Array.isArray(cursor)) {
        return undefined;
      }
      if (!Object.prototype.hasOwnProperty.call(cursor, segment)) {
        return undefined;
      }
      cursor = cursor[segment];
    }
    return cursor;
  }

  // liveBindTextValue stringifies only the three JSON scalar kinds a text
  // node can meaningfully show; null, an object, and an array all return
  // null so the caller leaves the element's current text alone instead of
  // rendering "null", "[object Object]", or a JSON dump.
  function liveBindTextValue(value: any) {
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    return null;
  }

  // flashLiveBindElement removes then re-adds className, editing the class
  // attribute directly rather than through element.classList — the same
  // getAttribute/setAttribute convention setElementClassActive above
  // documents for every other class read/write in this file. Unlike
  // setElementClassActive, this write is unconditional: a flash must
  // restart its CSS animation even when className was already present from
  // a still-running previous flash, so there is no "already has it, skip"
  // short-circuit here.
  function flashLiveBindElement(node: any, className: any) {
    if (!className || !node || typeof node.getAttribute !== "function" || typeof node.setAttribute !== "function") {
      return;
    }
    const withoutFlashClass = elementClassNames(node).filter(function(name: any) {
      return name !== className;
    });
    node.setAttribute("class", withoutFlashClass.join(" "));
    // A real browser needs one reflow between the remove and the re-add for
    // the class's CSS animation to restart. Reading an undefined property
    // on a detached or synthetic element (a test double) is a harmless
    // no-op rather than a throw, so this needs no extra guard.
    void node.offsetWidth;
    withoutFlashClass.push(className);
    node.setAttribute("class", withoutFlashClass.join(" "));
  }

  // applyLiveBindPayload patches every LIVE_BIND_ATTR descendant of root
  // from one polled JSON object, comparing each element's NEXT text
  // directly against its CURRENT text (not a remembered "last applied"
  // value) — the same compare-then-flash-only-on-change contract the
  // gridiron-2000 score sync this feature replaces already used, so a
  // region's very first tick can still apply (silently, unless the value
  // actually differs from what the server rendered) without a separate
  // "baseline" concept. Malformed JSON is a silent failure, same as any
  // other poll body this file cannot use — the next tick tries again.
  function applyLiveBindPayload(root: any, rawBody: any) {
    let payload: any;
    try {
      payload = JSON.parse(rawBody);
    } catch (_error) {
      return;
    }
    applyLiveBindObject(root, payload);
  }

  // A POSITIVE allowlist: an attribute bind writes only these targets, so
  // the gate stays correct as the DOM grows. Refused by omission: every
  // event handler, style, srcdoc, src, srcset, poster, ping, background,
  // action, formaction, target, id, name, class, xlink:href (a target
  // containing a colon is unreachable anyway — parseLiveBindPairs below
  // splits on the first colon, leaving a bare "xlink" target, which this
  // allowlist refuses on its own), and every runtime-owned data-gosx-*
  // attribute. data-gosx-countdown is allowed because retargeting a
  // countdown is this primitive's purpose; a node that also declares
  // data-gosx-countdown-then is refused, so a payload can never trigger a
  // revalidation. data-csrf-token and data-csrf are refused even though
  // neither carries a data-gosx- prefix: csrfTokenFromElement reads both,
  // so a bind must never be able to rewrite the token an action
  // submission later trusts. Every other data-* and aria-* name is read
  // only by the consumer's own code; the runtime reads none of them.
  const LIVE_BIND_ATTR_NAME_PATTERN = /^[A-Za-z_][-A-Za-z0-9_.]*$/;
  // Every one of these four target maps is built with Object.create(null)
  // and checked through liveBindTargetMapHas rather than a bracket lookup
  // or bare truthiness test — the same pattern findCountdownSegments
  // documents in full above (gosx#178 review finding B2): a bind target
  // is untrusted, author-controlled attribute data, and a plain object
  // literal answers a lookup like map["constructor"], map["__proto__"],
  // or map["hasOwnProperty"] truthy without that name ever having been
  // added to the map. Every one of those three is refused TODAY only by
  // the accident of which check in liveBindAttrTargetAllowed happens to
  // run first (LIVE_BIND_REFUSED_DATA_TARGETS's own inherited-property
  // lookup returns a truthy function/object for each of them, which this
  // function's "if refused, return false" branch happens to treat as a
  // refusal) — not because any of these maps was designed to reject them.
  // A null-prototype object removes the whole class of accident: it has
  // no inherited properties for an untrusted key to ever collide with.
  function liveBindTargetMap(names: any) {
    const map: any = Object.create(null);
    for (const name of names) map[name] = true;
    return map;
  }
  function liveBindTargetMapHas(map: any, name: any) {
    return Object.prototype.hasOwnProperty.call(map, name);
  }
  const LIVE_BIND_PLAIN_TARGETS = liveBindTargetMap(["title", "value", "datetime", "disabled", "hidden"]);
  const LIVE_BIND_BOOLEAN_TARGETS = liveBindTargetMap(["disabled", "hidden"]);
  const LIVE_BIND_URL_TARGETS = liveBindTargetMap(["href"]);
  const LIVE_BIND_REFUSED_DATA_TARGETS = liveBindTargetMap(["data-csrf-token", "data-csrf"]);

  function liveBindAttrTargetAllowed(node: any, target: any, value: any) {
    const name = String(target || "").toLowerCase();
    if (!name || !LIVE_BIND_ATTR_NAME_PATTERN.test(name)) return false;
    if (name === COUNTDOWN_ATTR) return !(node && node.hasAttribute && node.hasAttribute(COUNTDOWN_THEN_ATTR));
    if (name.indexOf("data-gosx-") === 0) return false;
    if (liveBindTargetMapHas(LIVE_BIND_REFUSED_DATA_TARGETS, name)) return false;
    if (name.indexOf("data-") === 0 || name.indexOf("aria-") === 0 || liveBindTargetMapHas(LIVE_BIND_PLAIN_TARGETS, name)) return true;
    if (liveBindTargetMapHas(LIVE_BIND_URL_TARGETS, name)) {
      // Browsers drop ASCII whitespace and control characters inside a URL
      // before resolving its scheme ("java\tscript:" runs), so strip every
      // code point <= 0x20 before the scheme test. Browsers also map a
      // backslash to a forward slash while resolving a URL with a special
      // scheme (http/https among them), so "/\evil.example/x" and
      // "\\evil.example/x" both resolve exactly like "//evil.example/x" —
      // normalize every backslash to a forward slash before EITHER check,
      // or both checks below run against a string a browser never
      // actually sees.
      const clean = String(value).replace(/[\u0000-\u0020]/g, "");
      const norm = clean.replace(/\\/g, "/");
      if (/^[a-z][a-z0-9+.-]*:/i.test(norm)) return /^https?:/i.test(norm);
      return norm.indexOf("//") !== 0;
    }
    return false;
  }

  // liveBindBooleanValue interprets a boolean attribute bind's resolved
  // value (data-gosx-live-bind-attr targeting "hidden" or "disabled",
  // LIVE_BIND_BOOLEAN_TARGETS above): true and the string "true" both
  // mean "present"; false, the string "false", and a JSON null all mean
  // "absent" — a boolean HTML attribute's state is its presence, never
  // its stringified value, so writing the literal text "true"/"false"
  // into the attribute (the way liveBindTextValue would for any other
  // target) would be wrong even though it looks right at a glance. Any
  // other type (a number, an object, an unrecognized string, or a
  // missing key) resolves undefined so the caller leaves the attribute
  // untouched, the same "ignore, don't guess" contract a class bind's
  // non-boolean value already follows.
  function liveBindBooleanValue(value: any) {
    if (typeof value === "boolean") return value;
    if (value === "true") return true;
    if (value === "false" || value === null) return false;
    return undefined;
  }

  // parseLiveBindPairs turns "a:x.y,b:z" into [{target:"a", key:"x.y"}, ...].
  // It splits each pair on its FIRST colon only, so a target that itself
  // contains a colon (for example "xlink:href") can never be named as one
  // target here — it splits into a shorter target ("xlink") and a key
  // that absorbs the rest ("href:..."). liveBindAttrTargetAllowed refuses
  // that shorter target on its own, so this is a parsing quirk, not a
  // gap in the allowlist; window.__gosx.navigation.debugParseLiveBindPairs
  // exposes this function directly so a test can pin the exact split.
  function parseLiveBindPairs(spec: any) {
    const pairs: any[] = [];
    for (const part of String(spec || "").split(",")) {
      const idx = part.indexOf(":");
      if (idx < 1) continue;
      const target = part.slice(0, idx).trim();
      const key = part.slice(idx + 1).trim();
      if (target && key) pairs.push({ target: target, key: key });
    }
    return pairs;
  }

  function applyLiveBindObject(root: any, payload: any) {
    for (const node of findLiveBindElements(root)) {
      if (node.hasAttribute(LIVE_BIND_ATTR)) {
        const next = liveBindTextValue(resolveLiveBindValue(payload, node.getAttribute(LIVE_BIND_ATTR)));
        if (next != null && String(node.textContent || "").trim() !== next) {
          node.textContent = next;
          flashLiveBindElement(node, node.getAttribute(LIVE_FLASH_CLASS_ATTR));
        }
      }
      for (const pair of parseLiveBindPairs(node.getAttribute(LIVE_BIND_ATTRIBUTE_ATTR))) {
        const raw = resolveLiveBindValue(payload, pair.key);
        if (liveBindTargetMapHas(LIVE_BIND_BOOLEAN_TARGETS, String(pair.target || "").toLowerCase())) {
          const active = liveBindBooleanValue(raw);
          if (active == null || !liveBindAttrTargetAllowed(node, pair.target, raw)) continue;
          if (active) {
            if (node.getAttribute(pair.target) !== "") node.setAttribute(pair.target, "");
          } else if (node.hasAttribute(pair.target)) {
            node.removeAttribute(pair.target);
          }
          continue;
        }
        const next = liveBindTextValue(raw);
        if (next == null || !liveBindAttrTargetAllowed(node, pair.target, next)) continue;
        if (node.getAttribute(pair.target) !== next) node.setAttribute(pair.target, next);
      }
      for (const pair of parseLiveBindPairs(node.getAttribute(LIVE_BIND_CLASS_ATTR))) {
        if (!isValidCountdownWarnClassToken(pair.target)) continue;
        const value = resolveLiveBindValue(payload, pair.key);
        if (typeof value === "boolean") setElementClassActive(node, pair.target, value);
      }
    }
  }

  // createLiveRegionRecord validates root's LIVE_SRC_ATTR and returns a
  // fresh per-region record, or null (logging one console warning) when
  // both LIVE_SRC_ATTR and event mode are absent, or LIVE_SRC_ATTR is
  // present but cross-origin or unparseable — the same "disabled, not an
  // error" handling setupPageRevalidation gives a bad
  // data-gosx-revalidate-interval. LIVE_SRC_ATTR is optional in event mode
  // (LIVE_MODE_ATTR === "event", gosx#217 extension): an event-mode-only
  // root applies a matching hub event's payload directly to its binds and
  // never fetches on its own, so it needs no src at all — src still stores
  // as "" on its record, since window.__gosx.live.refresh(element) (an
  // explicit, discrete, user-caused trigger, not a background poll) still
  // needs one to serve a manual refresh. LIVE_INTERVAL_ATTR is optional
  // (gosx#228): an invalid value, or one given on a root with no src at
  // all, disables only the periodic-poll trigger (warns, leaves
  // intervalMs null) rather than the whole region, so a malformed
  // -interval never silently breaks a working -signal, -on, or event-mode
  // trigger on the same root. LIVE_SIGNAL_ATTR/LIVE_ON_ATTR need no
  // validation of their own here, the same way RegionSignalAttr/
  // RegionEventsAttr need none in regions.ts — an absent or unmatched
  // signal name/event name simply never fires, same as a hub the page never
  // connects.
  function createLiveRegionRecord(root: any) {
    const rawSrc = root.getAttribute(LIVE_SRC_ATTR);
    const rawMode = root.getAttribute(LIVE_MODE_ATTR);
    const eventMode = rawMode === "event";
    if (rawMode && !eventMode) {
      console.warn(
        "[gosx] invalid " + LIVE_MODE_ATTR + " value " + JSON.stringify(String(rawMode))
        + "; only \"event\" is recognized, so this live region behaves as if " + LIVE_MODE_ATTR + " were absent",
      );
    }
    if (!rawSrc && !eventMode) {
      console.warn(
        "[gosx] a live region requires " + LIVE_SRC_ATTR + " on the same element; "
        + "this live region is disabled",
      );
      return null;
    }
    let src = "";
    if (rawSrc) {
      if (!isSameOriginNavigation(rawSrc, windowLocationHref())) {
        console.warn(
          "[gosx] " + LIVE_SRC_ATTR + " must be same-origin: " + JSON.stringify(String(rawSrc))
          + "; this live region is disabled",
        );
        return null;
      }
      const parsedSrc = navigationURLParts(rawSrc);
      src = parsedSrc ? parsedSrc.href : "";
      if (!src) return null;
    }
    const rawInterval = root.getAttribute(LIVE_INTERVAL_ATTR);
    let intervalMs: any = null;
    if (rawInterval) {
      if (!src) {
        console.warn(
          "[gosx] " + LIVE_INTERVAL_ATTR + " has no effect without " + LIVE_SRC_ATTR + " on the same element",
        );
      } else {
        intervalMs = parseRevalidateInterval(rawInterval);
        if (intervalMs == null) {
          console.warn(
            "[gosx] invalid " + LIVE_INTERVAL_ATTR + " value " + JSON.stringify(String(rawInterval))
            + "; periodic refresh is disabled for this live region",
          );
        } else if (intervalMs > REVALIDATE_INTERVAL_CLAMP_MS) {
          intervalMs = REVALIDATE_INTERVAL_CLAMP_MS;
        }
      }
    }
    const onEvents = splitLiveEvents(root.getAttribute(LIVE_ON_ATTR));
    if (eventMode && !onEvents.length) {
      console.warn(
        "[gosx] " + LIVE_MODE_ATTR + "=\"event\" has no effect without " + LIVE_ON_ATTR + " on the same element",
      );
    }
    return {
      root: root,
      src: src,
      eventMode: eventMode,
      hub: root.getAttribute(LIVE_HUB_ATTR) || "",
      intervalMs: intervalMs,
      signalName: root.getAttribute(LIVE_SIGNAL_ATTR) || "",
      onEvents: onEvents,
      etag: "",
      lastBody: null,
      inFlight: false,
      disposed: false,
      hiddenSince: null,
      timerHandle: null,
      unsubscribe: null,
      hubListener: null,
    };
  }

  // runLiveRegionFetch is the one fetch+apply path every trigger kind
  // shares — the live-region counterpart to regions.ts's fetchRegion. Its
  // only guard is record.inFlight ("no overlapping fetch", gosx#228): a
  // manual trigger (LIVE_SIGNAL_ATTR change, a matched LIVE_ON_ATTR
  // "gosx:hub:event", or the public refresh() API below) calls this
  // directly, deliberately bypassing the document-hidden /
  // navigation-in-flight / focused-or-pointed-at guards
  // runLiveRegionIntervalTick applies below — an explicit, discrete,
  // user-caused trigger is not a background poll, and must land the moment
  // it fires even while the tab is hidden or the region holds focus, the
  // same contract regions.ts documents for its own -signal/-on triggers
  // bypassing regionPollBlocked. record.disposed (set by
  // teardownLiveRegions, which always runs before a fresh setupLiveRegions
  // scan) stands in for revalidateGeneration's staleness check: a fetch
  // started before a soft navigation that resolves after it discards its
  // response instead of writing it into a record no longer on
  // liveRegionRecords.
  async function runLiveRegionFetch(record: any) {
    // record.src === "" is an event-mode-only record (no LIVE_SRC_ATTR at
    // all, see createLiveRegionRecord's own doc comment): there is
    // nothing to fetch, so every trigger that would otherwise call this
    // — the interval, a signal, a non-event-mode gosx:hub:event, and the
    // public window.__gosx.live.refresh(element) API — is a silent no-op
    // instead of a network error.
    if (record.disposed || record.inFlight || record.src === "") return;
    record.inFlight = true;
    try {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (record.etag) headers["If-None-Match"] = record.etag;
      let response: any;
      try {
        response = await gosxRuntimeRequest(record.src, { headers: headers, cache: "no-store" });
      } catch (_error) {
        return; // Fetch errors skip silently; the next tick tries again.
      }
      if (record.disposed) return;
      if (response && response.status === 304) return;
      if (!response || !response.ok) return;
      let body: any;
      try {
        body = await response.text();
      } catch (_error) {
        return;
      }
      if (record.disposed) return;
      const nextEtag = response.headers && typeof response.headers.get === "function"
        ? (response.headers.get("ETag") || "")
        : "";
      if (nextEtag) record.etag = nextEtag;
      if (body === record.lastBody) return;
      record.lastBody = body;
      try {
        applyLiveBindPayload(record.root, body);
      } catch (error) {
        reportNavigationFailure("live region apply", error, { source: record.src });
      }
    } finally {
      record.inFlight = false;
    }
  }

  // runLiveRegionIntervalTick is the interval trigger's own wrapper around
  // runLiveRegionFetch — the live-region counterpart to regions.ts's
  // pollRegionTick/regionPollBlocked split. This is the ONLY path that
  // applies the "never disturb a background tab or an interaction in
  // progress" guard (documentIsHidden / navigationOrFormSubmissionInFlight
  // / liveRegionInteractionActive): it is what the periodic setInterval
  // below calls, what setupLiveRegions' own immediate first tick calls, and
  // what the visibility-recovery catch-up calls — every one of them an
  // unattended, repeatable background trigger, never a discrete user
  // action. A LIVE_SIGNAL_ATTR change or a matched LIVE_ON_ATTR event calls
  // runLiveRegionFetch directly instead, skipping this guard entirely (see
  // that function's own doc comment for why).
  function runLiveRegionIntervalTick(record: any) {
    if (
      documentIsHidden()
      || navigationOrFormSubmissionInFlight()
      || liveRegionInteractionActive(record.root)
    ) {
      return;
    }
    return runLiveRegionFetch(record);
  }

  function teardownLiveRegions() {
    for (const record of liveRegionRecords) {
      record.disposed = true;
      if (record.timerHandle != null) clearInterval(record.timerHandle);
      if (typeof record.unsubscribe === "function") record.unsubscribe();
      if (record.hubListener) document.removeEventListener("gosx:hub:event", record.hubListener as EventListener);
    }
    liveRegionRecords = [];
  }

  // setupLiveRegions scans for every live-region root (LIVE_SRC_ATTR,
  // LIVE_INTERVAL_ATTR, LIVE_SIGNAL_ATTR, or LIVE_ON_ATTR) on page boot and
  // after every soft navigation (see finalizeNavigation and the
  // initial-document replay below) — the same rescan lifecycle
  // setupPageRevalidation follows for the page-wide poll, generalized to
  // many roots. Wiring the LIVE_SIGNAL_ATTR subscription and the
  // LIVE_ON_ATTR "gosx:hub:event" listener here, exactly mirrors
  // regions.ts's own bindRegion (gosx#228): same
  // window.__gosx_subscribe_shared_signal call shape, same event-name
  // match against event.detail.event. The immediate first tick, and the
  // periodic setInterval, are both skipped when intervalMs is null — a
  // region with only a signal or hub-event trigger fetches on that trigger
  // alone and never polls, the same way a data-gosx-region with -signal or
  // -on but no -interval never polls in regions.ts.
  function setupLiveRegions() {
    teardownLiveRegions();
    const roots = findLiveRegionRoots();
    if (roots.length === 0) return;
    ensureLivePointerListeners();
    const records: any[] = [];
    for (const root of roots) {
      const record: any = createLiveRegionRecord(root);
      if (!record) continue;
      records.push(record);
      // A src-less record (event mode with no LIVE_SRC_ATTR,
      // createLiveRegionRecord's own doc comment) has nothing a signal
      // trigger could usefully fetch — runLiveRegionFetch would already
      // no-op for it, but skipping the subscription itself avoids
      // registering a listener that can only ever fire and do nothing.
      if (record.src && record.signalName && typeof window.__gosx_subscribe_shared_signal === "function") {
        record.unsubscribe = window.__gosx_subscribe_shared_signal(
          record.signalName,
          function() { runLiveRegionFetch(record); },
          { immediate: false },
        );
      }
      if (record.onEvents.length) {
        // A matched event either fetches (the ordinary, non-event-mode
        // path this record always used before gosx#217) or, in event
        // mode, applies the event's own object payload to this root's
        // binds directly with no fetch at all — see LIVE_MODE_ATTR's own
        // doc comment for why data-gosx-live-src is optional there. Event
        // NAMES share one page-global namespace across every connected
        // hub (fetch mode's own behavior, unchanged); record.hub (see
        // LIVE_HUB_ATTR's own doc comment) is event mode's opt-in fix for
        // a page running more than one hub — checked only in event mode,
        // since fetch mode has no payload identity to check at all. A
        // non-object payload (missing, a primitive, or an array) is
        // silently ignored, the same "malformed input, next trigger tries
        // again" contract applyLiveBindPayload's own JSON.parse failure
        // follows for the ordinary fetch path.
        record.hubListener = function(event: any) {
          const detail = event && event.detail;
          const eventName = detail && detail.event;
          if (!eventName || record.onEvents.indexOf(eventName) < 0) return;
          if (!record.eventMode) { runLiveRegionFetch(record); return; }
          if (record.hub && detail.hubName !== record.hub) return;
          const data = detail.data;
          if (!data || typeof data !== "object" || Array.isArray(data)) return;
          try { applyLiveBindObject(record.root, data); } catch (error) { reportNavigationFailure("live region apply", error, { source: eventName }); }
        };
        document.addEventListener("gosx:hub:event", record.hubListener);
      }
      if (record.intervalMs != null) {
        runLiveRegionIntervalTick(record);
        record.timerHandle = setInterval(function() {
          runLiveRegionIntervalTick(record);
        }, record.intervalMs);
      }
    }
    liveRegionRecords = records;
  }

  // liveRegionRefresh is the public manual-refresh entry point (gosx#228),
  // mirroring regions.ts's own exported refresh(element) — see
  // window.__gosx.live below. It looks up an already-scanned record rather
  // than lazily binding one (unlike regions.ts's refresh, which can bind
  // on demand): every live region root is already discovered by
  // setupLiveRegions' own rescan lifecycle, the same one every other
  // declarative feature in this file follows, so there is no "not yet
  // scanned" case to cover here. Calling it on an element that carries no
  // live-region attribute at all, or before the runtime has scanned the
  // page, resolves false rather than throwing.
  function liveRegionRefresh(element: any) {
    const record = liveRegionRecords.find(function(candidate: any) { return candidate.root === element; });
    if (!record) return Promise.resolve(false);
    return runLiveRegionFetch(record).then(function() { return true; });
  }

  // onLiveRegionsVisibilityChange runs a catch-up tick, per record, the
  // moment the document becomes visible again if at least one full
  // interval elapsed while it was hidden — the same reasoning
  // onRevalidateVisibilityChange documents above, generalized to many
  // independently-timed records instead of one shared interval. A record
  // with no interval (a signal- or hub-event-only live region, gosx#228)
  // has no polling cadence to catch up on, so it is skipped here entirely
  // — its manual triggers keep working while hidden regardless, through
  // runLiveRegionFetch directly (see that function's own doc comment).
  function onLiveRegionsVisibilityChange() {
    const hidden = documentIsHidden();
    for (const record of liveRegionRecords) {
      if (record.intervalMs == null) continue;
      if (hidden) {
        if (record.hiddenSince == null) record.hiddenSince = Date.now();
        continue;
      }
      const hiddenSince = record.hiddenSince;
      record.hiddenSince = null;
      if (hiddenSince == null) continue;
      if (Date.now() - hiddenSince >= record.intervalMs) {
        runLiveRegionIntervalTick(record);
      }
    }
  }

  document.addEventListener("visibilitychange", onLiveRegionsVisibilityChange);

  const liveAPI = {
    refresh: liveRegionRefresh,
  };
  gosxHost.live = liveAPI;
  window.__gosx.live = Object.assign(window.__gosx.live || {}, liveAPI);

  initializeNavigation();
})();
