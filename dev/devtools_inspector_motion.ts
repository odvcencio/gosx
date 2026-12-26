interface MotionRay { origin: number[]; dir: number[]; }
interface MotionSpace { pivot: number[]; project(v: number[]): number[]; ray(x: number,y: number): MotionRay; }
interface MotionTarget {
  el?: HTMLElement; mount?: InspectorMount; handle?: InspectorHandle; obj?: InspectorNodeData;
  id?: string; mountId?: string; file?: string; bindings: MotionBinding[];
  literal?: { value?: MotionFields; revision?: string; file?: string; field?: string; expected?: unknown; baseSha256?: string };
}
interface MotionSceneTarget extends MotionTarget { mount: InspectorMount; id: string; }
interface MotionPoseTarget { mount: InspectorMount; mountId: string; handle: InspectorHandle; id: string; field: string; original: number[]; }
// Studio's source protocol is intentionally separate from the renderer's live
// records. Extension data uses unknown so the strict ratchet exposes missing
// narrowing rather than hiding it behind an untyped record.
type MotionValue = number | number[];
type MotionFields = Record<string, unknown>;
type MotionPoint = number[] | { x: number; y: number; z: number };
interface MotionPick { requestId: string; ray?: { origin: MotionPoint; direction: MotionPoint }; hit?: { id: string } | null; }
interface MotionStagger { from?: number; fromIdx?: number; delay?: number; grid?: number[]; }
interface MotionEase { kind?: number; args?: number[]; }
interface MotionSignal {
  id: string; kind: string; input?: string; a?: string; b?: string; weight?: string;
  from?: MotionValue; to?: MotionValue; delay?: number; duration?: number;
  mass?: number; damping?: number; stiffness?: number; velocity?: number;
  min?: number; max?: number; arity?: number; reducedMotion?: string;
  ease?: unknown; frames?: MotionFrame[]; source?: { axis?: string; selector?: string; kind?: string };
}
interface MotionFrame { at: number; value: MotionValue; ease?: unknown; }
interface MotionBinding { signal: string; target: string; unit?: string; selector: string; property: string; node?: string; }
interface MotionProgram {
  version: number; id: string; signals: MotionSignal[]; bindings?: MotionBinding[];
  cssCompiled?: number[]; transport?: { durationMs?: number; scenes?: string[] };
}
interface MotionOrigin {
  file: string; line: number; column: number; sha256?: string; editable?: boolean;
  signalId?: string; recipe?: boolean; program?: boolean; owner?: number; fields?: Record<string, unknown>;
  frames?: MotionOrigin | MotionFrame[]; expected?: MotionFrame[]; trackIds?: number[];
}
interface MotionOrigins {
  schema?: number; programId?: string; program?: MotionOrigin;
  signals?: Record<string, MotionOrigin>; stagger?: MotionOrigin[];
}
interface MotionEdit {
  file: string; line?: number; column?: number; baseSha256?: string; field: string; op?: string;
  value: unknown; expected: unknown; index?: number; deleteCount?: number; nodeId?: string; mountId?: string;
  kind?: string; nodeType?: string;
  /** For a changed list of keys: the old number of each key in the new list. See newKey() for new keys. */
  keys?: number[];
  /** The number of the signal's declaration if there are more than one, see siteNumber(). */
  place?: number;
  motion?: { programId: string; signalId: string };
}
interface MotionDraft {
  schema: number; programId: string; identity: string | null; base: Record<string, string>;
  active: string; compare: string | null; playheadMs: number;
  slots: Record<string, { edits: MotionEdit[]; attempt?: { key: string; edits: MotionEdit[] } }>;
  /** How many new keys all slots have added so far. */
  newKeys?: number;
  /** [i, n]: the program is number i of the n programs with its id in the file. */
  place?: [number, number];
  /** The page on which the program was opened last. */
  page?: string;
}
interface MotionCell {
  get(): MotionValue; set(value: MotionValue): unknown;
  target?(): MotionValue; setTarget?(value: MotionValue): void;
}
interface MotionRecord { root: HTMLElement; program: MotionProgram; signals: Map<string, MotionCell>; stops: (() => void)[]; disposed?: boolean; }
interface MotionEntry {
  record: MotionRecord; program: MotionProgram; origins: MotionOrigins;
  metadata: Map<string, { fields: Record<string, unknown>; inline?: string[]; trackIndex?: number }>;
  locations: Map<string, MotionOrigin[]>; base: Record<string, string>; identity: string | null;
  /** The revisions after saves of other programs, which this page knows only after a reload. */
  next?: Record<string, string>;
  draft?: MotionDraft; read?: Promise<void> | null;
  /** The place of the program, as in its draft. Its line on the page tells it only before the first save. */
  place?: [number, number]; settled?: boolean; saved?: boolean;
  /** The signals that got a save which was made for other keys than the ones that this page runs. */
  moved?: Set<string>;
}
interface MotionTransportHandle {
  state(): { paused: boolean; time: number; duration: number }; restore(saved: unknown): void; pause(): void; seek(ms: number): void;
  settled(): Promise<void>; refresh(): void; dispose(): void; play(): void; duration(): number;
  attach(callbacks: { sample(ms: number): void; settled(): Promise<void> }): () => void;
  [feature: string]: unknown;
}
interface MotionRuntime {
  registerProgramFeature?(register: (record: MotionRecord, program: MotionProgram) => void, scan: (root: HTMLElement) => void): void;
  disposePrograms(root: HTMLElement): void; mountPrograms(root: HTMLElement): void;
  createTransport(options: { durationMs(): number }): MotionTransportHandle;
  transport(root: HTMLElement): MotionTransportHandle | null;
  createTrackSampler?: unknown;
  reducedMotion(): boolean; ease(t: number, ease: unknown): number;
  bindTransportScene(transport: MotionTransportHandle, mount: HTMLElement): () => void;
  scheduler: { on(phase: string, callback: () => void): () => void; request(callback: () => void): unknown; cancel(request: unknown): void };
}
interface MotionPreview {
  key: string | null; d: MotionDraft; stale: boolean; unfit?: boolean; entry: MotionEntry;
  stops: (() => void)[]; initial: Map<string, MotionValue>; inputs: Map<string, { time: number; value: MotionValue }[]>;
  scenes: Map<InspectorMount, { handle: InspectorHandle; clock: unknown; stop(): void }>; styles: Map<HTMLElement, Map<string, [string, string]>>; poses: Map<InspectorHandle, Map<string, MotionPoseTarget>>;
  local: Record<string, MotionEdit[]>; commands: Promise<void>; ready: Promise<void>;
  transport: MotionTransportHandle; saved?: unknown; sourceError?: string | null;
  spec: MotionProgram; graph?: HTMLElement; drivers: MotionSignal[]; values: Map<string, MotionCell>;
  physics?: { step: number; states: Map<string, { x: number; v: number }>; previous: Map<string, MotionValue>; reduced: boolean } | null;
  hasPhysics: boolean; springTargets: Map<string, unknown>; durationMs?: number; initialMs: number;
  observer?: MutationObserver; next: number; request?: unknown; flushed?: Promise<void>; finish?: () => void;
  literalStyles?: Map<HTMLElement, [string, string]>; frameIndex?: number;
}
interface MotionGizmo {
  overlay: HTMLElement; target: MotionTarget; space(): MotionSpace;
  redraw(): void; cancel?: (() => Promise<unknown> | void) | null;
}
interface InspectorNodeData { parentMatrix?: ArrayLike<number> | null; }
interface Window {
  __gosx_scene3d_api?: {
    scenePBRViewMatrix(camera: object): ArrayLike<number>;
    scenePBRProjectionMatrixForCamera(camera: object, aspect: number): ArrayLike<number>;
  };
}

