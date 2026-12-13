// @ts-check
// GoSX browser host: hub disposal.
// 30f — hub disconnect.
//
// Chunks: bootstrap.js, bootstrap-feature-hubs.js.
// Page bindings and transport connections have separate lifetimes.
  interface HubDisposalSocket {
    close(): void;
    onopen: unknown;
    onmessage: unknown;
    onclose: unknown;
    onerror: unknown;
  }

  interface HubDisposalRecordSet {
    delete(key: string): unknown;
    size: number;
  }

  interface HubDisposalHubRecord {
    identity: string;
    entry: { id: string };
    entries?: HubDisposalRecordSet | null;
    refCount: number;
    disposed?: boolean;
    suspended?: boolean;
    refreshTimer?: ReturnType<typeof setTimeout> | null;
    reconnectTimer?: ReturnType<typeof setTimeout> | null;
    refreshPreserveScroll?: unknown;
    refreshEvent?: unknown;
    refreshFetchEpoch?: unknown;
    inputController?: { dispose(): void } | null;
    outputUnsubscribers?: Array<() => void> | null;
    sceneCommandObservers?: Map<unknown, { disconnect(): void }>;
    pendingSceneCommands?: Map<unknown, unknown>;
    lastSceneCommandRevision?: Map<unknown, unknown>;
    socket?: HubDisposalSocket | null;
  }

  type HubDisposalWindow = Window & { __gosx?: { hubs?: Map<string, HubDisposalHubRecord> } };

  function releaseHubBindings(record: HubDisposalHubRecord): void {
    if (record.refreshTimer != null) {
      clearTimeout(record.refreshTimer);
      record.refreshTimer = null;
    }
    if (typeof stopHubRoundTrip === "function") stopHubRoundTrip(record as unknown as Parameters<typeof stopHubRoundTrip>[0]);
    record.refreshPreserveScroll = null;
    record.refreshEvent = null;
    record.refreshFetchEpoch = null;
    if (record.inputController && typeof record.inputController.dispose === "function") {
      record.inputController.dispose();
      record.inputController = null;
    }
    if (Array.isArray(record.outputUnsubscribers)) {
      record.outputUnsubscribers.forEach(function(fn) { try { fn(); } catch (_) {} });
      record.outputUnsubscribers = null;
    }
    if (record.sceneCommandObservers instanceof Map) {
      record.sceneCommandObservers.forEach(function(observer) {
        try { observer.disconnect(); } catch (_) {}
      });
      record.sceneCommandObservers.clear();
    }
    if (record.pendingSceneCommands instanceof Map) record.pendingSceneCommands.clear();
    if (record.lastSceneCommandRevision instanceof Map) record.lastSceneCommandRevision.clear();
  }

  function closeHubConnection(record: HubDisposalHubRecord): void {
    // Retire the record before close(): even synchronous or queued socket
    // callbacks must see that this was a deliberate disconnect.
    record.disposed = true;
    record.refCount = 0;
    const hubs = (window as HubDisposalWindow).__gosx!.hubs!;
    hubs.forEach(function(current, id) {
      if (current === record) hubs.delete(id);
    });
    if (record.identity && hubConnections.get(record.identity) === record) {
      hubConnections.delete(record.identity);
    }
    if (record.reconnectTimer != null) {
      clearTimeout(record.reconnectTimer);
      record.reconnectTimer = null;
    }
    releaseHubBindings(record);
    if (record.socket && typeof record.socket.close === "function") {
      record.socket.onopen = record.socket.onmessage = record.socket.onclose = record.socket.onerror = null;
      try {
        record.socket.close();
      } catch (e) {
        console.error(`[gosx] disconnect error for hub ${record.entry.id}:`, e);
      }
    }
  }

  function disconnectHub(hubID: string): void {
    const hubs = (window as HubDisposalWindow).__gosx!.hubs!;
    const record: HubDisposalHubRecord | any = hubs.get(hubID);
    if (!record) return;
    hubs.delete(hubID);
    if (record.entries) {
      record.entries.delete(hubID);
      record.refCount = record.entries.size;
      if (record.refCount > 0) {
        refreshHubBindings(record as unknown as Parameters<typeof refreshHubBindings>[0]);
        return;
      }
    }
    closeHubConnection(record);
  }

  function prepareHubPage(nextDoc: Document | null | undefined): void {
    let manifest = null;
    try {
      const el = nextDoc && nextDoc.getElementById("gosx-manifest");
      if (el) manifest = JSON.parse(el.textContent!);
    } catch (_) {}
    const wanted = new Set((manifest && manifest.hubs || []).filter(canConnectHub).map(hubIdentity));
    for (const record of Array.from(hubConnections.values()) as unknown as HubDisposalHubRecord[]) {
      if (!wanted.has(record.identity)) {
        closeHubConnection(record);
      } else {
        record.suspended = true;
        releaseHubBindings(record);
      }
    }
  }

  const gosxHostWithHubs = gosxHost as unknown as {
    hubs?: {
      disconnect: (hubID: string) => void;
      preparePage: (nextDoc: Document | null | undefined) => void;
    };
  };
  gosxHostWithHubs.hubs = Object.assign(gosxHostWithHubs.hubs || {}, { disconnect: disconnectHub, preparePage: prepareHubPage });
  gosxHostCompatibility.install("__gosx_disconnect_hub", disconnectHub);
