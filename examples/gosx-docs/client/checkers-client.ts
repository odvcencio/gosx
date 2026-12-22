interface Point { x: number; y: number; z: number }
interface LastMove { forRevision: number; from: number; to: number; kind: string; player: number; path: Point[] }
interface InstancedMesh { id: string; transformStride?: number; transforms: number[] }
interface SceneCommand { kind: number; objectId?: string; data?: { instancedMeshes?: InstancedMesh[] } }
interface MatchState {
  revision: number;
  matchRevision: number;
  sceneCommands?: SceneCommand[];
  lastMove?: LastMove;
  board: number[];
  legal?: number[];
  legalHops?: number[];
  selected: number;
  active: number;
  turn: number;
  finished?: boolean;
  thinking?: boolean;
  canUndo?: boolean;
  message: string;
  personality: string;
  difficulty: string;
  policyLabel?: string;
  policyFallback?: boolean;
  searchDepth?: number;
  searchNodes?: number;
  searchMS?: number;
  searchCacheHits?: number;
}
interface MoverTarget { commandIndex: number; meshIndex: number; instanceBase: number }
// Mounts carry their own command counter when WeakMap is missing.
type SceneMount = Element & { __checkersCommandRevision?: number };
interface SceneInput { kind?: string; input?: { type?: string; targetInstanceIndex?: number; targetID?: string } }
interface ActiveAnimation { raf: number; mount: SceneMount; finalCommands: SceneCommand[] }