// Development proxy extension. All motion values and writes use the page's scheduler.
(() => {
  "use strict";
  const slots = ["v1", "v2", "v3"];
  const unfit = "An edit in this slot does not fit the program, so the preview leaves out the edits of the slot. ";
  // A reload can be enough when the page is older than its source.
  const unfitNote = (p: MotionPreview) => unfit+(p.sourceError || "Discard the slot to go on.");
  const reloadNote = "Source revision changed. Reload before saving.";
  const project = (document.currentScript as HTMLScriptElement | null)?.dataset.gosxMotionProject || location.origin;
  const programs = new Map<HTMLElement, MotionEntry>(), previewRoots = new WeakMap<HTMLElement, MotionRecord | null>(), assets = new Map<string, Promise<void>>();
  const drafts = new Map<string, MotionDraft>(), pendingSaves = new WeakMap<MotionDraft, Promise<unknown>>();
  const unstored = new WeakSet<MotionDraft>();
  // The storage has these drafts under the line where their program was before.
  const oldNames = new Map<MotionDraft, string>();
  let strays: HTMLElement[] = [];
  const mountIds = new WeakMap<HTMLElement, string>();
  const missing: { missing?: boolean } = {missing: true};
  const copy = <T>(value: T): T => value === undefined ? undefined as T : JSON.parse(JSON.stringify(value));
  function same(a: unknown,b: unknown): boolean {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b,k) && same((a as Record<string, unknown>)[k],(b as Record<string, unknown>)[k]));
  }
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  const motion = () => window.__gosx?.motion as MotionRuntime;
  const programAttr = "data-gosx-motion-program", scopeAttr = "data-gosx-motion-scope";
  let inspector: InspectorPublic | undefined, runtime: MotionRuntime | undefined;
  let panel: HTMLElement | null, controls: HTMLElement, sceneTab: HTMLButtonElement, motionTab: HTMLButtonElement, status: HTMLElement;
  let preview: MotionPreview | null, selection = 0;
  let releasing = Promise.resolve();
  let active = false, panelObserver: MutationObserver, timer: number, serial = 0, boundSignal: string;
  let gizmo: MotionGizmo | null, pickMode = false;
  let tool = "Position", destination = "Node", sceneFile = "";
  const note = (message: string) => { if (status) status.textContent = message; };
  const guarded = <A extends unknown[]>(fn: (...args: A) => unknown) => (...args: A) => Promise.resolve().then(() => fn(...args)).catch(e => note((e as Error).message));

  function elements(root: HTMLElement, selector: string) {
    if (!selector) return [];
    try { return [...(root.matches(selector) ? [root] : []), ...root.querySelectorAll(selector)] as HTMLElement[]; }
    catch { return []; }
  }
  async function loadAsset(key: string, name: string, ready: () => unknown) {
    if (ready()) return;
    if (!assets.has(key)) {
      const path = window.__gosx!.document?.get?.()?.assets?.runtime?.[key] || "/gosx/assets/runtime/" + name + ".js";
      assets.set(key, new Promise<void>((resolve, reject) => {
        const script = document.createElement("script");
        script.src = path;
        script.onload = () => ready() ? resolve() : reject(new Error("Runtime feature unavailable: " + name));
        script.onerror = () => reject(new Error("Could not load " + path));
        document.head.append(script);
      }).catch(error => { assets.delete(key); throw error; }));
    }
    await assets.get(key);
  }

  function register(record: MotionRecord, program: MotionProgram) {
    if (previewRoots.has(record.root)) { previewRoots.set(record.root, record); return; }
    let origins!: MotionOrigins;
    try { origins = JSON.parse(record.root.getAttribute("data-gosx-motion-origins")!); } catch {}
    if (origins?.schema !== 1 || origins.programId !== program.id) origins = {};
    const entry = {record, program: copy(program), origins, metadata: new Map(), locations:new Map(), base: {}} as MotionEntry;
    const sites = signalSites(entry);
    const owner = origins.program;
    // A shared signal builder alone cannot identify the program that called it.
    entry.identity = owner?.file && owner.line > 0 && owner.column > 0 ?
      JSON.stringify([program.id,owner.file,owner.line,owner.column]) : null;
    for (const o of [origins.program, ...sites.map(s => s.site)]) {
      if (o?.file && o.sha256) entry.base[o.file] = o.sha256;
    }
    for (const {id,site} of sites) {
      const frames = Array.isArray(site.frames) ? site.frames : site.expected;
      const fields = {...site.fields};
      if (Array.isArray(frames)) fields.frames = frames;
      if (Object.keys(fields).length) entry.metadata.set(siteKey(id,site),{fields:copy(fields),inline:Object.keys(fields)});
    }
    programs.set(record.root, entry);
    record.stops.push(() => {
      programs.delete(record.root);
      if (preview?.entry === entry) dispose();
      if (active) queueMicrotask(refreshPrograms);
    });
    if (active) queueMicrotask(refreshPrograms);
  }
  function refreshPrograms() {
    findStrays();
    if (active && !preview && programs.size) guarded(select)(programs.keys().next().value!);
    else if (active) render();
  }

  // The server does not know these numbers, so they do not count here.
  const sameEdits = (a: MotionEdit[], b: MotionEdit[]) => {
    const bare = ({keys,place,...edit}: MotionEdit) => edit;
    return same(a.map(bare),b.map(bare));
  };
  const draftPrefix = "gosx:inspector:motion:2:";
  // A draft without a program has a third part, so that it cannot get in the way of another one.
  const draftKey = (...parts: string[]) => draftPrefix+JSON.stringify([project,...parts]);
  const dirty = (d: MotionDraft) => slots.some(s => d.slots[s].edits.length);
  const heldNote = "Browser storage unavailable. This draft is held in memory.";
  // Where a draft is stored. Its own name can still belong to another draft that did not fit under a new one.
  const recordName = (key: string, d?: MotionDraft) => oldNames.get(d!) || ([...oldNames.values()].includes(key) ? "" : key);
  function readDraft(key: string) {
    // Another tab can change a stored draft, so memory counts only for a draft in use here.
    const held = drafts.get(key);
    if (held && (held === preview?.d || pendingSaves.has(held) || unstored.has(held))) return held;
    if (!recordName(key)) return;
    try {
      const d = JSON.parse(window.localStorage.getItem(key)!) as MotionDraft;
      const [owner,identity] = JSON.parse(key.slice(draftPrefix.length));
      if (owner !== project || d.identity !== identity || d.schema !== 2 || d.programId !== JSON.parse(identity)[0] ||
          !slots.includes(d.active) || !slots.every(s => Array.isArray(d.slots[s].edits))) return;
      // A list from an older version of the panel has no key numbers.
      for (const e of slots.flatMap(s => d.slots[s].edits)) {
        if (e.op !== "splice" || e.keys || !Array.isArray(e.expected) || !Array.isArray(e.value)) continue;
        const end = e.index!+e.value.length, more = e.value.length-(e.deleteCount || 0);
        e.keys = editedFrames(e).map((_,i) => i < e.index! ? i : i >= end ? i-more : newKey(d));
      }
      return d;
    } catch {}
  }
  function forget(key: string) {
    const d = drafts.get(key), name = recordName(key,d);
    try { if (name) window.localStorage.removeItem(name); } catch {}
    drafts.delete(key); oldNames.delete(d!);
  }
  function store(key: string, d: MotionDraft) {
    const name = recordName(key,d);
    if (name) try {
      window.localStorage.setItem(name,JSON.stringify({...d,identity:JSON.parse(name.slice(draftPrefix.length))[1]}));
      return true;
    } catch {}
    unstored.add(d);
    note(heldNote);
  }
  // There can be room now, or a name can be free again.
  function storeHeld() {
    if (status?.textContent === heldNote) note("");
    for (const [key,d] of drafts) if (unstored.has(d) && dirty(d)) store(key,d);
  }
  function allDrafts() {
    const keys = new Set(drafts.keys());
    try { for (let i = 0; i < window.localStorage.length; i++) keys.add(window.localStorage.key(i)!); } catch {}
    return [...keys].filter(key => key.startsWith(draftPrefix)).flatMap(key => {
      const d = readDraft(key);
      return d ? [{key,d,stray:JSON.parse(key.slice(draftPrefix.length)).length > 2}] : [];
    });
  }
  function placesOf(entry: MotionEntry) {
    const [id,file] = JSON.parse(entry.identity!);
    return (entry.locations.get(file) || []).filter(s => s.program).map(s => JSON.stringify([id,file,s.line,s.column]));
  }
  // A program is known by its line, which a saved key or the editor can change. The order of
  // the programs with the same id stays, so it tells where each draft belongs now.
  function settle(entry: MotionEntry) {
    if (!entry.identity) return;
    const [id,file] = JSON.parse(entry.identity), places = placesOf(entry);
    if (!places.includes(entry.identity)) return;
    const group = allDrafts().filter(({d}) => d.programId === id && JSON.parse(d.identity!)[1] === file);
    // Two drafts can want one place, if the page could not read the source for a while.
    const rank = ({key,d,stray}: typeof group[number]) => Number(dirty(d))*4+Number(places.some(place => draftKey(place) === key))*2+Number(!stray);
    const next = new Map<string, MotionDraft>();
    for (const {key,d,stray} of group.sort((a,b) => rank(b)-rank(a))) {
      // Drafts of older panels have no number. Their line can be out of date, so it has to be the only one.
      const i = !d.place ? places.length === 1 ? places.indexOf(d.identity!) : -1 :
        d.place[1] === places.length ? d.place[0] : -1;
      if (i >= 0 && !next.has(draftKey(places[i]))) {
        d.identity = places[i];
        next.set(draftKey(places[i]),d);
      } else if (dirty(d)) {
        d.page ??= location.pathname;
        next.set(stray ? key : draftKey(d.identity!,uniqueKey()),d);
      }
    }
    if (group.some(({key,d}) => next.get(key) !== d || recordName(key,d) !== key)) {
      // Without the old records there is room for the new ones, also in a full storage.
      const records = group.map(({key,d}) => ({d,name:recordName(key,d),text:""}));
      try { for (const record of records) record.text = window.localStorage.getItem(record.name) || ""; } catch {}
      for (const {key} of group) forget(key);
      for (const [key,d] of next) drafts.set(key,d);
      if ([...next].some(([key,d]) => !store(key,d))) {
        // The old records fitted before, so they fit again.
        for (const [key,d] of next) { forget(key); drafts.set(key,d); }
        for (const {d,name,text} of records) if (text && [...next.values()].includes(d)) {
          try { window.localStorage.setItem(name,text); } catch {}
          unstored.add(d); oldNames.set(d,name);
        }
      }
    } else storeHeld();
    for (const e of programs.values()) {
      const i = e.base[file] === entry.base[file] ? places.indexOf(e.identity!) : -1;
      if (i >= 0) e.place = [i,places.length];
    }
  }
  // One program can declare a signal more than once, for example in both branches of an if.
  // The edit of such a signal has the number of its declaration.
  function siteNumber(entry: MotionEntry, id: string, site: MotionOrigin) {
    const all = (entry.locations.get(site.file!) || []).filter(s => s.signalId === id);
    return all.length > 1 ? all.findIndex(s => s.line === site.line && s.column === site.column) : undefined;
  }
  const atSite = (entry: MotionEntry, edit: MotionEdit, site: MotionOrigin) =>
    edit.place === siteNumber(entry,edit.motion!.signalId,site);
  // An edit moves along with its declaration. While a save has no answer all lines
  // stay as they were sent, so that the second try and its answer fit them.
  function moveLines(p: MotionPreview) {
    if (slots.some(s => p.d.slots[s].attempt)) return;
    for (const slot of Object.values(p.d.slots)) {
      for (const edit of slot.edits) {
        const site = edit.motion && fieldOrigin(p.entry,edit.motion.signalId,edit.field);
        if (!site || !atSite(p.entry,edit,site)) continue;
        edit.line = site.line; edit.column = site.column;
      }
      // An edit made while the lines differed is behind the older one that it replaces.
      const ids = slot.edits.map(patchId);
      slot.edits = slot.edits.filter((_,i) => ids.lastIndexOf(ids[i]) === i);
    }
  }
  // A late answer can name a revision that a save of another program has replaced since.
  const latest = (p: MotionPreview, file: string, revision: string) =>
    p.entry.base[file] === revision && p.entry.next?.[file] || revision;
  // A save changes only the values that it sends, so the drafts of the other programs in the
  // file fit the new source as well. Only a recipe can belong to two programs, so checkEdits()
  // compares its values. This page has the old lines, so its programs wait for the next.
  function carryDrafts(p: MotionPreview, sent: MotionEdit[], revisions: Record<string, string>) {
    for (const [file,hash] of Object.entries(revisions)) {
      const revision = latest(p,file,hash), old = sent.find(e => e.file === file)?.baseSha256;
      if (!old || old === revision) continue;
      for (const {key,d,stray} of allDrafts()) {
        const edits = slots.flatMap(s => d.slots[s].edits.filter(e => e.file === file));
        if (stray || d === p.d || !d.place || d.base[file] !== old || slots.some(s => d.slots[s].attempt) ||
            edits.some(e => e.baseSha256 !== old || !e.motion)) continue;
        d.base[file] = revision;
        for (const e of edits) e.baseSha256 = revision;
        store(key,d);
      }
      for (const entry of programs.values()) {
        if (entry.identity === p.entry.identity || (entry.next?.[file] ?? entry.base[file]) !== old) continue;
        entry.next = {...entry.next,[file]:revision}; entry.read = null;
        if (preview?.entry === entry) { preview.sourceError = reloadNote; note(reloadNote); }
      }
    }
  }
  // Nothing on the page shows a draft whose program is gone, so the panel lists its edits.
  function findStrays() {
    const group = (identity: string) => JSON.stringify(JSON.parse(identity).slice(0,2));
    const mounted = [...programs.values()].filter(e => e.identity);
    const found = allDrafts().filter(({d,stray}) => {
      if (!dirty(d) || d.page !== location.pathname) return;
      const near = mounted.filter(e => group(e.identity!) === group(d.identity!));
      return stray || near.every(e => e.place && !same(e.place,d.place));
    });
    strays = found.map(({key,d}) => {
      const [id,file,line] = JSON.parse(d.identity!), box = node("details");
      const edits = slots.flatMap(s => d.slots[s].edits.map(e => [s,e.motion?.signalId || e.nodeId,e.field,
        JSON.stringify(e.op === "splice" ? editedFrames(e) : e.value)].join(" · ")));
      box.append(node("summary",edits.length+" unsaved edit"+(edits.length > 1 ? "s" : "")+" without a program: "+id+", "+file+":"+line),
        ...edits.map(text => node("div",text)),button("Discard these edits",() => {
          forget(key); storeHeld(); findStrays(); render();
        }));
      return box;
    });
  }
  function draftFor(entry: MotionEntry) {
    const id = entry.program.id, key = entry.identity && draftKey(entry.identity);
    // Another tab with a newer page can have moved the record.
    let d = key ? readDraft(key) || drafts.get(key) : entry.draft;
    if (!d) {
      d = {schema: 2, programId: id, identity:entry.identity, base: {}, active: "v1", compare: null,
        playheadMs: 0, slots: Object.fromEntries(slots.map(s => [s, {edits: []}])) as Record<string, { edits: MotionEdit[] }>};
      if (!key) entry.draft = d;
    }
    if (key) drafts.set(key,d);
    const changed = dirty(d), base = {...entry.base,...entry.next};
    // On a page that is older than its source, this can be the draft of another program.
    if (entry.place && !(changed && d.place)) d.place = entry.place;
    if (!changed) d.base = base;
    return {key, d, stale: changed && Object.entries(d.base).some(([f, hash]) => base[f] && base[f] !== hash)};
  }
  function persist(p: MotionPreview) {
    for (const slot of Object.values(p.d.slots)) {
      if (slot.attempt && !sameEdits(slot.attempt.edits,slot.edits)) delete slot.attempt;
    }
    if (!p.key) return;
    store(p.key,p.d);
  }
  const siteKey = (id: string | undefined, origin: Partial<MotionOrigin> | undefined) => JSON.stringify([origin?.file, origin?.line, origin?.column, id]);
  function uniqueKey() {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2,"0")).join("");
  }
  function signalSites(entry: MotionEntry) {
    const sites: { id: string | undefined; site: MotionOrigin; kind: string }[] = [];
    for (const [id,site] of Object.entries(entry.origins.signals || {})) {
      sites.push({id,site,kind:"signal"});
      if ((site.frames as MotionOrigin | undefined)?.file) sites.push({id,site:site.frames as MotionOrigin,kind:"frames"});
    }
    for (const site of entry.origins.stagger || []) sites.push({id:site.signalId,site,kind:"recipe"});
    return sites;
  }
  function fieldOrigin(entry: MotionEntry, id: string, field: string) {
    if (field.startsWith("stagger.")) return entry.origins.stagger?.find(o => o.signalId === id);
    const signal = entry.origins.signals?.[id];
    return /^frames(?:\[|$)/.test(field) && (signal?.frames as MotionOrigin | undefined)?.file ? signal!.frames as MotionOrigin : signal;
  }
  async function readOrigins(entry: MotionEntry, files: Record<string, string>=entry.base, rebase?: MotionPreview) {
    if (rebase && rebase.d.identity !== entry.identity) throw new Error("Draft belongs to another motion program");
    await Promise.all(Object.entries(files).map(async ([file, revision]) => {
      const url = new URL("/gosx/dev/studio/origins", location.href);
      url.search = new URLSearchParams({file, revision, program: entry.program.id}).toString();
      const response = await fetch(url);
      if (!response.ok) throw new Error(response.status === 409 ? reloadNote : "Could not read motion source.");
      const sites: (MotionOrigin & { signalId: string; fields: Record<string, unknown>; inline?: string[] })[] = await response.json();
      if (rebase) {
        // A preceding literal can change a later owner's byte column or line.
        // Move only an unambiguous owner in our own acknowledged revision.
        for (const {id,site,kind} of signalSites(entry)) {
          if (site.file !== file || !site.editable) continue;
          const candidate = (s: MotionOrigin) => s.signalId === id && Boolean(s.recipe) === (kind === "recipe");
          const position = (a: MotionOrigin,b: MotionOrigin) => a.line-b.line || a.column-b.column;
          const matches = sites.filter(candidate).sort(position);
          const oldKey = siteKey(id,site);
          // A literal-only batch preserves the order of declarations. Match
          // the previous exact site even when several programs reuse both IDs.
          const previous = (entry.locations.get(file) || []).filter(candidate).sort(position);
          const index = previous.findIndex(s => s.line === site.line && s.column === site.column);
          const fresh = (previous.length ? previous.length === matches.length && matches[index] :
            matches.length === 1 && matches[0]) as MotionOrigin | undefined;
          // Without its line no edit of this page can be saved, also after "Discard slot".
          if (!fresh) throw new Error(reloadNote);
          for (const slot of slots) for (const edit of rebase.d.slots[slot].edits) {
            if (edit.file === file && edit.motion?.signalId === id && fieldOrigin(entry,id!,edit.field) === site) {
              if (edit.line !== site.line || edit.column !== site.column) { rebase.stale = true; continue; }
              edit.line = fresh.line; edit.column = fresh.column;
            }
          }
          site.line = fresh.line; site.column = fresh.column; site.sha256 = revision;
          if (entry.metadata.has(oldKey)) entry.metadata.set(siteKey(id,site),entry.metadata.get(oldKey)!);
        }
      }
      entry.locations.set(file,sites);
      // After a save the page has older lines than this answer, but the draft knows the number of its program.
      const own = entry.identity && JSON.parse(entry.identity)[1] === file, places = own ? placesOf(entry) : [], place = rebase?.d.place;
      const number = place ? place[1] === places.length ? place[0] : -1 : entry.saved ? -1 : places.indexOf(entry.identity!);
      // Nobody knows which lines a program without a number runs, so it cannot edit any of them.
      if (own && number < 0) entry.metadata.clear();
      for (const site of sites) {
        // Two programs can run one line of code. Only the one that the source names for it can
        // edit it, or a save of one would move the keys under the edits of the other.
        if (site.owner !== undefined && (site.owner < 0 || site.owner !== number)) continue;
        const key = siteKey(site.signalId, {...site,file});
        const prior = entry.metadata.get(key), fields: Record<string, unknown> = {};
        for (const field of prior?.inline || []) {
          if (Array.isArray(site.fields.frames) && field.startsWith("frames[")) continue;
          fields[field] = prior!.fields[field];
        }
        entry.metadata.set(key,{...site,fields:{...fields,...site.fields},inline:prior?.inline});
      }
    }));
  }

  function patchId(e: MotionEdit) {
    return JSON.stringify([e.file, e.mountId, e.nodeId, e.line, e.column, e.motion?.programId,
      e.field.startsWith("stagger.") ? "" : [e.motion?.signalId,e.place], e.field]);
  }
  function pathParts(field: string) {
    return field.replace(/\[(\d+)\]/g, ".$1").split(".");
  }
  function getField(obj: unknown, field: string) { return pathParts(field).reduce((v, k) => (v as MotionFields | undefined)?.[k], obj); }
  function setField(obj: object, field: string, value: unknown) {
    const parts = pathParts(field), last = parts.pop()!;
    for (const key of [...parts, last]) {
      if (["__proto__", "prototype", "constructor"].includes(key)) throw new Error("Invalid motion field");
    }
    for (const key of parts) obj = ((obj as MotionFields)[key] ||= {}) as object;
    (obj as MotionFields)[last] = copy(value);
  }
  const specPath = (field: string) => ["axis","selector"].includes(field) ? "source." + field : field;
  function signal(program: MotionProgram, id: string) { return program.signals.find(s => s.id === id); }
  // Go writes a float32 with fewer digits than its literal, a scene.Vector3 as an object, and
  // an array with the zeros that its literal leaves out.
  const keyNumbers = (value: unknown) => (Array.isArray(value) ? value : value && typeof value === "object" ?
    axes.map(axis => (value as Record<string, number>)[axis] || 0) : [value]).map(n => Math.fround(n)).join().replace(/(^|,)0(,0)*$/,"");
  const sameKeys = (a: MotionFrame[] = [], b: MotionFrame[] = []) => a.length === b.length &&
    a.every((key,i) => key.at === b[i].at && keyNumbers(key.value) === keyNumbers(b[i].value));
  const sourceKeys = (entry: MotionEntry, id: string) => entry.metadata.get(siteKey(id,fieldOrigin(entry,id,"frames")))?.fields.frames;
  // Other code can change a list of keys that the source declares, for example while the app
  // starts. Then a key can have another number in the program than in the source.
  function otherKeys(entry: MotionEntry, id: string) {
    const frames = sourceKeys(entry,id);
    return Boolean(entry.moved?.has(id)) || Array.isArray(frames) && !sameKeys(frames,signal(entry.program,id)?.frames);
  }
  // After a reload the page can hold a later source or another branch without a place for this edit.
  function onSite(entry: MotionEntry, e: MotionEdit) {
    const site = e.motion && fieldOrigin(entry,e.motion.signalId,e.field);
    return !site || site.line === e.line && site.column === e.column;
  }
  // The second try of a save can come from a page whose program has other keys by now. A page
  // that is older than its source can tell that only by the old value of each edit.
  function movedKeys(entry: MotionEntry, edits: MotionEdit[]) {
    const moved = new Set<string>();
    for (const e of edits) {
      const {motion:owner,field,file,expected,baseSha256} = e;
      if (!owner || !field.startsWith("frames") || field.endsWith(".ease") || !onSite(entry,e)) continue;
      const id = owner.signalId, frames = signal(entry.program,id)?.frames;
      const own = [entry.base[file],entry.next?.[file]].includes(baseSha256);
      if (!own && sourceKeys(entry,id) || (field === "frames" ? !sameKeys(expected as MotionFrame[],frames) :
          keyNumbers(expected) !== keyNumbers(getField({frames},field)))) {
        moved.add(id);
        if (own) (entry.moved ||= new Set()).add(id);
      }
    }
    return moved;
  }
  // A key that is only in the preview also moves the numbers of the keys behind it.
  const previewKeys = (p: MotionPreview, id: string) =>
    p.local[p.d.active].some(e => e.motion?.signalId === id && e.field.startsWith("frames"));
  function motionEdit(p: MotionPreview, id: string, field: string, value: unknown, op: string = "set") {
    const e = p.entry;
    const origin = fieldOrigin(e,id,field);
    const meta = e.metadata.get(siteKey(id, origin));
    const parts = pathParts(field), parent = parts.shift();
    let expected = meta?.fields[field];
    if (expected === undefined && meta && Object.hasOwn(meta.fields, parent!)) {
      expected = parts.reduce((v,k) => (v as MotionFields | undefined)?.[k], meta.fields[parent!]) ?? missing;
    }
    const editable = origin?.editable && expected !== undefined &&
      (parent !== "frames" || Array.isArray(meta?.fields.frames) && !otherKeys(e,id) && !previewKeys(p,id));
    if (!editable) expected = getField(signal(e.program, id), specPath(field)) ?? missing;
    return {file: editable ? origin!.file : "", line: origin?.line, column: origin?.column,
      baseSha256: editable ? e.next?.[origin!.file] ?? e.base[origin!.file] : undefined, motion: {programId:e.program.id, signalId:id},
      place: editable ? siteNumber(e,id,origin!) : undefined, field, op, expected:copy(expected), value:copy(value)};
  }
  // A key has another number in another version of the source or in another branch.
  function checkKeys(p: MotionPreview, edits: MotionEdit[], edit: MotionEdit) {
    if (edit.field.startsWith("frames") && edits.some(e => e.motion?.signalId === edit.motion!.signalId && e.field.startsWith("frames") &&
        (e.baseSha256 !== edit.baseSha256 || e.place !== edit.place))) {
      throw new Error("The keys in this slot are for another version of the source. "+
        (slots.some(s => p.d.slots[s].attempt) ? "Try the last save again first." : "Discard the slot first."));
    }
  }
  function put(p: MotionPreview, edit: MotionEdit) {
    const id = edit.motion?.signalId, frames = edit.field.startsWith("frames");
    const known = p.entry.metadata.has(siteKey(id,fieldOrigin(p.entry,id!,edit.field)));
    const why = id && !known && p.sourceError || (frames && otherKeys(p.entry,id!) ? "these keys are not the keys in the source." :
      frames && sourceKeys(p.entry,id!) && previewKeys(p,id!) ? "the slot already has key edits that are not in the source. Discard the slot to save new ones." :
      "no editable source literal.");
    if (edit.file && edit.baseSha256) p.d.base[edit.file] ||= edit.baseSha256;
    const edits = edit.file ? p.d.slots[p.d.active].edits : p.local[p.d.active];
    checkKeys(p,edits,edit);
    const whole = edits.findIndex(e => e.field === "frames" && e.motion?.signalId === id);
    if (!edit.file && frames) {
      // These have the numbers of the keys on screen, so each one needs the ones before it.
      if (edits.length && edit.op === "set" && patchId(edits.at(-1)!) === patchId(edit)) edits.pop();
      edits.push(edit);
    } else if (whole >= 0 && edit.field.startsWith("frames[")) {
      const prior=edits[whole], frames=editedFrames(prior);
      setField({frames},edit.field,edit.value);
      edits[whole]=spliceEdit(prior,prior.expected as MotionFrame[],frames);
    } else {
      const index = edits.findIndex(e => patchId(e) === patchId(edit));
      if (index >= 0) {
        if (edits[index].baseSha256 === edit.baseSha256) edit.expected = edits[index].expected;
        edits[index] = edit;
      } else edits.push(edit);
    }
    if (!edit.file) note("Preview only — "+why);
    persist(p);
  }
  // Keep a change only if the program still runs with it.
  function change(p: MotionPreview, apply: () => void) {
    if (p.unfit) { render(); throw new Error(unfitNote(p)); }
    const name = p.d.active, slot = p.d.slots[name];
    const before = {...slot,edits:[...slot.edits]}, local = [...p.local[name]];
    apply();
    try { build(p,slotEdits(p)); }
    catch (error) {
      Object.assign(slot,before); p.local[name] = local;
      persist(p); rebuild(p);
      throw error;
    }
    finally { render(); }
  }
  const stage = (p: MotionPreview, edit: MotionEdit) => change(p,() => put(p,edit));
  function applyEdit(program: MotionProgram, edit: MotionEdit) {
    if (!edit.motion || edit.field.startsWith("stagger.")) return;
    const spec = signal(program, edit.motion.signalId);
    if (!spec) return;
    const key = /^frames\[(\d+)\]/.exec(edit.field);
    const keys = edit.op === "splice" ? edit.index!+(edit.deleteCount || 0) : key ? Number(key[1])+1 : 0;
    if (keys > (spec.frames?.length || 0)) throw new Error("The program does not have this key");
    if (edit.op === "splice") spec.frames!.splice(edit.index!, edit.deleteCount || 0, ...copy(edit.value as MotionFrame[]));
    else setField(spec, specPath(edit.field), edit.value);
  }
  function staggerDelay(spec: MotionStagger, i: number, n: number) {
    // Drafts of older versions can hold a single number here.
    const [cols, rows] = Array.isArray(spec.grid) ? spec.grid : [0,0], origin = spec.from || 0, idx = spec.fromIdx || 0;
    if (cols > 0 && rows > 0) {
      const x = [0,cols-1,(cols-1)/2,idx%cols][origin];
      const y = [0,rows-1,(rows-1)/2,Math.floor(idx/cols)][origin];
      return Math.hypot(i%cols-x, Math.floor(i/cols)-y) * (spec.delay || 0);
    }
    return Math.abs(i - [0,n-1,(n-1)/2,idx][origin]) * (spec.delay || 0);
  }
  function shiftStaggers(p: MotionPreview, program: MotionProgram, edits: MotionEdit[]) {
    for (const origin of p.entry.origins.stagger || []) {
      const meta = p.entry.metadata.get(siteKey(origin.signalId, origin));
      if (meta?.trackIndex == null) continue;
      const base: Record<string, unknown> = {}, next: Record<string, unknown> = {};
      for (const key of ["from","fromIdx","delay","grid"]) {
        const field = "stagger." + key, v = meta!.fields[field];
        base[key] = (v as { missing?: boolean } | undefined)?.missing ? undefined : v;
        const edit = edits.find(e => e.file === origin.file && e.line === origin.line && e.column === origin.column && e.field === field);
        next[key] = edit ? edit.value : base[key];
      }
      const offset = staggerDelay(next,meta!.trackIndex!,origin.trackIds!.length) - staggerDelay(base,meta!.trackIndex!,origin.trackIds!.length);
      for (const frame of signal(program, origin.signalId!)?.frames || []) frame.at += offset;
    }
  }
  // Producers may refer forward through a derived signal to another spring.
  function orderedDrivers(program: MotionProgram) {
    const seen = new Set<string>(), drivers: MotionSignal[] = [], specs = new Map(program.signals.map(s => [s.id,s]));
    function visit(s: MotionSignal | undefined) {
      if (!s || seen.has(s.id)) return;
      seen.add(s.id);
      for (const id of [s.input,s.a,s.b,s.weight]) visit(specs.get(id!));
      if (!nativeKinds.has(s.kind)) drivers.push(s);
    }
    program.signals.forEach(visit);
    return drivers;
  }
  const nativeKinds = new Set(["curve","track","map","clamp","mix"]);
  // A saved draft can hold an edit that the program cannot take, such as a new
  // key for a signal that has no keys any more. Leave out the slot then, so that
  // the program still opens and the slot can be discarded. Its keys are not the
  // keys on screen then, so change() refuses edits until that happens.
  function rebuild(p: MotionPreview) {
    p.unfit = p.d.slots[p.d.active].edits.some(e => e.field.startsWith("frames") && otherKeys(p.entry,e.motion!.signalId));
    try { build(p,slotEdits(p)); }
    catch {
      p.unfit = true;
      build(p,[]);
    }
  }
  const slotEdits = (p: MotionPreview) => p.unfit ? [] : [...p.d.slots[p.d.active].edits,...p.local[p.d.active]];
  function build(p: MotionPreview, edits: MotionEdit[]) {
    if (p.graph) motion().disposePrograms(p.graph);
    const program = copy(p.entry.program);
    for (const edit of edits) applyEdit(program, edit);
    shiftStaggers(p, program, edits);
    p.spec = program;
    p.physics = null;
    // Use a real detached Element for the runtime's containment/disposal checks.
    // Only binding queries reach the selected scope. Nested programs stay mounted.
    const graph = p.graph = document.createElement("div");
    const compiled = copy(program);
    compiled.cssCompiled = [];
    delete compiled.transport;
    compiled.id = "inspector-preview-" + ++serial;
    for (const s of compiled.signals) {
      if (!nativeKinds.has(s.kind)) { s.kind = "studio-input"; delete s.source; }
    }
    graph.setAttribute(programAttr, JSON.stringify(compiled));
    graph.matches = (sel: string) => sel === "["+programAttr+"]";
    (graph as { querySelectorAll(sel: string): unknown }).querySelectorAll = (sel: string) => sel === "[" + programAttr + "]" ? [] : elements(p.entry.record.root, sel);
    previewRoots.set(graph, null);
    motion().mountPrograms(graph);
    p.values = previewRoots.get(graph)!.signals;
    p.drivers = orderedDrivers(program);
    p.hasPhysics = p.drivers.some(s => s.kind === "spring" || s.kind === "velocity");
    p.springTargets = new Map();
    for (const edit of edits) if (edit.motion && edit.field === "to") p.springTargets.set(edit.motion.signalId,edit.value);
    if (!p.saved) {
      p.durationMs = Math.max(1000,...program.signals.map(s =>
        1000*((s.delay || 0) + Math.max(s.duration || 0,s.frames?.at(-1)?.at || 0,s.kind === "spring" ? 3 : 0))));
      p.transport.refresh();
    }
    sample(p,p.d.playheadMs);
  }
  const mix = (a: MotionValue,b: MotionValue,t: number): MotionValue => Array.isArray(a) ? a.map((v,i) => mix(v,(b as number[])[i],t) as number) : a+((b as number)-a)*t;
  function timedValue(s: MotionSignal, seconds: number, reduced: boolean) {
    const duration = s.duration || 0;
    let t = Math.max(0, seconds - (s.delay || 0));
    if (reduced) t = s.reducedMotion === "fade" ? duration * clamp(t/.12,0,1) : Infinity;
    if (s.kind === "tween") return mix(s.from!,s.to!,motion().ease(duration ? t/duration : 1,s.ease));
    const keys = s.frames || [];
    if (!keys.length) return 0;
    if (t >= duration || t >= keys.at(-1)!.at) return keys.at(-1)!.value;
    const i = keys.findIndex(k => k.at >= t);
    if (i <= 0) return keys[0].value;
    const a = keys[i-1], b = keys[i];
    return mix(a.value,b.value,motion().ease((t-a.at)/(b.at-a.at || 1),a.ease));
  }
  function inputAt(p: MotionPreview, id: string, t: number, baseline: unknown = p.initial.get(id)) {
    const history = p.inputs.get(id);
    return (history?.findLast(v => v.time <= t + 1e-9)?.value ?? baseline ?? 0) as MotionValue;
  }
  function recordInput(p: MotionPreview, id: string, value: MotionValue) {
    p.physics = null;
    let history = p.inputs.get(id);
    if (!history) p.inputs.set(id, history = []);
    const time = p.d.playheadMs/1000, at = history.findIndex(v => v.time >= time);
    if (at < 0) history.push({time,value});
    else history.splice(at, Number(history[at].time === time), {time,value});
  }
  function springStep(s: MotionSignal, state: { x: number; v: number }, target: number, reduced: boolean) {
    if (reduced) { state.x = target; state.v = 0; return; }
    const force = (s.stiffness! > 0 ? s.stiffness! : 100)*(target-state.x) - (s.damping! > 0 ? s.damping! : 10)*state.v;
    state.v += force / (s.mass! > 0 ? s.mass! : 1) / 240;
    state.x += state.v / 240;
  }
  function sample(p: MotionPreview, ms: number) {
    if (!p.values) return;
    const end = ms/1000, reduced = motion().reducedMotion();
    const steps = Math.floor(end*240+1e-10);
    // Keep the last completed integration step on forward playback. Reverse
    // seeks and changed source histories start again from authored conditions.
    const reset = !p.physics || p.physics.step > steps || p.physics.reduced !== reduced;
    if (reset) p.physics = {step:0,states:new Map(),previous:new Map(),reduced};
    const {states,previous} = p.physics!;
    function at(t: number, integrate: boolean) {
      for (const s of p.drivers) {
        const v = p.values.get(s.id)!;
        switch (s.kind) {
        case "spring": case "velocity": break;
        case "playhead": case "time": v.set(t); break;
        case "keyframes": case "tween": v.set(timedValue(s,t,reduced)); break;
        default: v.set(inputAt(p,s.id,t)); break;
        }
      }
      for (const s of p.drivers) {
        if (s.kind === "spring") {
          let state = states.get(s.id);
          if (!state) states.set(s.id, state = {x:(s.from || 0) as number, v:s.velocity || 0});
          const target = s.input ? p.values.get(s.input!)?.get() : inputAt(p,"target:"+s.id,t,p.springTargets.get(s.id));
          if (integrate || reduced) springStep(s,state,target as number,reduced);
          p.values.get(s.id)!.set(state.x);
        }
        if (s.kind === "velocity") {
          const next = p.values.get(s.input!)!.get() as number;
          if (integrate || !previous.has(s.id)) p.values.get(s.id)!.set((next-((previous.get(s.id) ?? next) as number))*240);
          if (integrate || !previous.has(s.id)) previous.set(s.id,next);
        }
      }
    }
    if (p.hasPhysics) {
      if (reset) at(0,false);
      for (let i=p.physics!.step+1; i<=steps; i++) at(i/240,true);
      p.physics!.step = steps;
    }
    at(end,false);
  }

  function cssProperty(binding: MotionBinding) {
    if (binding.property.startsWith("--")) return binding.property;
    return binding.property.split(".")[0].replace(/[A-Z]/g,c => "-"+c.toLowerCase());
  }
  function rememberStyle(p: MotionPreview, el: HTMLElement, prop: string) {
    let styles = p.styles.get(el);
    if (!styles) p.styles.set(el,styles = new Map());
    if (!styles.has(prop)) styles.set(prop, [el.style.getPropertyValue(prop),el.style.getPropertyPriority(prop)]);
  }
  function restoreStyle(el: HTMLElement, prop: string, pair: [string, string]) {
    if (pair[0]) el.style.setProperty(prop,...pair);
    else el.style.removeProperty(prop);
  }
  function syncMounts(p: MotionPreview) {
    const root = p.entry.record.root, program = p.entry.program, mounts = new Set<InspectorMount>();
    for (const b of program.bindings || []) {
      for (const el of elements(root,b.selector)) {
        if (["style","cssVar"].includes(b.target || "style")) rememberStyle(p,el,cssProperty(b));
        else mounts.add(el);
      }
    }
    for (const el of elements(root,"[data-gosx-scene3d-backend]")) mounts.add(el);
    for (const selector of program.transport?.scenes || []) for (const el of elements(root,selector)) mounts.add(el);
    for (const [mount,item] of p.scenes) if (!mounts.has(mount) || item.handle !== mount.__gosxScene3DHandle) {
      item.stop();
      if (item.clock && item.handle === mount.__gosxScene3DHandle) item.handle.setAnimationClock!(item.clock);
      p.scenes.delete(mount);
    }
    for (const mount of mounts) {
      const handle = mount.__gosxScene3DHandle;
      if (!handle?.getAnimationClock || p.scenes.has(mount)) continue;
      mountIdentity(mount);
      const clock = handle.getAnimationClock();
      const stop = motion().bindTransportScene(p.transport,mount);
      p.scenes.set(mount,{handle,clock,stop});
    }
  }

  // A draft without edits fits every version of the source.
  function freshen(p: MotionPreview) {
    if (!dirty(p.d)) { p.d.base = {...p.entry.base,...p.entry.next}; p.stale = false; }
  }
  function checkEdits(p: MotionPreview) {
    const entry = p.entry;
    if (p.stale || p.sourceError || p.d.identity !== entry.identity) return;
    for (const slot of slots) for (const edit of p.d.slots[slot].edits) {
      if (!edit.motion) continue;
      const id = edit.motion.signalId;
      const site = fieldOrigin(entry,id,edit.field);
      if (!site?.editable || !entry.metadata.has(siteKey(id,site)) || site.file !== edit.file || site.sha256 !== edit.baseSha256 ||
          edit.motion.programId !== entry.program.id || site.line !== edit.line || site.column !== edit.column || !atSite(entry,edit,site) ||
          edit.field.startsWith("stagger.") && !same(edit.expected,motionEdit(p,id,edit.field,null).expected)) p.stale = true;
    }
  }
  async function select(root: HTMLElement) {
    const entry = programs.get(root);
    if (!entry) throw new RangeError("Motion program is no longer mounted");
    if (preview?.entry === entry) return preview.ready;
    dispose();
    const ticket = selection;
    const m = motion();
    const p = preview = {...draftFor(entry),entry,stops:[],initial:new Map(),inputs:new Map(),
      scenes:new Map(), styles:new Map(), poses:new Map(), local:{v1:[],v2:[],v3:[]}, commands:Promise.resolve()} as unknown as MotionPreview;
    p.ready = (async () => {
      await releasing;
      if (ticket !== selection) return;
      await loadAsset("bootstrapFeatureMotionTransportPath","bootstrap-feature-motion-transport",() => m.createTransport);
      if (entry.program.signals.some(s => s.kind === "track")) {
        await loadAsset("bootstrapFeatureMotionTrackPath","bootstrap-feature-motion-track",() => m.createTrackSampler);
      }
      // After a save that this page could not follow, only the next page knows the lines.
      if (!entry.read) entry.read = (entry.saved ? Promise.reject(new Error(reloadNote)) : readOrigins(entry))
        .catch(error => { entry.read = null; throw error; });
      try { await entry.read; }
      catch (e) { p.sourceError = (e as Error).message; }
      if (ticket !== selection) return;
      if (!p.sourceError && !entry.settled) { entry.settled = true; settle(entry); }
      Object.assign(p,draftFor(entry));
      p.d.page = location.pathname;
      moveLines(p);
      p.initialMs = Number.isFinite(p.d.playheadMs) ? p.d.playheadMs : 0;
      findStrays();
      checkEdits(p);
      p.transport = m.transport(root)!;
      if (p.transport) p.saved = p.transport.state();
      else {
        p.transport = m.createTransport({durationMs:() => p.durationMs ?? 1000});
      }
      for (const s of entry.program.signals) {
        const value = entry.record.signals.get(s.id);
        p.initial.set(s.id,value?.get() ?? 0);
        if (s.kind === "spring") {
          const original = signal(entry.record.program,s.id);
          p.initial.set("target:"+s.id,(s.to !== original?.to ? s.to : value?.target?.() ?? s.to ?? 0) as number);
        }
        if (!value) continue;
        // The original producers retain their own time and subscriptions. Park
        // their writes until ownership returns to the original graph.
        const set = value.set;
        let last = value.get();
        value.set = next => {
          last = copy(next);
          if (["hover","visibility","pointer"].includes(s.kind)) recordInput(p,s.id,next);
          return false;
        };
        p.stops.push(() => { value.set = set; if (!entry.record.disposed) set(last); });
        if (s.kind === "spring" && !s.input && value.setTarget) {
          const target = value.setTarget;
          value.setTarget = next => { recordInput(p,"target:"+s.id,next); target(next); };
          p.stops.push(() => { value.setTarget = target; });
        }
      }
      syncMounts(p);
      p.transport.pause();
      if (entry.program.cssCompiled?.length && root.hasAttribute(scopeAttr)) {
        const original = root.getAttribute(scopeAttr);
        root.removeAttribute(scopeAttr);
        p.stops.push(() => root.setAttribute(scopeAttr,original!));
      }
      rebuild(p);
      p.stops.push(m.scheduler.on("write", () => {
        for (const [el,styles] of p.styles) for (const [prop,pair] of styles) {
          if (pair[1] && el.style.getPropertyPriority(prop) !== pair[1]) {
            el.style.setProperty(prop,el.style.getPropertyValue(prop),pair[1]);
          }
        }
        forgetPoses(p);
        gizmo?.redraw();
      }));
      p.stops.push(p.transport.attach({sample:ms => {
        p.d.playheadMs = ms;
        sample(p,ms);
        updateTime(ms);
      }, settled:() => p.commands}));
      p.transport.seek(p.initialMs);
      persist(p);
      p.observer = new MutationObserver(changes => {
        if (preview !== p || !changes.some(c => !panel?.contains(c.target) && !gizmo?.overlay?.contains(c.target))) return;
        syncMounts(p);
        if (changes.some(c => c.type === "childList" && [...c.addedNodes,...c.removedNodes].some(n => n.nodeType === 1))) rebuild(p);
        gizmo?.redraw();
      });
      p.observer.observe(root,{subtree:true,childList:true,attributes:true,attributeFilter:["data-gosx-scene3d-ready","data-gosx-scene3d-mounted"]});
      await applyLiteralSlot(p);
      render();
      if (p.sourceError) note(p.sourceError);
      if (p.stale) note("Draft source revision changed. Reload or discard this draft before saving.");
      if (p.unfit) note(unfitNote(p));
    })().catch(error => { if (preview === p) dispose(); throw error; });
    return p.ready;
  }
  function dispose() {
    selection++;
    const gesture = clearGizmo();
    const p = preview;
    preview = null;
    if (!p) return releasing;
    persist(p);
    p.observer?.disconnect();
    if (p.request) { motion().scheduler.cancel(p.request); p.finish?.(); }
    if (p.graph) motion().disposePrograms(p.graph);
    for (const {stop} of p.scenes.values()) stop();
    for (const [el,styles] of p.styles) for (const [prop,pair] of styles) restoreStyle(el,prop,pair);
    for (const stop of p.stops.reverse()) stop();
    if (p.transport && !p.entry.record.disposed) {
      if (p.saved) p.transport.restore(p.saved);
      else p.transport.dispose();
    } else if (!p.saved) p.transport?.dispose();
    for (const [mount,{handle,clock}] of p.scenes) if (handle === mount.__gosxScene3DHandle) handle.setAnimationClock!(clock);
    releasing = Promise.resolve(gesture).then(() => {
      restorePoses(p);
      return p.commands;
    }).catch((e: Error) => note(e.message));
    return releasing;
  }
  async function seek(ms: number) {
    if (!Number.isFinite(ms)) throw new RangeError("Playhead must be finite milliseconds");
    const p = preview;
    if (!p) return;
    await p.ready;
    if (preview !== p) return;
    p.next = ms;
    if (!p.request) p.flushed = new Promise<void>((resolve,reject) => {
      p.finish = resolve;
      p.request = motion().scheduler.request(() => {
        p.request = null;
        try { p.transport.seek(p.next); persist(p); resolve(); } catch (e) { reject(e); }
      });
    });
    const flushed = p.flushed;
    await flushed;
    if (preview === p && p.flushed === flushed) {
      try { await p.transport.settled(); } catch (e) { if (preview === p && p.flushed === flushed) throw e; }
    }
  }
  async function useSlot(name: string) {
    if (!slots.includes(name)) throw new RangeError("Unknown motion slot");
    const p = preview;
    if (!p) return;
    await p.ready;
    if (p !== preview) return;
    await clearGizmo();
    if (p !== preview) return;
    p.transport.pause();
    p.d.active = name;
    p.d.compare = name === "v1" ? null : "v1";
    rebuild(p);
    await applyLiteralSlot(p);
    persist(p); render();
    await p.transport.settled();
  }

  function editedFrames(edit: MotionEdit) {
    const frames = copy(edit.expected as MotionFrame[]);
    frames.splice(edit.index!,edit.deleteCount || 0,...copy(edit.value as MotionFrame[]));
    return frames;
  }
  function spliceEdit(edit: MotionEdit, base: MotionFrame[], frames: MotionFrame[]) {
    let i = 0, end = 0;
    while (i < base.length && i < frames.length && same(base[i],frames[i])) i++;
    while (end < base.length-i && end < frames.length-i && same(base.at(-end-1),frames.at(-end-1))) end++;
    return {...edit,field:"frames",op:"splice",expected:copy(base),index:i,
      deleteCount:base.length-i-end,value:copy(frames.slice(i,frames.length-end))};
  }
  // A key that the source does not have gets a number of its own below 0, so that a
  // list which changes while it is saved finds it again.
  const newKey = (d: MotionDraft) => -(d.newKeys = (d.newKeys || 0)+1);
  function keyIn(d: MotionDraft, saved: number[], key: number) {
    const i = saved.indexOf(key);
    return i >= 0 ? i : newKey(d);
  }
  function keyframe(p: MotionPreview, id: string, value: MotionValue) {
    // A save can change the keys while a drag runs.
    const s = signal(p.spec,id)!;
    const at = (s.input ? p.values.get(s.input)!.get() : p.d.playheadMs/1000) as number;
    const i = s.frames!.findIndex(f => Math.abs(f.at-at) < 1e-9);
    if (i >= 0) return stage(p,motionEdit(p,s.id,"frames["+i+"].value",value));
    const edit = motionEdit(p,s.id,"frames",[],"splice"), place = s.frames!.filter(f => f.at < at).length;
    if (!edit.file) return stage(p,{...edit,index:place,deleteCount:0,value:[{at,value}]});
    const base = edit.expected as MotionFrame[];
    const edits = p.d.slots[p.d.active].edits;
    checkKeys(p,edits,edit);
    const prior = edits.find(e => e.motion?.signalId === s.id && e.field === "frames");
    const frames = prior ? editedFrames(prior) : copy(base);
    for (const e of edits) {
      if (e.motion?.signalId === s.id && e.field.startsWith("frames[")) setField({frames},e.field,e.value);
    }
    const keys = prior ? [...prior.keys!] : base.map((_,j) => j);
    frames.splice(place,0,{at,value});
    keys.splice(place,0,newKey(p.d));
    change(p,() => {
      for (let j=edits.length-1;j>=0;j--) if (edits[j].motion?.signalId === s.id && edits[j].field.startsWith("frames[")) edits.splice(j,1);
      put(p,spliceEdit({...edit,keys},base,frames));
    });
  }
  // A save can add keys or change key times. An edit of one key in another slot
  // then needs the new number of that key. If the key is gone, or if the save puts
  // two key times out of order, the slot keeps its own list of keys.
  function moveKeyEdits(d: MotionDraft, slot: string, saved: MotionEdit[], next: MotionFrame[], fields?: MotionFields) {
    const edits = d.slots[slot].edits;
    const whole = saved.find(e => e.op === "splice"), base = copy(whole ? whole.expected as MotionFrame[] : next);
    // The list of keys has 0 where the source leaves out a time or a value.
    if (!whole) for (const e of saved) setField({frames:base},e.field,same(e.expected,missing) ? 0 : e.expected);
    const start = whole?.index ?? base.length, end = start+(whole?.deleteCount || 0);
    const old = whole ? whole.keys! : base.map((_,i) => i);
    const number = (i: number) => i < base.length ? old.indexOf(i) : i+next.length-base.length;
    const mine = edits.filter(e => e.field.startsWith("frames[") && e.baseSha256 === saved[0].baseSha256 && patchId({...e,field:""}) === patchId({...saved[0],field:""})).map(e => {
      const from = Number(/\d+/.exec(e.field)![0]), to = number(from);
      return {e,from,to,field:e.field.replace(/\d+/,String(to))};
    });
    // A draft can also hold an edit of a key that the program does not have.
    const known = mine.filter(m => m.from < base.length), frames = copy(next), own = copy(base);
    for (const {e,field} of known) {
      setField({frames},field,e.value);
      setField({frames:own},e.field,e.value);
    }
    const clear = known.every(m => m.to >= 0) && frames.every((f,i) => !i || f.at > frames[i-1].at ||
      f.at === next[i].at && frames[i-1].at === next[i-1].at);
    for (const {e,from,to,field} of mine) {
      const i = edits.indexOf(e);
      // The save leaves the source of a key alone if the key is outside the changed part, before and after.
      const untouched = to-from === (from < start ? 0 : next.length-base.length) && (from < start || from >= end);
      if (!clear && from < base.length) edits.splice(i,1);
      else edits[i] = {...e,field,expected:untouched ? e.expected : copy(fields?.[field] ?? getField({frames:next},field) ?? missing)};
    }
    if (!clear) edits.push(spliceEdit({...saved[0],keys:own.map((_,i) => keyIn(d,old,i))},next,own));
  }
  function acknowledge(p: MotionPreview, name: string, sent: MotionEdit[], result: { results?: { ok?: boolean; file: string }[] }, revisions: Record<string, string>) {
    const d = p.d;
    const files = new Set((result.results || []).filter(r => r.ok).map(r => r.file));
    const moved = movedKeys(p.entry,sent.filter(e => files.has(e.file)));
    carryDrafts(p,sent.filter(e => files.has(e.file)),revisions);
    // 6A renames a whole file, so partial responses acknowledge whole files.
    for (const e of sent.filter(e => files.has(e.file))) {
      const id = patchId(e), next = e.op === "splice" ? editedFrames(e) : e.value;
      const origin = {file:e.file,line:e.line,column:e.column};
      const metadata = p.entry.metadata.get(siteKey(e.motion?.signalId,origin));
      const target = preview === p ? gizmo?.target : null;
      if (e.mountId && target?.mountId === e.mountId && target.file === e.file && target.id === e.nodeId && target.literal) {
        target!.literal!.value![e.field] = copy(next);
        target!.literal!.revision = revisions[e.file];
      }
      if (!e.motion && target?.el?.id === e.nodeId && target?.literal?.file === e.file) {
        target!.literal!.expected = next;
        target!.literal!.baseSha256 = revisions[e.file];
      }
      if (!e.motion && (e.field === "style" || e.field === "transform")) {
        for (const [el,pair] of p.literalStyles || []) if (el.id === e.nodeId) {
          const baseline = literalTransform(e,pair[1]);
          p.literalStyles!.set(el,baseline);
          p.styles.get(el)!.set("transform",baseline);
        }
      }
      if (!e.motion && ["Position","Rotation","Scale"].includes(e.field)) {
        for (const targets of p.poses.values()) for (const t of targets.values()) {
          if (t.mountId === e.mountId && t.mount.__gosxScene3DHandle === t.handle &&
              t.id === e.nodeId && t.field === e.field) t.original = copy(next as number[]);
        }
      }
      const alreadyApplied = revisions[e.file] === p.entry.base[e.file] && e.baseSha256 !== revisions[e.file];
      if (metadata && !alreadyApplied) {
        if (e.field.startsWith("stagger.")) {
          // Advance the baseline of the expanded keys before updating the recipe.
          shiftStaggers(p,p.entry.program,[e]);
          for (const o of p.entry.origins.stagger || []) if (o.file === e.file && o.line === e.line && o.column === e.column) {
            const m = p.entry.metadata.get(siteKey(o.signalId,o));
            if (m) m.fields[e.field] = copy(next);
          }
        } else {
          setField(metadata.fields,e.field,next);
          // The source leaves out the same fields as before, now under new key numbers.
          if (e.op === "splice") {
            const end = e.index!+(e.deleteCount || 0), more = (next as MotionFrame[]).length-(e.expected as MotionFrame[]).length;
            metadata.fields = Object.fromEntries(Object.entries(metadata.fields).flatMap(([field,value]) => {
              const i = Number(/^frames\[(\d+)\]/.exec(field)?.[1]);
              return i >= e.index! && i < end ? [] : [[i >= end ? field.replace(/\d+/,String(i+more)) : field,value]];
            }));
          }
          if (e.field.startsWith("frames[") && Object.hasOwn(metadata.fields,e.field)) metadata.fields[e.field] = copy(next);
        }
      }
      const here = onSite(p.entry,e) && !(e.motion && e.field.startsWith("frames") && moved.has(e.motion.signalId));
      if (here && !alreadyApplied) try { applyEdit(p.entry.program,e); } catch {}
      if (e.motion && e.field === "to") p.initial.set("target:"+e.motion.signalId,next as MotionValue);
      for (const slot of slots) {
        const edits = d.slots[slot].edits;
        if (e.motion && e.field.startsWith("frames[")) {
          const whole = edits.findIndex(other => other.field === "frames" && other.file === e.file && other.baseSha256 === e.baseSha256 &&
            other.line === e.line && other.column === e.column && other.motion?.signalId === e.motion!.signalId);
          if (whole >= 0) {
            const pending = edits[whole], base = copy(pending.expected as MotionFrame[]);
            setField({frames:base},e.field,next);
            edits[whole] = spliceEdit(pending,base,editedFrames(pending));
          }
        }
        const index = edits.findIndex(other => patchId(other) === id && other.baseSha256 === e.baseSha256);
        if (index < 0) continue;
        if (slot === name && sameEdits([edits[index]],[e])) edits.splice(index,1);
        else if (edits[index].op === "splice") {
          const keys = edits[index].keys!.map(key => keyIn(d,e.keys!,key));
          edits[index] = spliceEdit({...edits[index],keys},next as MotionFrame[],editedFrames(edits[index]));
        }
        else edits[index] = {...edits[index],expected:copy(next)};
      }
    }
    const moves = new Map<string, MotionEdit[]>();
    for (const e of sent) if (files.has(e.file) && e.motion && (e.op === "splice" || /^frames\[\d+\]\.at$/.test(e.field))) {
      const key = siteKey(e.motion.signalId,{file:e.file,line:e.line,column:e.column});
      moves.set(key,[...moves.get(key) || [],e]);
    }
    for (const [key,saved] of moves) {
      const whole = saved.find(e => e.op === "splice");
      // A page that is older than its source has no metadata.
      const fields = p.entry.metadata.get(key)?.fields, id = saved[0].motion!.signalId;
      const here = onSite(p.entry,saved[0]) && !moved.has(id);
      const next = whole ? editedFrames(whole) : fields?.frames ?? (here ? signal(p.entry.program,id)?.frames : null);
      if (Array.isArray(next)) for (const slot of slots) moveKeyEdits(d,slot,saved,next as MotionFrame[],fields);
    }
    for (const [file,hash] of Object.entries(revisions)) {
      const now = latest(p,file,hash), old = sent.find(e => e.file === file)?.baseSha256;
      d.base[file] = now;
      const shown = p.entry.base[file];
      if (shown === old) {
        p.entry.saved ||= hash !== old;
        p.entry.base[file] = hash;
        for (const {site} of signalSites(p.entry)) if (site.file === file) site.sha256 = hash;
      } else if (shown) {
        // The page can show a third version, if the file changed again before a second try.
        p.sourceError = reloadNote;
      }
      for (const slot of slots) for (const e of d.slots[slot].edits) if (e.file === file && e.baseSha256 === old) e.baseSha256 = now;
    }
    freshen(p);
    persist(p);
  }
  // A stored key time can cross the time that another slot has saved for the key beside it.
  function checkTimes(p: MotionPreview, sent: MotionEdit[]) {
    const program = copy(p.entry.program);
    for (const e of sent) applyEdit(program,e);
    for (const {id,frames=[]} of program.signals) {
      const before = signal(p.entry.program,id)!.frames || [];
      // A slot with a list of its own can have two keys at one time, as the source had.
      const list = sent.some(e => e.op === "splice" && e.motion?.signalId === id);
      if (before.every((f,i) => !i || f.at >= before[i-1].at) && frames.some((f,i) => i && (f.at < frames[i-1].at ||
          !list && f.at === frames[i-1].at && before[i].at !== before[i-1].at))) {
        throw new Error("The key times of "+id+" are not in increasing order. Change one of them first.");
      }
    }
  }
  async function commit() {
    let p: MotionPreview = preview!;
    if (!p) return;
    await p.ready;
    if (preview !== p || p.d.identity !== p.entry.identity) return;
    if (pendingSaves.has(p.d)) return pendingSaves.get(p.d);
    const slot = p.d.active, sent = copy(p.d.slots[slot].edits);
    const draft = p.d.slots[slot], retry = draft.attempt && sameEdits(draft.attempt.edits,sent);
    if (p.sourceError && !retry) throw new Error(p.sourceError);
    if (p.stale && !retry) throw new Error("Stale draft. Review the source revision before saving.");
    if (p.unfit && !retry) throw new Error(unfitNote(p));
    if (!sent.length) { note("No source edits to save."); return; }
    if (!retry) checkTimes(p,sent);
    const job = (async () => {
      if (!retry) draft.attempt = {key:uniqueKey(),edits:sent};
      persist(p);
      const {key,edits} = draft.attempt!;
      const body = JSON.stringify({idempotencyKey:key,edits:edits.map(({mountId,keys,place,...edit}) => edit)});
      const response = await fetch("/gosx/dev/studio",{method:"POST",headers:{"Content-Type":"application/json"},body});
      const result: { results?: { ok?: boolean; file: string }[]; error?: string; ok?: boolean } = await response.json();
      const hashes = JSON.parse(response.headers.get("X-GoSX-Studio-Revisions") || "{}");
      if (preview !== p && preview?.entry === p.entry && preview.d === p.d) {
        p = preview;
        await p.ready;
      }
      // A cached response can arrive after a reload which already saw the saved file.
      if (retry && p.stale) {
        const changed = Object.entries(p.d.base).filter(([file,hash]) => p.entry.base[file] && p.entry.base[file] !== hash);
        if (changed.length && changed.every(([file]) => hashes[file] === p.entry.base[file])) p.stale = false;
      }
      const saved = result.results?.some(r => r.ok);
      // A refused save wrote nothing, so the next one is no second try.
      if (!saved && !response.ok) delete draft.attempt;
      const field = document.activeElement as HTMLElement | null;
      // A value that is still being typed belongs to the key that the panel shows now.
      let refused = "";
      if (saved && preview === p && controls?.contains(field)) {
        note("");
        field!.blur();
        // One step for the change and one for its error.
        await null; await null;
        // A slot that did not fit takes no values, but it can fit after the save.
        if (!p.unfit) refused = status.textContent!;
      }
      acknowledge(p,slot,sent,result,hashes);
      moveLines(p);
      // The next edit must see the saved keys, also while the origins load.
      if (saved && preview === p) { rebuild(p); render(); }
      if (Object.keys(hashes).length) {
        // Refresh coordinates and source expectations independently of save success
        // (a partial batch also moves source). Never send another write here.
        try {
          await readOrigins(p.entry,p.sourceError ? p.entry.base : hashes,p);
          p.sourceError = null;
          checkEdits(p);
        }
        catch (e) {
          p.sourceError=(e as Error).message;
          if (Object.keys(hashes).some(file => p.entry.base[file])) p.entry.read = null;
        }
        persist(p);
      }
      if (saved && preview === p) {
        rebuild(p);
        if (sent.some(e => (e.field === "style" || e.field === "transform") && hashes[e.file])) applyLiteralStyles(p);
        render();
      }
      if (!response.ok || !result.ok) throw new Error(response.status+" · "+(result.error || "Save failed"));
      if (preview === p) note("Saved "+(result.results?.length || 0)+" source edits."+(p.sourceError ? " "+p.sourceError : "")+(refused && " "+refused));
      return result;
    })();
    pendingSaves.set(p.d,job);
    try { return await job; }
    catch (error) { note((error as Error).message+" · draft retained"); throw error; }
    finally { pendingSaves.delete(p.d); }
  }

  const axes = ["x","y","z"];
  const unit = (axis: number) => axes.map((_,i) => Number(i === axis));
  const xyz = (v: number[] | {x: number; y: number; z: number}) => Array.isArray(v) ? v : [(v as {x:number}).x,(v as {y:number}).y,(v as {z:number}).z];
  const sub = (a: number[],b: number[]) => a.map((v,i) => v-b[i]);
  const dot = (a: number[],b: number[]) => a.reduce((n,v,i) => n+v*b[i],0);
  const cross = (a: number[],b: number[]) => [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
  function point(m: DOMMatrix, v: number[]) {
    const p = m.transformPoint(new DOMPoint(...v));
    return [p.x/p.w,p.y/p.w,p.z/p.w];
  }
  function command(p: MotionPreview, target: MotionPoseTarget, value: number[]) {
    const {mount,handle,id,field} = target;
    const data: Record<string, unknown> = {};
    axes.forEach((axis,i) => { data[field === "Position" ? axis : field.toLowerCase()+axis.toUpperCase()] = value[i]; });
    // A rejected drag must still allow a later restoration command to run.
    const send = async () => {
      if (mount.__gosxScene3DHandle !== handle) return;
      const result = await window.__gosx!.scene3d!.dispatchCommands(handle,[{kind:2,objectId:id,data}]);
      if (!result || result.applied === false || result.ok === false) throw new Error("Scene rejected the transform");
    };
    return p.commands = p.commands.catch(() => {}).then(send);
  }
  function pose(obj: object, field: string) {
    return axes.map(axis => (obj as Record<string, number | undefined>)[field === "Position" ? axis : field.toLowerCase()+axis.toUpperCase()] ?? (field === "Scale" ? 1 : 0));
  }
  function poseSlot(p: MotionPreview, mount: InspectorMount, id: string, field: string) {
    const key = [id,field].join("\n");
    const handle = mount.__gosxScene3DHandle!;
    let objects = p.poses.get(handle);
    if (!objects) p.poses.set(handle,objects=new Map());
    if (!objects.has(key)) {
      const obj = mount.__gosxScene3DState?.objects?.get(id);
      if (!obj) throw new Error("Scene object is no longer mounted");
      objects.set(key,{mount,mountId:mountIdentity(mount),handle,id,field,original:pose(obj,field)});
    }
    return objects.get(key)!;
  }
  function mountIdentity(mount: InspectorMount) {
    if (!mountIds.has(mount)) {
      const unique = mount.id && Array.from(document.querySelectorAll("[id]")).filter(el => el.id === mount.id).length === 1;
      mountIds.set(mount,unique ? "id:"+mount.id : "instance:"+uniqueKey());
    }
    return mountIds.get(mount)!;
  }
  // The page can add another object with the same id later. It keeps its own pose.
  function forgetPoses(p: MotionPreview) {
    for (const targets of p.poses.values()) for (const [key,t] of targets) {
      if (!t.mount.__gosxScene3DState?.objects?.has(t.id)) targets.delete(key);
    }
  }
  function restorePoses(p: MotionPreview) {
    for (const targets of p.poses.values()) for (const t of targets.values()) {
      command(p,t,t.original).catch(e => note((e as Error).message));
    }
  }
  function literalTransform(edit: MotionEdit, priority: string) {
    if (edit.field === "transform") return [edit.value,priority] as [string, string];
    const tmp = document.createElement("div");
    tmp.setAttribute("style",edit.value as string);
    return [tmp.style.transform,tmp.style.getPropertyPriority("transform")] as [string, string];
  }
  function applyLiteralStyles(p: MotionPreview) {
    for (const [el,style] of p.literalStyles || []) restoreStyle(el,"transform",style);
    for (const e of slotEdits(p)) {
      if (!e.motion && (e.field === "style" || e.field === "transform")) {
        const el = elements(p.entry.record.root,"[id]").find(el => el.id === e.nodeId);
        if (!el) continue;
        rememberLiteral(p,el);
        restoreStyle(el,"transform",literalTransform(e,el.style.getPropertyPriority("transform")));
      }
    }
  }
  async function applyLiteralSlot(p: MotionPreview) {
    restorePoses(p);
    applyLiteralStyles(p);
    for (const e of slotEdits(p)) {
      if (!e.mountId) continue;
      for (const mount of p.scenes.keys()) {
        if (mountIdentity(mount) !== e.mountId || !mount.__gosxScene3DHandle || !mount.__gosxScene3DState?.objects?.has(e.nodeId!)) continue;
        command(p,poseSlot(p,mount,e.nodeId!,e.field),e.value as number[]);
        break;
      }
    }
    await p.commands;
  }
  function rememberLiteral(p: MotionPreview, el: HTMLElement) {
    rememberStyle(p,el,"transform");
    p.literalStyles ||= new Map();
    if (!p.literalStyles.has(el)) p.literalStyles.set(el,p.styles.get(el)!.get("transform")!);
  }
  function pickRay(mount: InspectorMount, x: number, y: number) {
    const requestId = "inspector-" + ++serial;
    let input!: MotionPick;
    const receive = (event: Event & { detail?: { kind: string; input?: MotionPick } }) => {
      if (event.target === mount && event.detail?.kind === "ray" && event.detail.input?.requestId === requestId) input = event.detail.input;
    };
    mount.addEventListener("gosx:scene3d:input",receive);
    try { mount.dispatchEvent(new CustomEvent("gosx:scene3d:pick-request",{detail:{requestId,clientX:x,clientY:y}})); }
    finally { mount.removeEventListener("gosx:scene3d:input",receive); }
    if (!input?.ray) throw new Error("No pick ray from this scene");
    return input;
  }
  // The page can remove a picked element, an object or the whole scene at any time.
  function liveObject({mount,handle,id}: MotionTarget) {
    return mount!.isConnected && mount!.__gosxScene3DHandle === handle ? mount!.__gosxScene3DState?.objects?.get(id!) : undefined;
  }
  const live = (target: MotionTarget) => target.el ? target.el.isConnected : liveObject(target);
  const targetName = ({el,id}: MotionTarget) => el ? el.id || el.tagName : id;
  function sampledPose(target: MotionTarget, field: string) {
    const result = pose(liveObject(target)!,field), prop = field.toLowerCase();
    for (const b of target.bindings) {
      const v = preview?.values.get(b.signal)?.get();
      const attr = b.property.toLowerCase();
      if (attr === prop && Array.isArray(v)) {
        if (v.length === 3) result.splice(0,3,...v);
        if (field === "Rotation" && v.length === 4) {
          const [x,y,z,w] = v;
          result.splice(0,3,Math.atan2(2*(w*x+y*z),1-2*(x*x+y*y)),Math.asin(clamp(2*(w*y-z*x),-1,1)),Math.atan2(2*(w*z+x*y),1-2*(y*y+z*z)));
        }
      } else if (typeof v === "number") axes.forEach((axis,i) => {
        if (attr === prop+"."+axis || attr === (field === "Position" ? axis : prop+axis)) result[i] = v;
      });
    }
    return result;
  }
  function sceneSpace(target: MotionSceneTarget) {
    const {mount} = target, obj = liveObject(target)!;
    const canvas = mount.querySelector("canvas") || mount;
    const rect = canvas.getBoundingClientRect(), camera = mount.__gosxScene3DHandle!.getCamera!();
    const math = window.__gosx_scene3d_api!;
    const parent = new DOMMatrix(obj.parentMatrix ? Array.from(obj.parentMatrix) : undefined);
    const inv = parent.inverse();
    const view = new DOMMatrix(Array.from(math.scenePBRViewMatrix(camera)));
    const projection = new DOMMatrix(Array.from(math.scenePBRProjectionMatrixForCamera(camera,rect.width/rect.height)));
    const clip = projection.multiply(view).multiply(parent);
    return {
      pivot:destination === "Keyframe" ? sampledPose(target,"Position") : pose(obj,"Position"),
      project(v: number[]) { const [x,y] = point(clip,v); return [rect.left+(1+x)*rect.width/2,rect.top+(1-y)*rect.height/2]; },
      ray(x: number,y: number) {
        const {ray} = pickRay(mount,x,y);
        const o = xyz(ray!.origin), d = xyz(ray!.direction), origin = point(inv,o);
        return {origin,dir:sub(point(inv,o.map((v,i) => v+d[i])),origin)};
      }
    };
  }
  function layoutOffset(el: HTMLElement) {
    let x=0,y=0;
    for (let node: HTMLElement | null = el;node;node=node.offsetParent as HTMLElement | null) {
      x+=(node.offsetLeft || 0)+(node.offsetParent?.clientLeft || 0);
      y+=(node.offsetTop || 0)+(node.offsetParent?.clientTop || 0);
    }
    return [x,y];
  }
  function cssSpace(el: HTMLElement) {
    let matrix = new DOMMatrix();
    const rect = el.getBoundingClientRect(), w = el.offsetWidth || rect.width, h = el.offsetHeight || rect.height;
    let pivot: number[] | undefined;
    for (let child: HTMLElement | null = el;child;child=child.parentElement) {
      const style = getComputedStyle(child), o = style.transformOrigin.split(" ").map(parseFloat);
      if (!pivot) pivot = [o[0] || 0,o[1] || 0,o[2] || 0];
      const local = style.transform === "none" ? new DOMMatrix() : new DOMMatrix(style.transform);
      matrix = new DOMMatrix().translate(...o).multiply(local).translate(...o.map(v => -v)).multiply(matrix);
      const parent = child.parentElement;
      if (parent) {
        const [x,y]=sub(layoutOffset(child),layoutOffset(parent));
        matrix = new DOMMatrix().translate(x-(parent.scrollLeft || 0),y-(parent.scrollTop || 0)).multiply(matrix);
        const ps = getComputedStyle(parent), distance = parseFloat(ps.perspective);
        if (distance > 0) {
          const [x,y] = ps.perspectiveOrigin.split(" ").map(parseFloat);
          const lens = new DOMMatrix(); lens.m34 = -1/distance;
          matrix = new DOMMatrix().translate(x,y).multiply(lens).translate(-x,-y).multiply(matrix);
        }
      }
    }
    // Anchor transformed corners to the CSS viewport, including layout and scroll.
    const corners = [[0,0,0],[w,0,0],[0,h,0],[w,h,0]].map(v => point(matrix,v));
    matrix = new DOMMatrix().translate(rect.left-Math.min(...corners.map(v=>v[0])),rect.top-Math.min(...corners.map(v=>v[1]))).multiply(matrix);
    const inv = matrix.inverse();
    return {pivot: pivot as number[],project:(v: number[]) => point(matrix,v),ray(x: number,y: number) {
      const origin = point(inv,[x,y,-1]);
      return {origin,dir:sub(point(inv,[x,y,1]),origin)};
    }};
  }
  function axisAmount(ray: { origin: number[]; dir: number[] }, pivot: number[], axis: number) {
    const {origin,dir} = ray, d2 = dot(dir,dir), da = dir[axis], w = sub(origin,pivot);
    const denom = d2-da*da;
    return denom < 1e-10 ? null : (w[axis]*d2-da*dot(w,dir))/denom;
  }
  function planeVector(ray: { origin: number[]; dir: number[] }, pivot: number[], axis: number) {
    if (Math.abs(ray.dir[axis]) < 1e-8) return null;
    const t = (pivot[axis]-ray.origin[axis])/ray.dir[axis];
    return sub(ray.origin.map((v,i) => v+ray.dir[i]*t),pivot);
  }
  function quaternion(euler: number[]) {
    const [x,y,z] = euler.map(v=>v/2), [a,b,c] = [x,y,z].map(Math.sin), [d,e,f] = [x,y,z].map(Math.cos);
    const q = [a*e*f-d*b*c,d*b*f+a*e*c,d*e*c-a*b*f,d*e*f+a*b*c];
    return q.map(v => v/Math.hypot(...q));
  }
  function authoredTransform(el: HTMLElement) {
    if (el.style.transform) return el.style.transform;
    let value = "";
    const visit = (rules: CSSRuleList) => {
      for (const rule of rules as Iterable<CSSStyleRule & CSSGroupingRule & { conditionText?: string }>) {
        if (rule.selectorText && el.matches(rule.selectorText) && rule.style.transform) value = rule.style.transform;
        if (rule.cssRules && (!rule.conditionText || window.matchMedia(rule.conditionText).matches)) visit(rule.cssRules);
      }
    };
    for (const sheet of document.styleSheets) try { visit(sheet.cssRules); } catch {}
    return value;
  }
  function cssBinding(p: MotionPreview, target: MotionTarget, axis: number) {
    const prop = axes[axis], transform = authoredTransform(target.el!);
    for (const b of target.bindings) {
      const alias = b.property.toLowerCase();
      if (tool === "Position" && alias === "transform."+prop ||
          tool === "Rotation" && axis === 2 && ["transform.rotate","transform.rotation"].includes(alias) ||
          tool === "Scale" && alias === "transform.scale") return b;
      if (b.target !== "cssVar") continue;
      const name = tool === "Position" ? "translate" : tool === "Rotation" ? "rotate" : "scale";
      for (const match of transform.matchAll(/(translate[XYZ]|rotate[XYZ]|scale[XYZ]|scale3d|translate3d)\(((?:var\([^)]*\)|[^()])*)\)/gi)) {
        const arg = match[1].toLowerCase() === name+"3d" ? match[2].split(",")[axis] :
          match[1].toLowerCase() === name+prop ? match[2] : "";
        if (arg?.trim() === "var("+b.property+")") return b;
      }
    }
  }
  function sceneBinding(target: MotionTarget, axis: number) {
    const prop = tool.toLowerCase(), component = axes[axis];
    return target.bindings.find(b => [prop, prop+"."+component,
      tool === "Position" ? component : prop+component].includes(b.property.toLowerCase()));
  }
  function cssDelta(field: string, axis: number, delta: number) {
    const suffix = axes[axis].toUpperCase();
    return field === "Position" ? "translate"+suffix+"("+delta+"px)" :
      field === "Rotation" ? "rotate"+suffix+"("+delta+"rad)" : "scale"+suffix+"("+(1+delta)+")";
  }
  function gizmoLost(target: MotionTarget) {
    if (live(target)) return false;
    clearGizmo();
    note(targetName(target)+" is no longer "+(target.el ? "on the page" : "in the scene"));
    return true;
  }
  function showGizmo(p: MotionPreview, target: MotionTarget) {
    clearGizmo();
    const overlay = document.createElement("div");
    overlay.className = "ln-motion-gizmo";
    document.body.append(overlay);
    const space = () => target.mount ? sceneSpace(target as MotionSceneTarget) : cssSpace(target.el!);
    const handles = axes.map((axis,i) => {
      const b = document.createElement("button");
      b.type = "button"; b.textContent = axis.toUpperCase(); b.dataset.axis = axis;
      b.setAttribute("aria-label",tool+" "+axis.toUpperCase());
      b.addEventListener("pointerdown",e => beginDrag(p,target,i,e));
      overlay.append(b); return b;
    });
    const pivotDot = document.createElement("i"); overlay.append(pivotDot);
    function redraw() {
      if (gizmoLost(target)) return;
      const geo = space(), o = geo.project(geo.pivot);
      pivotDot.style.left = o[0]+"px"; pivotDot.style.top = o[1]+"px";
      handles.forEach((b,i) => {
        // Rotation handles start in the plane perpendicular to their axis.
        const j = tool === "Rotation" ? (i+1)%3 : i;
        const pt = geo.project(geo.pivot.map((v,k) => v+(k===j ? (target.el ? 32 : .5) : 0)));
        const dx = pt[0]-o[0], dy = pt[1]-o[1], length = Math.hypot(dx,dy);
        b.style.left = o[0]+(length>.1 ? 45*dx/length : 24)+"px";
        b.style.top = o[1]+(length>.1 ? 45*dy/length : -24)+"px";
      });
    }
    gizmo = {target,overlay,space,redraw};
    redraw();
    if (gizmo) note("Selected "+targetName(target));
  }
  function clearGizmo() {
    if (!gizmo) return;
    const ending = gizmo.cancel?.();
    gizmo.overlay.remove();
    gizmo = null;
    return ending;
  }
  async function sourceLiteral<T>(p: MotionPreview, file: string, node: string, tag: string, field: string): Promise<{ value: T; revision: string } | undefined> {
    if (!file || !node) return;
    const url = new URL("/gosx/dev/studio/origins",location.href);
    url.search = new URLSearchParams({program:p.spec.id,file,node,tag,field,revision:p.d.base[file] || ""}).toString();
    const response = await fetch(url);
    if (response.ok) return response.json();
    if (response.status === 409) throw new Error("Source revision changed. Reload before editing this target.");
  }

  async function pick(e: PointerEvent) {
    if (!active || !pickMode || !preview?.values || panel?.contains(e.target as Node) || gizmo?.overlay.contains(e.target as Node)) return;
    const p = preview;
    const el = document.elementFromPoint(e.clientX,e.clientY);
    if (!el || !p.entry.record.root.contains(el)) return;
    e.preventDefault(); e.stopPropagation?.(); pickMode = false;
    const bindings = p.spec.bindings || [], root = p.entry.record.root;
    const mount = el.closest<InspectorMount>("[data-gosx-scene3d-backend]") || [...p.scenes.keys()].find(m => m.contains(el));
    if (mount) {
      const handle = mount.__gosxScene3DHandle;
      await loadAsset("bootstrapControllerInputPath","bootstrap-controller-input",() => window.__gosx!.host?.controllers?.pickScene);
      if (p !== preview || !handle || mount.__gosxScene3DHandle !== handle) return;
      const hit = pickRay(mount,e.clientX,e.clientY).hit, obj = mount.__gosxScene3DState?.objects?.get(hit?.id!);
      if (!obj) throw new Error("No editable mesh at this point");
      const file = obj.sourceFile || mount.closest("[data-gosx-source-file]")?.getAttribute("data-gosx-source-file") || sceneFile || inspector!.state.studio.file;
      const literal = await sourceLiteral<MotionFields>(p,file,hit!.id,"","pose");
      if (preview !== p || mount.__gosxScene3DHandle !== handle) return;
      showGizmo(p,{mount,handle,mountId:mountIdentity(mount),id:hit!.id,literal,file,bindings:bindings.filter(b => b.target === "sceneNode" && b.node === hit!.id && elements(root,b.selector).includes(mount))});
    } else {
      let item: HTMLElement | null = el as HTMLElement, matches: MotionBinding[] | undefined;
      while (item && root.contains(item)) {
        matches = bindings.filter(b => ["cssVar","style"].includes(b.target) && elements(root,b.selector).includes(item as HTMLElement));
        if (matches.length) break;
        item = item.parentElement;
      }
      const element = (item && root.contains(item) ? item : el) as HTMLElement;
      const target: MotionTarget = {el:element,bindings:matches || []};
      const file = element.closest("[data-gosx-source-file]")?.getAttribute("data-gosx-source-file") || sceneFile || inspector!.state.studio.file;
      if (file && element.id) {
        const field = element.hasAttribute("transform") && !element.style.transform ? "transform" : "style";
        const literal = await sourceLiteral<string>(p,file,element.id,element.tagName,field);
        if (literal) {
          const source = document.createElement("div"); source.setAttribute("style",literal.value);
          if (field === "transform" || source.style.transform) target.literal = {file,field,expected:literal.value,baseSha256:literal.revision};
        }
      }
      if (preview === p) showGizmo(p,target);
    }
  }


  function beginDrag(p: MotionPreview, target: MotionTarget, axis: number, event: PointerEvent) {
    if (event.button !== 0 || gizmo!.cancel) return;
    if (gizmoLost(target)) return;
    if (p.unfit) { note(unfitNote(p)); return; }
    event.preventDefault();
    const owner = gizmo!, geo = owner.space(), field = tool, mode = destination;
    const handle = event.currentTarget as HTMLElement, pointer = event.pointerId, el = target.el;
    const binding = el ? cssBinding(p,target,axis) : sceneBinding(target,axis);
    const spec = binding && signal(p.spec,binding.signal), output = (spec && p.values.get(spec.id)) as MotionCell | undefined;
    const initialValue = output?.get(), poseInfo = (!el && poseSlot(p,target.mount!,target.id!,field)) as MotionPoseTarget;
    const original = el ? null : pose(liveObject(target)!,field);
    const initialPose = !el && mode === "Keyframe" ? sampledPose(target,field) : original;
    const inline = (el && [el.style.getPropertyValue("transform"),el.style.getPropertyPriority("transform")]) as [string, string] | undefined;
    const authored = el && authoredTransform(el);
    const literal = target.literal;
    if (el) rememberLiteral(p,el);
    let originalVar: [string, string] | undefined;
    if (el && binding?.target === "cssVar") originalVar = [el.style.getPropertyValue(binding.property),el.style.getPropertyPriority(binding.property)];
    const first = geo.ray(event.clientX,event.clientY), start = axisAmount(first,geo.pivot,axis);
    const firstVector = planeVector(first,geo.pivot,axis);
    let latest: unknown, request: unknown, chain = Promise.resolve(), ended = false, changed = false, failure: unknown, value: unknown, nextPose: number[] | undefined;
    let cancelled = false, finishing: Promise<void> | undefined;
    let transform: string | undefined, deltaTransform: string | undefined, lastX = event.clientX, lastY = event.clientY;
    function update(e: PointerEvent) {
      if (e.clientX === lastX && e.clientY === lastY) return;
      lastX = e.clientX; lastY = e.clientY;
      const ray = geo.ray(e.clientX,e.clientY), now = axisAmount(ray,geo.pivot,axis);
      let delta = start != null && now != null ? now-start : (e.clientX-event.clientX-event.clientY+e.clientY)*(el ? 1 : .01);
      if (field === "Rotation") {
        const v = planeVector(ray,geo.pivot,axis);
        delta = v && firstVector && Math.hypot(...firstVector) > 1e-6 ?
          Math.atan2(dot(unit(axis),cross(firstVector,v)),dot(firstVector,v)) : (e.clientX-event.clientX)*.01;
      }
      if (field === "Scale" && el) delta /= Math.max(1,el.offsetWidth/2);
      if (!Number.isFinite(delta)) throw new Error("Cannot invert the target transform");
      if (!delta && !changed) return;
      changed = true;
      if (el) {
        if (binding && typeof initialValue === "number") {
          const conversion = field === "Rotation" && binding.unit === "deg" ? 180/Math.PI :
            field === "Rotation" && binding.unit === "turn" ? 1/(Math.PI*2) : 1;
          value = initialValue+delta*conversion;
          output!.set(value as MotionValue);
          if (originalVar) el.style.setProperty(binding.property,(value as number)+(binding.unit || ""),originalVar[1]);
        } else {
          deltaTransform = cssDelta(field,axis,delta);
          transform = [authored === "none" ? "" : authored,deltaTransform].filter(Boolean).join(" ");
          el.style.setProperty("transform",transform!,inline![1]);
        }
      } else {
        nextPose = initialPose!.slice(); nextPose[axis] += delta;
        value = Array.isArray(initialValue) ? (initialValue.length === 4 ? quaternion(nextPose) : nextPose.slice()) : nextPose[axis];
        if (mode === "Keyframe" && output) output.set(value as MotionValue);
        return command(p,poseInfo,nextPose!);
      }
    }
    function flush() {
      request = null;
      const next = latest; latest = null;
      if (next) chain = chain.then(() => {
        if (!cancelled && preview === p && live(target)) return update(next as PointerEvent);
      }).catch((error: Error) => { failure = error; note(error.message); });
    }
    function move(e: PointerEvent) {
      if (e.pointerId !== pointer || ended) return;
      latest = {clientX:e.clientX,clientY:e.clientY};
      if (!request) request = motion().scheduler.request(flush);
    }
    function cleanup() {
      handle.removeEventListener("pointermove",move);
      handle.removeEventListener("pointerup",up);
      handle.removeEventListener("pointercancel",cancelPointer);
      handle.removeEventListener("lostpointercapture",cancelPointer);
      try { handle.releasePointerCapture(pointer); } catch {}
    }
    function finish(cancel: boolean, e?: PointerEvent) {
      if (cancel && !cancelled) {
        cancelled = true;
        if (el && changed) rollbackElement();
      }
      return finishing ||= end(e).finally(() => { owner.cancel=null; });
    }
    function rollbackElement() {
      if (output) { output.set(initialValue!); sample(p,p.d.playheadMs); }
      restoreStyle(el!,"transform",inline!);
      if (originalVar) restoreStyle(el!,binding!.property,originalVar);
    }
    async function end(e?: PointerEvent) {
      ended = true;
      if (request) motion().scheduler.cancel(request);
      if (!cancelled && e) { latest = {clientX:e.clientX,clientY:e.clientY}; flush(); }
      cleanup();
      await chain;
      const keyed = spec && (el || mode === "Keyframe") && spec.frames?.length;
      const stopped = () => cancelled || failure || preview !== p || !changed || !live(target);
      let dropped = stopped();
      if (!el && changed && (dropped || keyed)) {
        await command(p,poseInfo,original!).catch((error: Error) => { failure = error; note(error.message); });
        dropped ||= stopped();
      }
      if (dropped) {
        if (changed && preview === p && el && !cancelled) rollbackElement();
        if (!el && output && preview === p) { output.set(initialValue!); sample(p,p.d.playheadMs); }
        return;
      }
      if (keyed) keyframe(p,spec!.id,value as MotionValue);
      else if (el && spec && ["spring","tween"].includes(spec.kind)) stage(p,motionEdit(p,spec.id,"to",value));
      else if (el && !binding && literal) {
        const pending = p.d.slots[p.d.active].edits.find(e => e.nodeId === el.id && e.file === literal.file && e.field === literal.field);
        const next = literal.field === "style" ? replaceTransformLiteral((pending?.value ?? literal.expected) as string,deltaTransform!) : transform!;
        stage(p,{...literal,nodeId:el.id,nodeType:el.tagName,kind:"string",value:next} as MotionEdit);
      } else if (!el && mode === "Node") {
        const expected = literal?.value![field];
        stage(p,{file:expected ? target.file! : "",mountId:target.mountId,nodeId:target.id,field,kind:"vector3",expected:expected || poseInfo.original,value:nextPose,
          baseSha256:literal?.revision});
      } else note("Preview only — no mapped "+(el ? "motion component or CSS literal." : "keyframe signal."));
      if (owner === gizmo) owner.redraw();
    }
    const up = (e: PointerEvent) => { if (e.pointerId === pointer) guarded(finish)(false,e); };
    const cancelPointer = (e: PointerEvent) => { if (e.pointerId === pointer) guarded(finish)(true); };
    owner.cancel = () => finish(true).catch((error: Error) => note(error.message));
    handle.addEventListener("pointermove",move);
    handle.addEventListener("pointerup",up);
    handle.addEventListener("pointercancel",cancelPointer);
    handle.addEventListener("lostpointercapture",cancelPointer);
    handle.setPointerCapture(pointer);
  }
  function replaceTransformLiteral(style: string, delta: string) {
    // CSSOM decides validity and priority. Keep token offsets to edit the source
    // without serializing other declarations, comments, or the priority marker.
    const tokens = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|\s+|[^\s:;"'\\()[\]{}!/]+|[\s\S]/g;
    let start = 0, depth = 0, colon = false, first: number | undefined, last: number | undefined, beforePriority: number | undefined;
    let winner: { start: number; end?: number; value: string; priority: string } | undefined;
    function declaration(end: number) {
      if (first !== undefined) {
        const probe = document.createElement("div");
        probe.setAttribute("style",style.slice(start,end));
        const value = probe.style.transform, priority = probe.style.getPropertyPriority("transform");
        if (value && (priority || !winner?.priority)) {
          winner = {start:first,end:priority ? beforePriority : last,value,priority};
        }
      }
      start = end+1; colon = false; first = last = beforePriority = undefined;
    }
    for (const token of style.matchAll(tokens)) {
      const part = token[0];
      if (part.startsWith("/*") || /^\s/.test(part)) continue;
      if (!depth && part === ";") { declaration(token.index!); continue; }
      if (!colon && part === ":") colon = true;
      else if (colon) {
        first ??= token.index;
        if (!depth && part === "!") beforePriority = last;
        last = token.index!+part.length;
      }
      if (["(","[","{"].includes(part)) depth++;
      if ([")","]","}"].includes(part) && depth) depth--;
    }
    declaration(style.length);
    if (!winner) throw new Error("Editable transform declaration unavailable");
    const replace = /^(none|initial|inherit|unset|revert|revert-layer)$/i.test(winner.value);
    return style.slice(0,replace ? winner.start : winner.end)+(replace ? "" : " ")+delta+style.slice(winner.end);
  }

  function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string | null, cls?: string) {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  }
  function button(label: string, action: () => unknown, selected?: boolean) {
    const el = node("button",label,"ln-btn"+(selected ? " is-active" : ""));
    el.type = "button"; el.addEventListener("click",guarded(action));
    return el;
  }
  function row(parent: HTMLElement, label: string, input: HTMLElement) {
    const el = node("label",null,"ln-row");
    el.append(node("span",label),input); parent.append(el);
  }
  function choices(parent: HTMLElement, label: string, items: [string | number, string][], value: unknown, change: (value: string) => void) {
    const el = node("select");
    for (const [key,text] of items) {
      const option = node("option",text); option.value=key as string; el.append(option);
    }
    el.value=value as string; el.addEventListener("change",guarded(() => change(el.value)));
    row(parent,label,el);
    return el;
  }
  // The field takes values shaped like the source, not like an old draft value.
  function editInput(parent: HTMLElement, label: string, value: unknown, save: (value: unknown) => void, like: unknown = value) {
    const input = node("input");
    input.type = typeof like === "number" ? "number" : "text";
    if (input.type === "number") input.step = "any";
    input.value = (Array.isArray(value) ? JSON.stringify(value) : value ?? "") as string;
    input.addEventListener("change",guarded(() => {
      const next = Array.isArray(like) ? numbers(input.value,like.length) : input.type === "number" ? input.valueAsNumber : input.value;
      if (typeof next === "number" && !Number.isFinite(next)) throw new Error("Enter a finite number");
      return save(next);
    }));
    row(parent,label,input);
    return input;
  }
  function numbers(text: string, length: number) {
    let value: unknown;
    try { value = JSON.parse(text); } catch {}
    if (!Array.isArray(value) || value.length !== length || !value.every(Number.isFinite)) throw new Error("Enter "+length+" numbers in brackets");
    return value as number[];
  }
  function plot(parent: HTMLElement, label: string, values: number[]) {
    const canvas = node("canvas"); canvas.width=440; canvas.height=96;
    canvas.setAttribute("aria-label",label); canvas.setAttribute("role","img");
    const ctx = canvas.getContext("2d");
    if (ctx) {
      const lo=Math.min(0,...values), hi=Math.max(1,...values);
      ctx.strokeStyle="#ffb86c"; ctx.lineWidth=2; ctx.beginPath();
      values.forEach((v,i) => ctx[i ? "lineTo" : "moveTo"](i*canvas.width/(values.length-1),3+(hi-v)/(hi-lo)*(canvas.height-6)));
      ctx.stroke();
    }
    parent.append(canvas);
  }
  function signalControls(parent: HTMLElement, p: MotionPreview, s: MotionSignal) {
    const edit = (field: string,v: unknown) => stage(p,motionEdit(p,s.id,field,v));
    const num = (field: keyof MotionSignal,label: string,defaultValue=0) => editInput(parent,label || field,s[field] ?? defaultValue,v => edit(field,v));
    if (s.kind === "spring") {
      for (const [field,label,def] of [["from","Initial value",0],["to","Target",1],["mass","Mass",1],
        ["stiffness","Stiffness",100],["damping","Damping",10],["velocity","Initial velocity",0]] as [keyof MotionSignal, string, number][]) num(field,label,def);
      const state = {x:(s.from || 0) as number,v:s.velocity || 0};
      const values=[state.x];
      for (let i=0;i<480;i++) { springStep(s,state,(s.to || 0) as number,false); values.push(state.x); }
      plot(parent,"Spring step response over two seconds",values);
    }
    if (s.kind === "tween") { num("from","Start"); num("to","End"); num("duration","Duration (s)",1); }
    if (s.kind === "scroll") {
      choices(parent,"Axis",[["x","Horizontal"],["y","Vertical"]],s.source?.axis || "y",v=>edit("axis",v));
      editInput(parent,"Scroll container",s.source?.selector || "",v=>edit("selector",v));
      const input = node("input"); input.type="range"; input.min=0 as unknown as string; input.max=1 as unknown as string; input.step=.001 as unknown as string;
      input.value = inputAt(p,s.id,p.d.playheadMs/1000) as unknown as string;
      input.addEventListener("input",() => { recordInput(p,s.id,Number(input.value)); sample(p,p.d.playheadMs); });
      row(parent,"Source progress (0…1)",input);
    }
    if (s.kind === "map") { num("from","Input minimum"); num("to","Input maximum",1); }
    if (["map","clamp"].includes(s.kind)) { num("min","Output minimum"); num("max","Output maximum",1); }
    if (s.kind === "tween" || s.ease) bezierControls(parent,"Ease",s.ease,v=>edit("ease",v));
    if (s.frames?.length) {
      const index = clamp(p.frameIndex || 0,0,s.frames!.length-1), frame = s.frames![index];
      choices(parent,"Key",s.frames!.map((k,i)=>[i,String(i+1)+" · "+k.at]),index,v=>{p.frameIndex=Number(v);render();});
      editInput(parent,"Key time (input units)",frame.at,v=>{
        if ((v as number) <= (s.frames![index-1]?.at ?? -Infinity) || (v as number) >= (s.frames![index+1]?.at ?? Infinity)) throw new Error("Keep key times in increasing order");
        edit("frames["+index+"].at",v);
      });
      editInput(parent,"Key value",frame.value,v=>edit("frames["+index+"].value",v),signal(p.entry.program,s.id)?.frames?.[0]?.value ?? frame.value);
      bezierControls(parent,"Outgoing ease",frame.ease,v=>edit("frames["+index+"].ease",v));
    }
    const recipe = p.entry.origins.stagger?.find(o=>o.signalId === s.id);
    if (recipe) {
      const meta = p.entry.metadata.get(siteKey(s.id,recipe));
      if (meta?.trackIndex == null) { parent.append(node("p","Stagger target index unavailable")); return; }
      const fieldValue = (k: string,def: unknown) => {
        const field="stagger."+k, value=slotEdits(p).find(e=>e.line===recipe.line && e.column===recipe.column && e.file===recipe.file && e.field===field)?.value ?? meta!.fields[field];
        return (value as typeof missing | undefined)?.missing || value==null ? def : value;
      };
      choices(parent,"Stagger from",["First","Last","Center","Index"].map((n,i)=>[i,n]),fieldValue("from",0),v=>edit("stagger.from",Number(v)));
      for (const [k,label,def] of [["fromIdx","Origin index",0],["delay","Delay (s)",0],["grid","Grid [columns, rows]",[0,0]]] as [string, string, unknown][]) {
        editInput(parent,label,fieldValue(k,def),v=>edit("stagger."+k,v),def);
      }
    }
  }
  function bezierControls(parent: HTMLElement, label: string, ease: unknown, save: (value: unknown) => void) {
    const args = (ease as MotionEase | undefined)?.kind === 4 ? (ease as MotionEase).args : [0,0,1,1];
    editInput(parent,label+" [x1, y1, x2, y2]",args,v=>{
      const [x1,y1,x2,y2] = v as number[];
      save({kind:4,args:[clamp(x1,0,1),y1,clamp(x2,0,1),y2]});
    },[0,0,1,1]);
    plot(parent,label,Array.from({length:65},(_,i)=>motion().ease(i/64,ease)));
  }
  function updateTime(ms: number) {
    const playback = controls?.querySelector("[data-motion-play]");
    if (playback) { const label=preview?.transport.state().paused ? "Play" : "Pause"; if (playback.textContent !== label) playback.textContent=label; }
    const slider = controls?.querySelector("[data-motion-seek]");
    if (slider) { (slider as unknown as HTMLInputElement).value=ms as unknown as string; slider.setAttribute("aria-valuetext",ms+" ms"); }
    const output = controls?.querySelector("output");
    if (output) output.textContent=Math.round(ms)+" ms";
  }
  function render() {
    if (!active || !controls) return;
    const body = node("div",null,"ln-sec");
    controls.replaceChildren(body);
    const p=preview, entries=[...programs.values()];
    if (!entries.length) { body.append(node("div","No motion programs mounted."),...strays); return; }
    choices(body,"Program",entries.map((e,i)=>[i,e.program.id+(entries.some(x=>x!==e && x.program.id===e.program.id) ? " · "+(i+1) : "")]),
      Math.max(0,entries.indexOf(p?.entry as MotionEntry)),v=>select(entries[Number(v)].record.root));
    body.append(...strays);
    if (!p?.values) return;
    const bar=node("div",null,"ln-toolbar");
    for (const s of slots) bar.append(button(s,()=>useSlot(s),s===p.d.active));
    bar.append(button("Save",commit),button("Discard slot",async()=>{
      p.d.slots[p.d.active].edits=[]; p.local[p.d.active]=[];
      freshen(p);
      await useSlot(p.d.active);
    }));
    const play = button("Play",() => {
      const state = p.transport.state();
      if (!state.paused) p.transport.pause();
      else { if (state.time >= state.duration) p.transport.seek(0); p.transport.play(); }
    });
    play.setAttribute("data-motion-play","");bar.append(play);
    body.append(bar);
    const range=node("input"); range.type="range";range.min=0 as unknown as string;range.max=p.transport.duration() as unknown as string;range.step="any";
    range.setAttribute("data-motion-seek",""); range.addEventListener("input",guarded(()=>seek(Number(range.value))));
    row(body,"Timeline",range);body.append(node("output"));updateTime(p.d.playheadMs);
    if (p.spec.signals.length) {
      const s=signal(p.spec,boundSignal) || p.spec.signals[0];
      choices(body,"Signal",p.spec.signals.map(s=>[s.id,s.id+" · "+s.kind]),s.id,v=>{boundSignal=v;p.frameIndex=0;render();});
      signalControls(body,p,s);
    }
    choices(body,"Gizmo",["Position","Rotation","Scale"].map((v,i)=>[v,["Translate","Rotate","Scale"][i]]),tool,v=>{tool=v;if(gizmo)showGizmo(p,gizmo.target);});
    choices(body,"Destination",["Node","Keyframe"].map(v=>[v,v]),destination,v=>{destination=v;});
    editInput(body,"Source file",sceneFile,v=>{sceneFile=v as string;});
    body.append(button("Pick target",()=>{pickMode=true;note("Pick a mesh or element in the motion scope.");}));
    if (p.stale) note("Stale source revision. Draft retained."+(p.local[p.d.active].length ? " Newer edits are a preview only." : ""));
    if (p.unfit) note(unfitNote(p));
    else if (status?.textContent?.startsWith(unfit)) note("");
  }

  function tab(open: boolean) {
    active = open; pickMode=false;
    panel?.classList.toggle("ln-motion-active",open);
    sceneTab?.setAttribute("aria-selected",String(!open));
    motionTab?.setAttribute("aria-selected",String(open));
    sceneTab?.classList.toggle("is-active",!open);
    motionTab?.classList.toggle("is-active",open);
    if (open) { render(); if (!preview) refreshPrograms(); }
    else dispose();
  }
  function attachPanel() {
    const next=document.getElementById("inspector-panel");
    if (!next || next===panel) return;
    panel=next;
    const bar=node("div",null,"ln-tabs ln-motion-tabs");
    sceneTab=button("Scene",()=>tab(false),true); motionTab=button("Motion",()=>tab(true));
    for (const el of [sceneTab,motionTab]) {el.className="ln-tab";el.setAttribute("role","tab");}
    bar.setAttribute("role","tablist");bar.append(sceneTab,motionTab);
    panel.insertBefore(bar,panel.querySelector(".ln-tabs"));
    controls=node("section",null,"ln-motion-controls");status=node("div",null,"ln-motion-status");
    status.setAttribute("role","status");panel.append(controls,status);
    tab(false);
    const observer=new MutationObserver(()=>{if (panel!.style.display==="none") tab(false);});
    observer.observe(panel!,{attributes:true,attributeFilter:["style"]});
    const style=node("style");
    style.textContent=[
      "#inspector-panel .ln-motion-controls,#inspector-panel .ln-motion-status{display:none}",
      "#inspector-panel.ln-motion-active>.ln-bodywrap,#inspector-panel.ln-motion-active>.ln-tabs:not(.ln-motion-tabs){display:none}",
      "#inspector-panel.ln-motion-active .ln-motion-controls,#inspector-panel.ln-motion-active .ln-motion-status{display:block}",
      ".ln-motion-controls{overflow:auto;min-height:0}.ln-motion-controls .ln-row{align-items:center;margin-block:5px}",
      ".ln-motion-controls input,.ln-motion-controls select{max-width:64%;min-width:0}.ln-motion-controls canvas{width:100%;height:48px}",
      ".ln-motion-controls output{display:block;text-align:right}.ln-motion-status{padding:0 12px 6px}",
      ".ln-motion-gizmo{position:fixed;inset:0;pointer-events:none;z-index:2147483000}",
      ".ln-motion-gizmo button,.ln-motion-gizmo i{position:absolute;transform:translate(-50%,-50%);border-radius:50%}",
      ".ln-motion-gizmo i{width:7px;height:7px;background:white;outline:1px solid black}",
      ".ln-motion-gizmo button{pointer-events:auto;touch-action:none;width:26px;height:26px;border:1px solid #212121;color:#161616;font:bold 13px sans-serif}",
      ".ln-motion-gizmo [data-axis=x]{background:#ff8983}.ln-motion-gizmo [data-axis=y]{background:#83e6a2}.ln-motion-gizmo [data-axis=z]{background:#84bcff}"
    ].join("\n");
    document.head.append(style);
  }
  function discover() {
    if (!inspector && window.__gosx_inspector) {
      inspector=window.__gosx_inspector;
      if (inspector.motion) { clearInterval(timer);return; }
      inspector.motion={listPrograms:()=>Array.from(programs,([root,e])=>({root,id:e.program.id})),select,seek,useSlot,commit,dispose};
      attachPanel();
      panelObserver=new MutationObserver(()=>{if (!panel || !panel.isConnected) attachPanel();});
      panelObserver.observe(document.body || document.documentElement,{childList:true,subtree:false});
    }
    if (!runtime && motion()?.registerProgramFeature) {
      runtime=motion();
      runtime!.registerProgramFeature!(register,()=>{});
    }
    if (runtime && inspector) clearInterval(timer);
  }
  document.addEventListener("keydown",e=>{
    if (e.key==="Escape") {pickMode=false;gizmo?.cancel?.();return;}
    if (active && inspector?.state.open && (e.metaKey || e.ctrlKey) && e.key.toLowerCase()==="s") {e.preventDefault();guarded(commit)();}
  },true);
  document.addEventListener("pointerdown",e=>{if (pickMode) pick(e).catch((err: Error) => note(err.message));},true);
  window.addEventListener("resize",()=>gizmo?.redraw());
  window.addEventListener("scroll",()=>gizmo?.redraw(),true);
  window.addEventListener("pagehide",()=>{tab(false);});
  document.addEventListener("gosx:navigate",()=>tab(false));
  timer=setInterval(discover,200);
  discover();
})();
