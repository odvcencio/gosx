interface Window { __gosxBootWatchdog?: boolean; }
interface BootRoot extends HTMLElement { __gosxBoot?: boolean; }

(() => {
  "use strict";
  if (window.__gosxBootWatchdog) return;
  window.__gosxBootWatchdog = true;

  const storeKey = 'gosx-boot:' + location.pathname + location.search;
  const store = {
    get() { try { return sessionStorage.getItem(storeKey); } catch (e) { return null; } },
    set() { try { sessionStorage.setItem(storeKey, 'retried'); return true; } catch (e) { return false; } },
    del() { try { sessionStorage.removeItem(storeKey); } catch (e) {} },
  };

  let root: BootRoot | null = null;
  let remaining = 12000, began = 0, timer = 0, reloadTimer = 0, confirmTimer = 0;
  let awaiting = false, stopped = false;
  let statusAttr = 'data-boot';
  let manual = false;
  // Draft evidence is a single sticky flag: set only by an input,
  // beforeinput or change event on a matching field (see onDraftEvent),
  // and cleared only when the data-boot-draft-reset value changes.
  let draftSeen = false;
  let lastDraftSel: string | undefined;
  let lastReset: string | undefined;
  let everAttached = false;
  let watchUntil = 0;
  let confirmEl: HTMLElement | null = null;
  let confirmNormal = '', confirmTextSaved = '';
  let mo: MutationObserver | null = null;
  let docMo: MutationObserver | null = null;

  const rootDataset = () => root?.dataset;
  const option = (value: string | undefined) => {
    const sel = value?.trim();
    return sel ? sel : undefined;
  };
  const docMatch = (sel: string | undefined): Element | null => {
    if (!sel || !root) return null;
    try { return document.querySelector(sel); } catch (e) { return null; }
  };
  const rootQuery = (sel: string): Element | null => {
    if (!root) return null;
    try { return root.querySelector(sel); } catch (e) { return null; }
  };
  const status = () => (root ? root.getAttribute(statusAttr) : null);
  const readySel = () => option(rootDataset()?.bootReadySelector);
  const errorSel = () => option(rootDataset()?.bootErrorSelector);
  const readyNow = () => !!root && (status() === 'ready' || !!docMatch(readySel()));
  const errorNow = () => !!docMatch(errorSel());

  const titleSel = () => option(rootDataset()?.bootTitleSelector) || '[data-boot-title]';
  const copySel = () => option(rootDataset()?.bootCopySelector) || '[data-boot-copy]';
  const retrySel = () => option(rootDataset()?.bootRetrySelector) || '[data-boot-retry]';
  // The draft selector is remembered across root replacements (and the
  // gap while no root is attached) so the document-level draft listener
  // keeps matching fields with the last root's selector.
  const draftSel = (): string | undefined => {
    if (!root) return lastDraftSel;
    const sel = option(rootDataset()?.bootDraftSelector);
    if (sel) lastDraftSel = sel;
    return sel;
  };
  const busySel = () => option(rootDataset()?.bootBusySelector);
  const blockedSel = () => option(rootDataset()?.bootBlockedSelector);

  const label = (state: string, kind: string): string | undefined => {
    const ds = rootDataset();
    if (!ds) return undefined;
    const key = 'boot' + state[0].toUpperCase() + state.slice(1) + kind;
    const value = ds[key];
    if (value) return value;
    // Manual recovery falls back to the failed labels when it has none of its own.
    return state === 'manual' ? ds['bootFailed' + kind] : undefined;
  };
  const text = (sel: string, value: string | undefined) => {
    const el = rootQuery(sel);
    if (el && value && el.textContent !== value) el.textContent = value;
  };
  const show = (state: string) => {
    if (!root || (status() === 'ready' && !errorNow())) return;
    if (status() !== state) root.setAttribute(statusAttr, state);
    text(titleSel(), label(state, 'Title'));
    text(copySel(), label(state, 'Copy'));
  };

  const draftField = (target: EventTarget | null): Element | null => {
    const sel = draftSel();
    if (!sel || !target || typeof (target as Element).closest !== 'function') return null;
    try { return (target as Element).closest(sel); } catch (e) { return null; }
  };
  const busyElement = (el: Element): boolean =>
    el.getAttribute('aria-busy') === 'true' ||
    el.getAttribute('data-busy') === 'true' ||
    (el.hasAttribute('data-boot-busy') && el.getAttribute('data-boot-busy') !== 'false');
  const busy = () => {
    const sel = busySel();
    if (!sel) return false;
    let els: NodeListOf<Element>;
    try { els = document.querySelectorAll(sel); } catch (e) { return false; }
    let found = false;
    els.forEach((el) => { if (busyElement(el)) found = true; });
    return found;
  };
  // What blocks an automatic reload. A manual retry click is never
  // blocked by busy or blocked elements; the draft flag turns that
  // click into a confirm step instead (see onClick).
  const autoBlocked = () => draftSeen || busy() || !!docMatch(blockedSel());

  const retryElement = (): HTMLElement | null => rootQuery(retrySel()) as HTMLElement | null;
  const confirmTextFor = (el: HTMLElement): string =>
    el.getAttribute('data-boot-retry-confirm') ||
    rootDataset()?.bootRetryConfirm ||
    'Reloading discards typed text — click again to reload';
  const endConfirm = (restore: boolean) => {
    clearTimeout(confirmTimer); confirmTimer = 0;
    if (confirmEl) {
      if (restore && confirmEl.textContent === confirmTextSaved) confirmEl.textContent = confirmNormal;
      confirmEl = null; confirmTextSaved = ''; confirmNormal = '';
    }
  };
  // The host says it saved the draft by changing the
  // data-boot-draft-reset value. That change is the only thing that
  // clears the flag; the last value is remembered across replacements.
  const applyResetToken = (token: string | undefined) => {
    if (token === lastReset) return;
    lastReset = token;
    draftSeen = false;
    endConfirm(true);
  };
  const refreshChrome = () => {
    if (!root) return;
    const want = autoBlocked();
    const retry = retryElement();
    if (retry) {
      // The retry control is never disabled: a page that fails or waits
      // for a manual retry always offers an enabled way out.
      if (confirmEl !== retry) {
        const retryLabel = rootDataset()?.bootRetryLabel;
        if (retryLabel && retry.textContent !== retryLabel) retry.textContent = retryLabel;
      }
      const control = retry as unknown as { disabled?: boolean };
      if (control.disabled !== false) control.disabled = false;
    }
    // Watch the document while an automatic reload is blocked (a busy
    // or blocked element can clear outside the root, where the root
    // observer never fires) and for as long as the page is awaiting a
    // retry: the ready and error selectors are matched document-wide,
    // so a match outside the root must still be seen after expiry.
    if ((want || awaiting) && !docMo && !stopped) {
      docMo = new MutationObserver(() => {
        if (stopped || !root) return;
        if (!root.isConnected) { detach(); return; }
        if (awaiting) check(); else refreshChrome();
      });
      try { docMo.observe(document.documentElement, { attributes: true, childList: true, subtree: true }); }
      catch (e) { docMo = null; }
    } else if (!want && !awaiting && docMo) {
      docMo.disconnect(); docMo = null;
    }
  };

  const clearTimers = () => {
    clearTimeout(timer); clearTimeout(reloadTimer); clearTimeout(confirmTimer);
    timer = 0; reloadTimer = 0; confirmTimer = 0; began = 0;
    confirmEl = null; confirmTextSaved = ''; confirmNormal = '';
  };
  function detach() {
    clearTimers();
    document.removeEventListener('visibilitychange', onVisible);
    // The document-level draft listeners stay registered across a
    // detach, so edits made while no root is attached (or after a
    // root replacement) still set the flag. They are removed in stop().
    if (mo) { mo.disconnect(); mo = null; }
    if (docMo) { docMo.disconnect(); docMo = null; }
    if (root) {
      // A reinserted root is a fresh attachment, not a duplicate.
      root.__gosxBoot = false;
      root.removeEventListener('click', onClick);
    }
    root = null;
    // The flag and the last reset token deliberately survive detach:
    // attach() compares a replacement root's token with the last one
    // seen. While awaiting a retry, keep looking for a replacement
    // root for one more budget; otherwise the finder stops (see the
    // find observer below).
    watchUntil = awaiting ? Date.now() + (remaining || 12000) : 0;
    awaiting = false;
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    detach();
    find.disconnect();
    document.removeEventListener('input', onDraftEvent, true);
    document.removeEventListener('change', onDraftEvent, true);
    document.removeEventListener('beforeinput', onDraftEvent, true);
  }
  const schedule = () => {
    if (stopped || !root || awaiting || document.visibilityState === 'hidden') return;
    began = Date.now(); timer = setTimeout(recover, remaining);
  };
  function onVisible() {
    if (stopped || !root) return;
    if (document.visibilityState === 'hidden') {
      if (began) remaining = Math.max(0, remaining - (Date.now() - began));
      began = 0; clearTimeout(timer);
    } else { check(); schedule(); }
  }
  function onDraftEvent(event: Event) {
    if (stopped) return;
    // Nothing else sets the flag: no value comparison, no focus, no
    // mutation. Any such event whose target is a matching field (or
    // inside one) counts as typed draft evidence, wherever the field
    // is and whether or not a root is currently attached.
    if (!draftField(event.target)) return;
    draftSeen = true;
    if (root) refreshChrome();
  }
  function onClick(event: Event) {
    if (stopped || !root) return;
    const target = event.target as Element | null;
    if (!target || typeof target.closest !== 'function') return;
    let hit: Element | null = null;
    try { hit = target.closest(retrySel()); } catch (e) { return; }
    if (!hit) return;
    if (draftSeen) {
      if (confirmEl === hit) {
        endConfirm(false);
      } else {
        // First click while typed text may be lost: confirm in place
        // instead of reloading at once. A second click within 5s
        // reloads; after 5s the control returns to its normal text.
        endConfirm(true);
        const el = hit as HTMLElement;
        confirmEl = el;
        confirmNormal = el.textContent ?? '';
        confirmTextSaved = confirmTextFor(el);
        el.textContent = confirmTextSaved;
        confirmTimer = setTimeout(() => endConfirm(true), 5000);
        return;
      }
    }
    event.preventDefault();
    store.del();
    location.reload();
  }

  const markReadyAndStop = () => {
    if (root && status() !== 'ready') root.setAttribute(statusAttr, 'ready');
    store.del(); stop();
  };

  function check() {
    if (stopped || !root) return;
    if (!root.isConnected) { detach(); return; }
    applyResetToken(rootDataset()?.bootDraftReset);
    refreshChrome();
    if (errorNow()) {
      const already = awaiting && status() === 'failed';
      awaiting = true;
      clearTimeout(timer); began = 0;
      if (!already) show('failed');
      refreshChrome();
      return;
    }
    if (readyNow()) markReadyAndStop();
  }

  function recover() {
    if (stopped || !root || awaiting) return;
    if (!root.isConnected) { detach(); return; }
    if (errorNow()) {
      const already = awaiting && status() === 'failed';
      awaiting = true;
      if (!already) show('failed');
      refreshChrome(); return;
    }
    if (readyNow()) { markReadyAndStop(); return; }
    if (autoBlocked()) {
      // Never erase a typed draft or interrupt a busy operation with
      // an automatic reload. Wait for a click on the (enabled) retry
      // control; while the draft flag is set that click confirms.
      awaiting = true; show('failed'); refreshChrome(); return;
    }
    if (manual) {
      awaiting = true; show('manual'); refreshChrome(); return;
    }
    // The Go gate may already have used the automatic reload.
    if (store.get() !== 'retried' && store.set()) {
      show('recovering');
      clearTimeout(timer);
      reloadTimer = setTimeout(() => {
        reloadTimer = 0;
        if (stopped || !root || !root.isConnected) return;
        if (readyNow()) { markReadyAndStop(); return; }
        if (errorNow() || autoBlocked()) {
          awaiting = true; show('failed'); refreshChrome(); return;
        }
        location.reload();
      }, 250);
    } else {
      awaiting = true; show('failed'); refreshChrome();
    }
  }

  const attach = (): boolean => {
    const found = document.querySelector<BootRoot>('[data-boot-root]');
    if (!found) return false;
    if (root) {
      if (root === found || root.isConnected) return true;
      detach();
    }
    if (found.__gosxBoot) return true;
    root = found;
    found.__gosxBoot = true;
    remaining = Number(found.dataset.bootBudgetMs) || 12000;
    const wanted = found.dataset.bootStatusAttr?.trim().toLowerCase();
    statusAttr = wanted && /^[a-z][a-z0-9_-]*$/.test(wanted) ? wanted : 'data-boot';
    manual = found.dataset.bootRecovery === 'manual';
    const sel = option(found.dataset.bootDraftSelector);
    if (sel) lastDraftSel = sel;
    const token = found.dataset.bootDraftReset;
    if (!everAttached) {
      // The first root's token is the starting point, not a save signal.
      lastReset = token;
    } else {
      // A replacement root carrying a different token means the host
      // saved the draft while the old root was going away.
      applyResetToken(token);
    }
    everAttached = true;
    awaiting = false;
    watchUntil = 0;
    mo = new MutationObserver(check);
    mo.observe(root, { attributes: true, childList: true, subtree: true });
    root.addEventListener('click', onClick);
    document.addEventListener('visibilitychange', onVisible);
    check();
    if (!stopped) schedule();
    return true;
  };

  // The parser may deliver the root after this script, and the host may later
  // replace it; watch until the page is ready so a new root is attached too.
  const find = new MutationObserver(() => {
    if (stopped) { find.disconnect(); return; }
    if (root && !root.isConnected) {
      const wasAwaiting = awaiting;
      detach();
      // A replacement root in the same mutation batch is a fresh attach.
      if (attach()) return;
      // Removed while loading: stop, as before. Removed while awaiting a
      // retry: keep watching for a replacement, bounded by watchUntil.
      if (!wasAwaiting) stop();
      return;
    }
    if (!root) {
      if (everAttached && watchUntil && Date.now() > watchUntil) { stop(); return; }
      if (attach()) return;
      if (everAttached && !watchUntil) stop();
    }
  });
  // Draft evidence is captured on the document once, for the life of
  // the watchdog: it sees every matching field inside or outside the
  // root, before and after any root replacement, including while no
  // root is attached.
  document.addEventListener('input', onDraftEvent, true);
  document.addEventListener('change', onDraftEvent, true);
  document.addEventListener('beforeinput', onDraftEvent, true);
  attach();
  if (!stopped) find.observe(document.documentElement, { childList: true, subtree: true });
})();
