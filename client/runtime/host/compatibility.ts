// @ts-check
// GoSX browser host: the single compatibility adapter for ambient browser names.
//
// Host modules communicate through window.__gosx.host. Legacy ambient names
// exist only for Go/WASM and pre-facade browser consumers, and every one has an
// owner plus an explicit removal checkpoint.

interface GoSXHostCompatibilityEntry {
  name: string;
  owner: string;
  removeAfter: string;
}

interface GoSXRuntimeNamespace {
  support?: object;
  mailbox?: object;
  loader?: object;
  abi?: object;
}

interface GoSXHostScriptCreateOptions {
  policy?: boolean;
  async?: boolean;
  attributes?: Record<string, string>;
  role?: string;
  integrity?: string;
  src?: string;
  nonce?: (script: HTMLScriptElement) => void;
}

interface GoSXHostScriptLoadOptions extends GoSXHostScriptCreateOptions {
  existing?: HTMLScriptElement | null;
  parent?: Node | null;
  ready?: (script: HTMLScriptElement) => unknown;
  failure?: (error: string | Event) => unknown;
  resolveOnError?: boolean;
  removeOnError?: boolean;
  timeoutMS?: number;
  timeoutError?: () => unknown;
}

interface GoSXHostScriptApi {
  create(options?: GoSXHostScriptCreateOptions): HTMLScriptElement;
  load(options: GoSXHostScriptLoadOptions): Promise<unknown>;
}

interface GoSXHostDomNamespace {
  replace(...args: unknown[]): unknown;
  replaceFragment(...args: unknown[]): unknown;
  reconcile(...args: unknown[]): unknown;
}

interface GoSXHostRegionsNamespace {
  mount(...args: unknown[]): unknown;
  dispose(...args: unknown[]): unknown;
}

interface GoSXHostSurfacesNamespace {
  mount(...args: unknown[]): unknown;
  dispose(...args: unknown[]): unknown;
}

interface GoSXHostLifecycleNamespace {
  bootstrapPage(...args: unknown[]): unknown;
  disposePage(...args: unknown[]): unknown;
}

interface GoSXHostAttributesNamespace {
  isReservedDispatchName(name: string): boolean;
}

interface GoSXHostCompatibilityApi {
  metadata: Map<string, GoSXHostCompatibilityEntry>;
  install(name: string, value: unknown): unknown;
  read(name: string): unknown;
  clear(name: string): void;
  forward(name: string, args?: ArrayLike<unknown> | null): unknown;
}

interface GoSXHostNamespace {
  compatibility?: GoSXHostCompatibilityApi;
  patch?: object;
  requests?: object;
  scripts?: GoSXHostScriptApi;
  attributes?: GoSXHostAttributesNamespace;
  dom?: GoSXHostDomNamespace;
  regions?: GoSXHostRegionsNamespace;
  surfaces?: GoSXHostSurfacesNamespace;
  lifecycle?: GoSXHostLifecycleNamespace;
}

interface GoSXBrowserNamespace {
  host?: GoSXHostNamespace;
  runtime?: GoSXRuntimeNamespace;
  reportIssue?: Function;
}

type GoSXAmbientWindow = Window & Record<string, unknown> & { __gosx?: GoSXBrowserNamespace };

