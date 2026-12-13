// An opt-in manifest engine may wait for disclosure or visibility without
// adding the observer machinery to every engine and video page.
function installDeferredEngines() {
  type DeferredEntry = { id: string; mountId?: string; deferUntil?: string; component?: string };
  type ResolveMountFn = (entry: DeferredEntry) => Element | null;
  type MountFn = (entry: DeferredEntry) => Promise<void> | void | null;
  type EnsureFeatureFn = (feature: string) => Promise<unknown>;
  type DeferredHelper = {
    start: (entry: DeferredEntry, mount: MountFn, resolveMount: ResolveMountFn, ensureFeature: EnsureFeatureFn, attempt?: number) => Promise<void | null> | void | null;
    clear: () => void;
    has: (id: string) => boolean;
  };
  type EngineIssue = { scope?: string; type?: string; source?: string; ref?: string };
  type DeferredWindow = Window & {
    __gosx: {
      deferredEngines?: DeferredHelper;
      reportIssue?: (issue: { scope: string; type: string; component?: string; source: string; ref: string; message: string; fallback: string }) => void;
      clearIssues?: (predicate: (issue: EngineIssue) => boolean) => void;
    };
  };
  const deferredWindow = window as unknown as DeferredWindow;
  // Deferred mounts listen to every disclosure ancestor, including nested ones.
  // The server fallback remains usable until all of them are open.
  if (deferredWindow.__gosx.deferredEngines) return deferredWindow.__gosx.deferredEngines;
  const deferredEngineMounts = new Map<string, () => void>();
  const sceneLoads = new Map<string, number>();
  let visibleMounts = new WeakSet<Element>();
  let generation = 0;
  function clearDeferredEngineMounts() {
    generation++;
    sceneLoads.clear();
    visibleMounts = new WeakSet<Element>();
    for (const cancel of deferredEngineMounts.values()) cancel();
    deferredEngineMounts.clear();
  }
  function deferEngineUntilOpen(entry: DeferredEntry, resume: () => void, resolveEngineMount: ResolveMountFn): boolean {
    const mount = resolveEngineMount(entry);
    if (!mount) return false;
    const details = disclosureAncestors(mount);
    if (!details.some(node => !node.open)) return false;
    const id = String(entry.id || "");
    let observer: MutationObserver | null = null;
    let detached = false;
    const cancel = function() {
      if (observer) observer.disconnect();
      for (const node of details) node.removeEventListener("toggle", onToggle);
      if (deferredEngineMounts.get(id) === cancel) deferredEngineMounts.delete(id);
    };
    const onToggle = function() {
      if (document.getElementById(entry.mountId || entry.id) !== mount) return;
      for (let node = mount.parentElement; node; node = node.parentElement) {
        if (String(node.tagName || "").toLowerCase() === "details" && !(node as HTMLDetailsElement).open) return;
      }
      cancel();
      resume();
    };
    for (const node of details) node.addEventListener("toggle", onToggle);
    if (typeof MutationObserver === "function" && document.documentElement) {
      observer = new MutationObserver(function() {
        const replacement = document.getElementById(entry.mountId || entry.id);
        if (!replacement) {
          for (const node of details) node.removeEventListener("toggle", onToggle);
          detached = true;
          return;
        }
        const currentDetails = disclosureAncestors(replacement);
        if (replacement === mount && !detached && currentDetails.length === details.length &&
            currentDetails.every((node, index) => node === details[index])) return;
        cancel();
        resume();
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    }
    deferredEngineMounts.set(id, cancel);
    return true;
  }

  function deferEngineUntilVisible(
    entry: DeferredEntry,
    resume: () => void,
    resolveEngineMount: ResolveMountFn,
  ): boolean {
    if (entry.deferUntil !== "visible" || typeof IntersectionObserver !== "function") return false;
    const mount = resolveEngineMount(entry);
    if (!mount || visibleMounts.has(mount)) return false;
    const id = String(entry.id || "");
    let active = true;
    const observer = new IntersectionObserver(function(entries) {
      if (!active || document.getElementById(entry.mountId || entry.id || "") !== mount) return;
      if (!entries.some(record => record.target === mount && record.isIntersecting)) return;
      visibleMounts.add(mount);
      cancel();
      resume();
    }, { rootMargin: "100% 0px" });
    const cancel = function() {
      active = false;
      observer.disconnect();
      if (deferredEngineMounts.get(id) === cancel) deferredEngineMounts.delete(id);
    };
    deferredEngineMounts.get(id)?.();
    deferredEngineMounts.set(id, cancel);
    observer.observe(mount);
    return true;
  }

  // A failed network request can retry on the next user gesture. A chunk
  // that already executed requires a page reload.
  function retryOnReopen(entry: DeferredEntry, attempt: number, retry: () => void): void {
    const id = String(entry.id || "");
    const mount = document.getElementById(entry.mountId || entry.id);
    if (!mount) return;
    const details = disclosureAncestors(mount);
    if (details.length === 0) {
      if (attempt > 0) return;
      const timer = setTimeout(function() { cancel(); retry(); }, 500);
      const cancel = function() { clearTimeout(timer); deferredEngineMounts.delete(id); };
      deferredEngineMounts.set(id, cancel);
      return;
    }
    const cancel = function() {
      document.removeEventListener("toggle", onToggle, true);
      deferredEngineMounts.delete(id);
    };
    const onToggle = function(event: Event): void {
      const ancestors = disclosureAncestors(document.getElementById(entry.mountId || entry.id));
      if (!ancestors.includes(event.target as unknown as HTMLDetailsElement) || ancestors.some(node => !node.open)) return;
      cancel();
      retry();
    };
    document.addEventListener("toggle", onToggle, true);
    deferredEngineMounts.set(id, cancel);
  }

  function disclosureAncestors(mount: Element | null): HTMLDetailsElement[] {
    const details: HTMLDetailsElement[] = [];
    for (let node = mount && mount.parentElement; node; node = node.parentElement) {
      if (String(node.tagName || "").toLowerCase() === "details") details.push(node as HTMLDetailsElement);
    }
    return details;
  }

  function start(entry: DeferredEntry, mount: MountFn, resolveMount: ResolveMountFn, ensureFeature: EnsureFeatureFn, attempt: number = 0): Promise<void | null> | void | null {
    const id = String(entry.id || "");
    const epoch = generation;
    const resume = function(nextAttempt: number): void {
      if (epoch !== generation) return;
      const pending = start(entry, mount, resolveMount, ensureFeature, nextAttempt);
      if (pending) pending.catch((error: unknown) => console.error("[gosx] deferred engine mount failed:", error));
    };
    const defer = () => deferEngineUntilOpen(entry, () => resume(attempt), resolveMount) ||
      deferEngineUntilVisible(entry, () => resume(attempt), resolveMount);
    if (defer()) return null;
    if (entry.component !== "GoSXScene3D" || !ensureFeature) return mount(entry);
    if (sceneLoads.has(id)) return null;
    sceneLoads.set(id, epoch);
    return loadScene();

    async function loadScene() {
      try {
        await ensureFeature("scene3d");
      } catch (error) {
        if (epoch !== generation) return;
        const reason = String((error as { message?: unknown } | null | undefined)?.message || error);
        const executed = reason.includes("ran but did not signal readiness");
        deferredWindow.__gosx?.reportIssue?.({scope: "engine", type: "feature", component: entry.component,
          source: id, ref: "scene3d", message: "Scene3D feature unavailable: " + reason + (executed ? "; reload the page to retry" : ""), fallback: "server"});
        if (!executed) retryOnReopen(entry, attempt, () => resume(attempt + 1));
        return;
      } finally {
        if (sceneLoads.get(id) === epoch) sceneLoads.delete(id);
      }
      if (epoch !== generation) return;
      deferredWindow.__gosx?.clearIssues?.((issue: EngineIssue) => issue.scope === "engine" && issue.type === "feature" && issue.source === id && issue.ref === "scene3d");
      // The user can close or replace the disclosure while the chunk downloads.
      if (!defer()) return mount(entry);
    }
  }

  const helper: DeferredHelper = {start, clear: clearDeferredEngineMounts, has: (id: string) => deferredEngineMounts.has(id) || sceneLoads.has(id)};
  deferredWindow.__gosx.deferredEngines = helper;
  return helper;
}