(function () {
  "use strict";

  var HUB_NAME = "checkers";
  var STATE_EVENT = "checkers:state";
  var SET_INSTANCED_MESHES_KIND = 8;
  var root: HTMLElement, board: HTMLElement;
  var statusEl: HTMLElement | null, turnEl: HTMLElement | null, policyEl: HTMLElement | null;
  var undoButton: HTMLButtonElement | null, restartButton: HTMLButtonElement | null;
  var materialSelect: HTMLSelectElement | null, personalitySelect: HTMLSelectElement | null, difficultySelect: HTMLSelectElement | null;
  var depthEl: HTMLElement | null, nodesEl: HTMLElement | null, timeEl: HTMLElement | null, cacheEl: HTMLElement | null;
  var state: MatchState | null = null;
  var revision = -1;
  var visualMatchRevision = -1;
  var lastSceneMount: SceneMount | null = null;
  var sceneMountObserver: MutationObserver | null = null;
  var commandRevisions = typeof WeakMap === "function" ? new WeakMap<SceneMount, number>() : null;
  var activeAnim: ActiveAnimation | null = null;
  var reduceMotionQuery = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;

  function mount() {
    root = document.querySelector<HTMLElement>("[data-checkers-root]")!;
    board = document.getElementById("checkers-board")!;
    statusEl = document.getElementById("checkers-status");
    turnEl = document.getElementById("checkers-turn");
    undoButton = document.getElementById("checkers-undo") as HTMLButtonElement | null;
    restartButton = document.getElementById("checkers-restart") as HTMLButtonElement | null;
    materialSelect = document.getElementById("checkers-material") as HTMLSelectElement | null;
    personalitySelect = document.getElementById("checkers-personality") as HTMLSelectElement | null;
    difficultySelect = document.getElementById("checkers-difficulty") as HTMLSelectElement | null;
    policyEl = document.getElementById("checkers-policy");
    depthEl = document.getElementById("checkers-search-depth");
    nodesEl = document.getElementById("checkers-search-nodes");
    timeEl = document.getElementById("checkers-search-time");
    cacheEl = document.getElementById("checkers-search-cache");
    if (!root || !board) return;
	 syncMaterialFromURL();
    board.addEventListener("click", onBoardClick);
    board.addEventListener("keydown", onBoardKeydown);
    if (undoButton) undoButton.addEventListener("click", function () { send("checkers:undo", {}); });
    if (restartButton) restartButton.addEventListener("click", function () { send("checkers:restart", {}); });
    if (materialSelect) materialSelect.addEventListener("change", onMaterialChange);
    if (personalitySelect) personalitySelect.addEventListener("change", onSettingsChange);
    if (difficultySelect) difficultySelect.addEventListener("change", onSettingsChange);
    document.addEventListener("gosx:hub:event", onHubEvent);
    document.addEventListener("gosx:scene3d:input", onSceneInput);
    document.addEventListener("gosx:navigate", teardown, { once: true });
    // A snapshot can arrive before the Scene3D mount exists; watch for the
    // mount to appear so the latest board is applied without waiting for
    // the next hub update.
    if (typeof MutationObserver === "function") {
      sceneMountObserver = new MutationObserver(function () { syncScene(); });
      sceneMountObserver.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-gosx-scene3d-mounted"] });
    }
  }

  function syncMaterialFromURL() {
	var requested = new URL(window.location.href).searchParams.get("material") || "carved-wood";
	var valid: Record<string, boolean | undefined> = { "imperial-jade": true, "carved-wood": true, "brushed-steel": true, "midnight-lacquer": true, "moon-porcelain": true };
	var active = valid[requested] ? requested : "carved-wood";
	if (materialSelect) materialSelect.value = active;
	root.setAttribute("data-checkers-material", active);
	root.setAttribute("data-checkers-material-source", valid[requested] ? "url" : "fallback");
  }

  function onMaterialChange() {
    var url = new URL(window.location.href);
    url.searchParams.set("material", materialSelect!.value);
    window.location.assign(url.toString());
  }

  function onSettingsChange() { send("checkers:settings", { personality: personalitySelect!.value, difficulty: difficultySelect!.value }); }

  function onBoardKeydown(event: KeyboardEvent) {
    var current = (event.target as Element).closest<HTMLElement>("[data-checkers-hole]");
    if (!current) return;
    var deltas: Record<string, number[] | undefined> = {
      ArrowRight: [1, -1, 0],
      ArrowLeft: [-1, 1, 0],
      ArrowUp: [0, -1, 1],
      ArrowDown: [0, 1, -1]
    };
    if (event.key === "Home" || event.key === "End") {
      var buttons = board.querySelectorAll<HTMLElement>("[data-checkers-hole]");
      moveBoardFocus(current, buttons[event.key === "Home" ? 0 : buttons.length - 1]);
      event.preventDefault();
      return;
    }
    var delta = deltas[event.key];
    if (!delta) return;
    var x = Number(current.dataset.x) + delta[0];
    var y = Number(current.dataset.y) + delta[1];
    var z = Number(current.dataset.z) + delta[2];
    var next = board.querySelector<HTMLElement>('[data-x="' + x + '"][data-y="' + y + '"][data-z="' + z + '"]');
    if (next) moveBoardFocus(current, next);
    event.preventDefault();
  }

  function moveBoardFocus(current: HTMLElement, next: HTMLElement | undefined) {
    if (!next) return;
    current.tabIndex = -1;
    next.tabIndex = 0;
    next.focus();
  }

  function onHubEvent(event: Event) {
    var detail = (event as CustomEvent<GosxHubEventDetail<MatchState & { state?: string }> | null>).detail;
    if (!detail || detail.hubName !== HUB_NAME) return;
    if (detail.event === "__connection") {
      // A (re)connected hub may be a restarted server whose revision
      // sequence starts over; reset the baselines so its join snapshot is
      // not filtered out as stale.
      if (detail.data && detail.data.state === "open") {
        revision = -1;
        visualMatchRevision = -1;
        lastSceneMount = null;
        stopMoveAnimation(false);
      }
      return;
    }
    if (detail.event !== STATE_EVENT) return;
    if (!detail.data || Number(detail.data.revision) <= revision) return;
    revision = Number(detail.data.revision);
    state = detail.data;
    render();
  }

  function onBoardClick(event: MouseEvent) {
    var button = (event.target as Element).closest("[data-checkers-hole]");
    if (!button) return;
    handleHole(Number(button.getAttribute("data-checkers-hole")));
  }

  function onSceneInput(event: Event) {
    var detail = (event as CustomEvent<SceneInput | null>).detail;
    var input = detail && detail.kind === "pick" ? detail.input : null;
    if (!input || input.type !== "select") return;
    var instance = Number(input.targetInstanceIndex);
    if (!Number.isInteger(instance) || instance < 0) return;
    if (input.targetID === "checkers-sockets") {
      handleHole(instance);
      return;
    }
    var match = /^checkers-player-([1-6])$/.exec(input.targetID || "");
    if (!match || !state || !Array.isArray(state.board)) return;
    var owner = Number(match[1]);
    var occupied: number[] = [];
    state.board.forEach(function (value, hole) {
      if (Number(value) === owner) occupied.push(hole);
    });
    if (instance < occupied.length) handleHole(occupied[instance]);
  }

  function handleHole(hole: number) {
    if (!state || state.finished || state.thinking || !Number.isInteger(hole) || hole < 0 || hole >= state.board.length) return;
    var owner = Number(state.board[hole] || 0);
    if (state.selected < 0 || owner === state.active + 1) {
      send("checkers:source", { hole: hole });
      return;
    }
    send("checkers:destination", { hole: hole });
  }

  function dispatchScene(sceneMount: SceneMount, commands: SceneCommand[]) {
    // Scene3D accepts only strictly increasing command revisions per mount,
    // so animation frames for one snapshot need their own counter instead
    // of reusing the hub snapshot revision.
    var next = 1;
    if (commandRevisions) {
      next = (commandRevisions.get(sceneMount) || 0) + 1;
      commandRevisions.set(sceneMount, next);
    } else {
      next = (sceneMount.__checkersCommandRevision || 0) + 1;
      sceneMount.__checkersCommandRevision = next;
    }
    sceneMount.dispatchEvent(new CustomEvent("gosx:scene3d:commands", { detail: { revision: next, commands: commands } }));
  }

  function stopMoveAnimation(applyFinal: boolean) {
    if (!activeAnim) return;
    if (activeAnim.raf) cancelAnimationFrame(activeAnim.raf);
    var anim = activeAnim;
    activeAnim = null;
    if (applyFinal) dispatchScene(anim.mount, anim.finalCommands);
  }

  function syncScene() {
    var sceneMount: SceneMount | null = document.querySelector(".checkers-showcase__scene [data-gosx-scene3d-mounted]");
    if (!state || !sceneMount || !Array.isArray(state.sceneCommands)) return;
    if (sceneMount !== lastSceneMount) {
      // A fresh mount starts from the server-rendered opening arrangement;
      // reapply the current board even if its revision was already shown
      // on a previous mount element.
      lastSceneMount = sceneMount;
      visualMatchRevision = -1;
    }
    var rev = Number(state.matchRevision);
    if (rev === visualMatchRevision) return;
    var previous = visualMatchRevision;
    visualMatchRevision = rev;
    stopMoveAnimation(true);
    var move = state.lastMove;
    var animatable = move && Number(move.forRevision) === rev && previous >= 0 && rev === previous + 1 &&
      Array.isArray(move.path) && move.path.length >= 2 &&
      !(reduceMotionQuery && reduceMotionQuery.matches) && document.visibilityState !== "hidden";
    if (animatable && animateMove(sceneMount, move!, state.sceneCommands)) return;
    dispatchScene(sceneMount, state.sceneCommands);
  }

  // The committed snapshot is authoritative; the tween only displaces the one
  // moved instance along the server-provided waypoint path, then lands on the
  // exact final command payload.
  function animateMove(sceneMount: SceneMount, move: LastMove, finalCommands: SceneCommand[]) {
    var target = findMoverInstance(finalCommands, move);
    if (!target) return false;
    var segments = move.path.length - 1;
    var perSegment = move.kind === "hop" ? 260 : 210;
    var total = Math.min(160 + perSegment * segments, 1300);
    var lift = move.kind === "hop" ? 0.42 : 0.15;
    var startTime: number | null = null;
    activeAnim = { raf: 0, mount: sceneMount, finalCommands: finalCommands };
    function frame(now: number) {
      if (!activeAnim) return;
      if (startTime === null) startTime = now;
      var t = Math.min((now - startTime) / total, 1);
      if (t >= 1) {
        stopMoveAnimation(true);
        return;
      }
      dispatchScene(sceneMount, patchedCommands(finalCommands, target!, pathPosition(move.path, t, lift)));
      activeAnim.raf = requestAnimationFrame(frame);
    }
    activeAnim.raf = requestAnimationFrame(frame);
    return true;
  }

  function findMoverInstance(commands: SceneCommand[], move: LastMove): MoverTarget | null {
    var end = move.path[move.path.length - 1];
    for (var c = 0; c < commands.length; c++) {
      var command = commands[c];
      if (!command || command.kind !== SET_INSTANCED_MESHES_KIND || !command.data || !Array.isArray(command.data.instancedMeshes)) continue;
      var meshes = command.data.instancedMeshes;
      for (var m = 0; m < meshes.length; m++) {
        var mesh = meshes[m];
        if (!mesh || mesh.id !== "checkers-player-" + move.player) continue;
        var stride = mesh.transformStride || 16;
        if (stride < 15 || !Array.isArray(mesh.transforms)) return null;
        var count = Math.floor(mesh.transforms.length / stride);
        for (var i = 0; i < count; i++) {
          var base = i * stride;
          if (Math.abs(mesh.transforms[base + 12] - end.x) < 1e-4 && Math.abs(mesh.transforms[base + 14] - end.z) < 1e-4) {
            return { commandIndex: c, meshIndex: m, instanceBase: base };
          }
        }
      }
    }
    return null;
  }

  function pathPosition(path: Point[], t: number, lift: number): Point {
    var segments = path.length - 1;
    var scaled = t * segments;
    var index = Math.min(Math.floor(scaled), segments - 1);
    var local = scaled - index;
    var eased = local < 0.5 ? 2 * local * local : 1 - Math.pow(-2 * local + 2, 2) / 2;
    var a = path[index];
    var b = path[index + 1];
    return {
      x: a.x + (b.x - a.x) * eased,
      y: a.y + (b.y - a.y) * eased + Math.sin(Math.PI * eased) * lift,
      z: a.z + (b.z - a.z) * eased
    };
  }

  function patchedCommands(commands: SceneCommand[], target: MoverTarget, pos: Point): SceneCommand[] {
    return commands.map(function (command, c) {
      if (c !== target.commandIndex) return command;
      var data = Object.assign({}, command.data);
      data.instancedMeshes = command.data!.instancedMeshes!.map(function (mesh, m) {
        if (m !== target.meshIndex) return mesh;
        var patched = Object.assign({}, mesh);
        patched.transforms = mesh.transforms.slice();
        patched.transforms[target.instanceBase + 12] = pos.x;
        patched.transforms[target.instanceBase + 13] = pos.y;
        patched.transforms[target.instanceBase + 14] = pos.z;
        return patched;
      });
      return { kind: command.kind, objectId: command.objectId, data: data };
    });
  }

  function formatCount(value: number) {
    var n = Number(value) || 0;
    if (n >= 1000000) return (n / 1000000).toFixed(1) + "M";
    if (n >= 1000) return (n / 1000).toFixed(1) + "k";
    return String(n);
  }

  function render() {
    var current = state!;
    syncScene();
    var lastFrom = -1;
    var lastTo = -1;
    if (current.lastMove && Number(current.lastMove.forRevision) === Number(current.matchRevision)) {
      lastFrom = Number(current.lastMove.from);
      lastTo = Number(current.lastMove.to);
    }
    var legal: Record<number, boolean | undefined> = Object.create(null);
    var hops: Record<number, boolean | undefined> = Object.create(null);
    (current.legal || []).forEach(function (hole) { legal[hole] = true; });
    (current.legalHops || []).forEach(function (hole) { hops[hole] = true; });
    board.querySelectorAll<HTMLElement>("[data-checkers-hole]").forEach(function (button) {
      var hole = Number(button.getAttribute("data-checkers-hole"));
      var owner = Number(current.board[hole] || 0);
      var selected = hole === current.selected;
      button.setAttribute("data-owner", String(owner));
      button.toggleAttribute("data-legal", !!legal[hole]);
      button.toggleAttribute("data-hop", !!hops[hole]);
      button.toggleAttribute("data-last-from", hole === lastFrom);
      button.toggleAttribute("data-last-to", hole === lastTo);
      button.setAttribute("aria-pressed", selected ? "true" : "false");
      button.setAttribute("aria-label", "Hole " + hole + (owner ? ", player " + owner + " piece" : ", empty") + (legal[hole] ? ", legal destination" : ""));
    });
    root.setAttribute("data-checkers-revision", String(current.revision));
    root.setAttribute("data-checkers-match-revision", String(current.matchRevision));
    root.toggleAttribute("data-checkers-thinking", !!current.thinking);
    if (statusEl) statusEl.textContent = current.message;
    if (turnEl) turnEl.textContent = current.finished ? "Finished" : "Player " + (current.active + 1) + " · turn " + current.turn;
    if (undoButton) undoButton.disabled = !current.canUndo;
    if (personalitySelect) personalitySelect.value = current.personality;
    if (difficultySelect) difficultySelect.value = current.difficulty;
    if (policyEl) policyEl.textContent = "CPU policy: " + (current.policyLabel || "safe fallback") + (current.policyFallback ? " · compiled fallback" : " · Arbiter");
    if (depthEl) depthEl.textContent = current.searchDepth ? String(current.searchDepth) : "—";
    if (nodesEl) nodesEl.textContent = current.searchNodes ? formatCount(current.searchNodes) : "—";
    if (timeEl) timeEl.textContent = current.searchMS ? current.searchMS + " ms" : "—";
    if (cacheEl) cacheEl.textContent = current.searchCacheHits ? formatCount(current.searchCacheHits) : "—";
    board.toggleAttribute("aria-busy", !!current.thinking);
  }

  function send(event: string, data: object) {
    var sent = false;
    var hubs = window.__gosx && window.__gosx.hubs;
    if (hubs) hubs.forEach(function (record) {
      if (record && record.entry && record.entry.name === HUB_NAME && record.socket && record.socket.readyState === 1) {
        record.socket.send(JSON.stringify({ event: event, data: data }));
        sent = true;
      }
    });
    if (!sent && statusEl) statusEl.textContent = "Hub reconnecting — no action was sent.";
    return sent;
  }

  function teardown() {
    stopMoveAnimation(false);
    if (sceneMountObserver) { sceneMountObserver.disconnect(); sceneMountObserver = null; }
    document.removeEventListener("gosx:hub:event", onHubEvent);
    document.removeEventListener("gosx:scene3d:input", onSceneInput);
    if (board) board.removeEventListener("click", onBoardClick);
    if (board) board.removeEventListener("keydown", onBoardKeydown);
    if (materialSelect) materialSelect.removeEventListener("change", onMaterialChange);
    if (personalitySelect) personalitySelect.removeEventListener("change", onSettingsChange);
    if (difficultySelect) difficultySelect.removeEventListener("change", onSettingsChange);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();
})();