(function() {
  "use strict";

  const ambientWindow = window as unknown as GoSXAmbientWindow;
  var gosxHostNamespace: GoSXBrowserNamespace = ambientWindow.__gosx || (ambientWindow.__gosx = {} as any);
  gosxHostNamespace.runtime ||= {};
  var gosxHost: GoSXHostNamespace = gosxHostNamespace.host || (gosxHostNamespace.host = {});
  // host-compat precedes both navigation-managed and every bootstrap entry.
  // Keep the DOM factory here: navigation can fetch chunks before Scene3D runs.
  gosxHost.scripts ||= {
    create(options: GoSXHostScriptCreateOptions = {}): HTMLScriptElement {
      const script = document.createElement("script");
      if (options.policy !== false) {
        script.type = "text/javascript";
        script.crossOrigin = "anonymous";
        script.referrerPolicy = "no-referrer";
        script.setAttribute("type", "text/javascript");
        script.setAttribute("crossorigin", "anonymous");
        script.setAttribute("referrerpolicy", "no-referrer");
      }
      if (options.async !== undefined) script.async = options.async;
      for (const [name, value] of Object.entries(options.attributes || {})) script.setAttribute(name, value);
      if (options.role) script.setAttribute("data-gosx-script", options.role);
      if (options.integrity) script.setAttribute("integrity", options.integrity);
      if (options.src) {
        script.src = options.src;
        script.setAttribute("src", options.src);
      }
      options.nonce?.(script);
      return script;
    },
    load(options: GoSXHostScriptLoadOptions): Promise<unknown> {
      return new Promise(function(resolve, reject) {
        const script = options.existing || gosxHost.scripts!.create(options);
        let timeout: ReturnType<typeof setTimeout> | undefined;
        function cleanup() {
          if (timeout !== undefined) clearTimeout(timeout);
          script.onload = script.onerror = null;
        }
        function fail(error: unknown) {
          cleanup();
          if (options.removeOnError !== false) script.parentNode?.removeChild(script);
          reject(error);
        }
        script.onload = function() {
          try {
            const value = options.ready?.(script);
            cleanup();
            resolve(value);
          } catch (error) { fail(error); }
        };
        script.onerror = function(error: string | Event) {
          const value = options.failure ? options.failure(error) : error;
          if (options.resolveOnError) { cleanup(); resolve(value); }
          else fail(value);
        };
        if (options.timeoutMS) timeout = setTimeout(function() { fail(options.timeoutError ? options.timeoutError() : new Error("timed out loading " + script.src)); }, options.timeoutMS);
        try {
          if (!options.existing) ("parent" in options ? options.parent! : document.head || document.documentElement).appendChild(script);
        } catch (error) { fail(error); }
      });
    },
  };
  if (gosxHost.compatibility) return;

  /** @type {GoSXHostCompatibilityEntry[]} */
  var GOSX_HOST_COMPATIBILITY_ALLOWLIST = [
    { name: "__gosx_apply_patches", owner: "host/patch", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_apply_scene_command_scripts", owner: "host/regions", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_bootstrap_page", owner: "host/lifecycle", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_current_event", owner: "host/events", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_current_handler", owner: "host/events", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_declarative_actions", owner: "host/actions", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_declarative_regions", owner: "host/regions", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_disconnect_hub", owner: "host/hubs", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_dispose_compute_island", owner: "host/islands", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_dispose_controller", owner: "host/controllers", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_dispose_declarative_regions", owner: "host/regions", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_dispose_engine", owner: "host/engines", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_dispose_island", owner: "host/islands", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_dispose_page", owner: "host/lifecycle", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_dispose_runtime_content", owner: "host/dom", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_dispose_runtime_surfaces", owner: "host/facade", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_engine_frame", owner: "host/engines", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_loaded_scripts", owner: "host/navigation", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_mount_declarative_regions", owner: "host/regions", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_mount_runtime_content", owner: "host/dom", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_mount_runtime_surfaces", owner: "host/facade", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_mount_stream_templates", owner: "host/stream", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_page_cache", owner: "host/navigation", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_page_nav", owner: "host/navigation", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_reconcile_runtime_content", owner: "host/dom", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_register_runtime_surface", owner: "host/facade", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_relay_configure", owner: "host/relay", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_relay_enabled", owner: "host/relay", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_relay_flush_inbound", owner: "host/relay", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_relay_register_peer", owner: "host/relay", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_relay_send", owner: "host/relay", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_replace_runtime_content", owner: "host/dom", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_replace_runtime_fragment", owner: "host/dom", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_reusable_engines", owner: "host/lifecycle", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_runtime_dom", owner: "host/dom", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_runtime_surface_factories", owner: "host/facade", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_runtime_surfaces", owner: "host/facade", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_stream_templates", owner: "host/stream", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_stripe", owner: "host/stripe", removeAfter: "Stack 07 compatibility audit" },
    { name: "__gosx_submit_action", owner: "host/navigation", removeAfter: "Stack 07 compatibility audit" },
  ];

  var gosxHostCompatibilityMetadata = new Map(
    GOSX_HOST_COMPATIBILITY_ALLOWLIST.map(function(entry) { return [entry.name, entry]; })
  );

  var gosxHostCompatibility: GoSXHostCompatibilityApi = {
    metadata: gosxHostCompatibilityMetadata,
    install(name: string, value: unknown): unknown {
      if (!gosxHostCompatibilityMetadata.has(name)) {
        throw new Error("[gosx] unowned ambient compatibility name: " + name);
      }
      ambientWindow[name] = value;
      return value;
    },
    read(name: string): unknown {
      if (!gosxHostCompatibilityMetadata.has(name)) {
        throw new Error("[gosx] unowned ambient compatibility read: " + name);
      }
      return ambientWindow[name];
    },
    clear(name: string): void {
      if (!gosxHostCompatibilityMetadata.has(name)) {
        throw new Error("[gosx] unowned ambient compatibility clear: " + name);
      }
      try {
        delete ambientWindow[name];
      } catch (_) {
        ambientWindow[name] = undefined;
      }
    },
    forward(name: string, args?: ArrayLike<unknown> | null): unknown {
      const fn = this.read(name);
      if (typeof fn === "function") return fn.apply(window, args || []);
      return undefined;
    },
  };
  gosxHost.compatibility = gosxHostCompatibility;

  // During the stacked migration, navigation.ts is already served from its
  // typed authority while the generated bootstrap remains at the last release.
  // These typed facade shims resolve the legacy implementation at call time, so
  // either load order preserves current-main behavior without letting production
  // internals call ambient names directly.
  gosxHost.dom = gosxHost.dom || {
    replace: function() {
      const fn = gosxHostCompatibility.read("__gosx_replace_runtime_content");
      return typeof fn === "function" ? fn.apply(window, arguments) : false;
    },
    replaceFragment: function() {
      const fn = gosxHostCompatibility.read("__gosx_replace_runtime_fragment");
      return typeof fn === "function" ? fn.apply(window, arguments) : false;
    },
    reconcile: function() {
      const fn = gosxHostCompatibility.read("__gosx_reconcile_runtime_content");
      return typeof fn === "function" ? fn.apply(window, arguments) : false;
    },
  };
  gosxHost.regions = gosxHost.regions || {
    mount: function() { return gosxHostCompatibility.forward("__gosx_mount_declarative_regions", arguments); },
    dispose: function() { return gosxHostCompatibility.forward("__gosx_dispose_declarative_regions", arguments); },
  };
  gosxHost.surfaces = gosxHost.surfaces || {
    mount: function() { return gosxHostCompatibility.forward("__gosx_mount_runtime_surfaces", arguments); },
    dispose: function() { return gosxHostCompatibility.forward("__gosx_dispose_runtime_surfaces", arguments); },
  };
  gosxHost.lifecycle = gosxHost.lifecycle || {
    bootstrapPage: function() { return gosxHostCompatibility.forward("__gosx_bootstrap_page", arguments); },
    disposePage: function() { return gosxHostCompatibility.forward("__gosx_dispose_page", arguments); },
  };

  // Shared by every independently loaded host module. Attribute data cannot own
  // dispatch metadata; framework event bindings use dedicated patch operations.
  gosxHost.attributes = gosxHost.attributes || {
    isReservedDispatchName: function(name) {
      var lower = String(name).replace(/[A-Z]/g, c => c.toLowerCase());
      return /^data-gosx-(handler$|path$|on-)/.test(lower);
    }
  };
})();
