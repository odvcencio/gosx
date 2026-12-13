// GoSX Stripe managed surfaces.
// Stripe.js is loaded directly from js.stripe.com. GoSX owns only lifecycle,
// same-origin session transport, and redacted UX events around Stripe's secure
// iframe surfaces.
type StripeCallbackCleanup = () => void;

interface StripeElementEventLike {
  error?: unknown;
  complete?: boolean;
  empty?: boolean;
  [key: string]: unknown;
}

interface StripeElementLike {
  mount: (target: Element) => unknown;
  destroy?: () => unknown;
  unmount?: () => unknown;
  on?: (event: string, listener: (event: StripeElementEventLike) => void) => unknown;
  off?: (event: string, listener: (event: StripeElementEventLike) => void) => unknown;
}

interface StripeResultLike {
  error?: unknown;
  [key: string]: unknown;
}

interface StripeElementsLike {
  create: (type: string | null, options: Record<string, unknown>) => StripeElementLike;
  submit?: () => Promise<StripeResultLike>;
}

interface StripeCheckoutActionsLike {
  confirm: (args: Record<string, unknown>) => Promise<StripeResultLike>;
}

interface StripeCheckoutActionsResult {
  type?: string;
  actions?: StripeCheckoutActionsLike | null;
  error?: unknown;
}

interface StripeCheckoutLike {
  mount: (target: Element) => unknown;
  destroy?: () => unknown;
  unmount?: () => unknown;
  on?: (event: string, listener: () => void) => unknown;
  off?: (event: string, listener: () => void) => unknown;
  loadActions?: () => Promise<StripeCheckoutActionsResult>;
  createPaymentElement?: (options: Record<string, unknown>) => StripeElementLike;
  createExpressCheckoutElement?: (options: Record<string, unknown>) => StripeElementLike;
  createBillingAddressElement?: (options: Record<string, unknown>) => StripeElementLike;
  createShippingAddressElement?: (options: Record<string, unknown>) => StripeElementLike;
}

interface StripeEmbeddedCheckoutInit {
  fetchClientSecret: () => Promise<string>;
}

interface StripeInstanceLike {
  elements: (options: Record<string, unknown>) => StripeElementsLike;
  initEmbeddedCheckout: (options: StripeEmbeddedCheckoutInit) => Promise<StripeCheckoutLike>;
  initCheckout: (options: Record<string, unknown>) => Promise<StripeCheckoutLike>;
  confirmPayment: (args: Record<string, unknown>) => Promise<StripeResultLike>;
  confirmSetup: (args: Record<string, unknown>) => Promise<StripeResultLike>;
}

type StripeConstructorLike = (publishableKey: string) => StripeInstanceLike;

interface StripeWindowLike {
  Stripe?: StripeConstructorLike;
}

interface StripeRequestJSONResult {
  response?: { ok: boolean } | null;
  data?: unknown;
}

interface StripeSurfaceContext {
  root: Element;
  signal?: AbortSignal | null;
  dispatch: (type: string, detail: Record<string, unknown>) => unknown;
  listen: (target: Element, type: string, listener: (event: Event) => unknown) => unknown;
  requestJSON: (url: string, init: Record<string, unknown>) => Promise<StripeRequestJSONResult>;
  reportFailure?: (operation: string, error: unknown, metadata: Record<string, unknown>) => unknown;
}

interface StripeRecord {
  kind: string;
  root: Element;
  context: StripeSurfaceContext;
  disposed: boolean;
  mounted: StripeElementLike[];
  releases: StripeCallbackCleanup[];
  stripe: StripeInstanceLike | null;
  elements: StripeElementsLike | null;
  checkout: StripeCheckoutLike | null;
  actionsPromise: Promise<StripeCheckoutActionsResult> | null;
}

type StripeSurfaceFactory = (context: StripeSurfaceContext) => { dispose: () => void };
type StripeMountFn = (record: StripeRecord) => Promise<void>;

interface StripeFactories {
  elements: StripeSurfaceFactory;
  embedded: StripeSurfaceFactory;
  checkout: StripeSurfaceFactory;
}

interface StripeConfig {
  publishableKey?: string;
  sessionAction?: string;
  returnPath?: string;
  method?: string;
  redirect?: string;
  create?: string;
  skipSubmit?: boolean;
  options?: Record<string, unknown>;
  elementsOptions?: Record<string, unknown>;
  [key: string]: unknown;
}

interface StripeBridgeState {
  version: string;
  stripePromise: Promise<StripeConstructorLike> | null;
  stripeInstances: Map<string, StripeInstanceLike>;
  records: Map<Element, StripeRecord>;
  stripeFor?: (config: StripeConfig) => Promise<StripeInstanceLike>;
  dispose?: (record: StripeRecord) => void;
  factories?: StripeFactories;
}

interface StripeHostLike {
  compatibility: {
    install: (name: string, value: unknown) => unknown;
  };
  stripe?: StripeBridgeState | null;
  surfaces: {
    register: (name: string, factory: StripeSurfaceFactory) => unknown;
  };
}

interface StripeWindowHostLike {
  __gosx: { host: StripeHostLike };
}

(function() {
  "use strict";

  const gosxHost: StripeHostLike = (window as unknown as StripeWindowHostLike).__gosx.host;
  const gosxHostCompatibility = gosxHost.compatibility;

  const DEFAULT_STRIPE_JS = "https://js.stripe.com/clover/stripe.js";
  const CONFIG_ID_ATTR = "data-gosx-stripe-config-id";
  const ELEMENT_ATTR = "data-gosx-stripe-element";
  const CHECKOUT_ELEMENT_ATTR = "data-gosx-stripe-checkout-element";
  const CONFIRM_ATTR = "data-gosx-stripe-confirm-control";
  const CHECKOUT_CONFIRM_ATTR = "data-gosx-stripe-checkout-confirm";
  const STATUS_ATTR = "data-gosx-stripe-state";
  const SURFACE_ELEMENTS = "stripe-elements";
  const SURFACE_EMBEDDED = "stripe-embedded-checkout";
  const SURFACE_CHECKOUT = "stripe-checkout";
  const ALLOWED_ELEMENT_EVENTS = ["ready", "change", "focus", "blur", "loaderror"];

  if (!gosxHost.surfaces || typeof gosxHost.surfaces.register !== "function") {
    console.error("[gosx-stripe] runtime surfaces are unavailable; load the GoSX bootstrap before the Stripe bridge");
    return;
  }

  const state: StripeBridgeState = gosxHost.stripe || {
    version: "1.0.0",
    stripePromise: null,
    stripeInstances: new Map<string, StripeInstanceLike>(),
    records: new Map<Element, StripeRecord>(),
  };
  state.version = "1.0.0";
  gosxHost.stripe = state;
  gosxHostCompatibility.install("__gosx_stripe", state);

  function boundedID(value: unknown): string {
    return String(value || "").replace(/[^a-zA-Z0-9_.:-]/g, "").slice(0, 96);
  }

  function safeErrorCode(phase: unknown): string {
    const value = String(phase || "stripe")
      .replace(/[^a-zA-Z0-9_.-]/g, "_")
      .slice(0, 48);
    return (value || "stripe") + "_failed";
  }

  function detailFor(record: StripeRecord, phase: string, extra?: Record<string, unknown> | null): Record<string, unknown> {
    return Object.assign({
      kind: record.kind,
      root: boundedID(record.root && record.root.id),
      phase: boundedID(phase),
    }, extra || {}) as unknown as Record<string, unknown>;
  }

  function emit(record: StripeRecord | null | undefined, name: string, phase: string, extra?: Record<string, unknown> | null): void {
    if (!record || record.disposed) return;
    record.context.dispatch("gosx:stripe:" + name, detailFor(record, phase, extra));
  }

  function setState(element: Element | null | undefined, value: unknown): void {
    if (!element || typeof element.setAttribute !== "function") return;
    const stateValue = boundedID(value || "idle");
    element.setAttribute(STATUS_ATTR, stateValue);
    if (element.hasAttribute && element.hasAttribute(CONFIRM_ATTR)) {
      element.setAttribute("aria-busy", stateValue === "submitting" ? "true" : "false");
    }
    element.removeAttribute("data-gosx-stripe-message");
  }

  function reportError(record: StripeRecord | null | undefined, phase: string, error: unknown, element?: Element | null | undefined): void {
    if (!record || record.disposed || isAborted(record)) return;
    const target = element || record.root;
    setState(target, "error");
    emit(record, "error", phase, {
      element: boundedID(target && target.id),
      code: safeErrorCode(phase),
    });
    if (record.context && typeof record.context.reportFailure === "function") {
      record.context.reportFailure("stripe-" + boundedID(phase), new Error("Stripe surface operation failed"), {
        provider: "stripe",
        kind: record.kind,
        code: safeErrorCode(phase),
      });
    }
  }

  function readJSONScript(id: string | null | undefined): StripeConfig {
    if (!id) return {};
    const script = document.getElementById(id);
    if (!script) return {};
    try {
      return JSON.parse(script.textContent || "{}") || {};
    } catch (_) {
      return {};
    }
  }

  function configFor(element: Element | null | undefined): StripeConfig {
    return readJSONScript(element && element.getAttribute(CONFIG_ID_ATTR));
  }

  function findStripeScript(): HTMLScriptElement | null {
    const scripts = document.querySelectorAll("script[src]") as unknown as NodeListOf<HTMLScriptElement>;
    for (const script of Array.from(scripts) as HTMLScriptElement[]) {
      try {
        if (new URL(script.getAttribute("src") as string, window.location.href).href === DEFAULT_STRIPE_JS) return script;
      } catch (_) {}
    }
    return null;
  }

  function ensureStripeScript(): Promise<StripeConstructorLike> {
    const stripeWindow = window as unknown as StripeWindowLike;
    if (stripeWindow.Stripe) return Promise.resolve(stripeWindow.Stripe);
    if (state.stripePromise) return state.stripePromise;
    state.stripePromise = new Promise<StripeConstructorLike>(function(resolve, reject) {
      const existing = findStripeScript();
      if (existing) {
        existing.addEventListener("load", function() {
          stripeWindow.Stripe ? resolve(stripeWindow.Stripe) : reject(new Error("stripe_constructor_missing"));
        }, { once: true });
        existing.addEventListener("error", function() { reject(new Error("stripe_script_failed")); }, { once: true });
        if (stripeWindow.Stripe) resolve(stripeWindow.Stripe);
        return;
      }
      const script = document.createElement("script");
      script.src = DEFAULT_STRIPE_JS;
      script.setAttribute("src", DEFAULT_STRIPE_JS);
      script.async = true;
      script.type = "text/javascript";
      script.setAttribute("type", "text/javascript");
      script.setAttribute("crossorigin", "anonymous");
      script.setAttribute("referrerpolicy", "no-referrer");
      script.setAttribute("data-gosx-script", "managed");
      script.setAttribute("data-gosx-script-load", "dom");
      script.onload = function() {
        script.setAttribute("data-gosx-script-loaded", "true");
        stripeWindow.Stripe ? resolve(stripeWindow.Stripe) : reject(new Error("stripe_constructor_missing"));
      };
      script.onerror = function() { reject(new Error("stripe_script_failed")); };
      (document.head || document.documentElement).appendChild(script);
    });
    return state.stripePromise as Promise<StripeConstructorLike>;
  }

  async function stripeFor(config: StripeConfig): Promise<StripeInstanceLike> {
    const StripeCtor = await ensureStripeScript();
    const key = String(config.publishableKey || "").trim();
    if (!key) throw new Error("publishable_key_missing");
    if (!state.stripeInstances.has(key)) state.stripeInstances.set(key, StripeCtor(key));
    return state.stripeInstances.get(key) as StripeInstanceLike;
  }

  function sessionAction(raw: unknown): string {
    const authored = String(raw || "");
    if (!authored || authored.trim() !== authored || authored[0] !== "/" || authored.indexOf("//") === 0) return "";
    if (authored.indexOf("\\") >= 0 || authored.indexOf("?") >= 0 || authored.indexOf("#") >= 0) return "";
    try {
      const target = new URL(authored, window.location.href);
      if (target.origin !== window.location.origin || target.search || target.hash) return "";
      return target.pathname;
    } catch (_) {
      return "";
    }
  }

  async function requestClientSecret(record: StripeRecord, action: string | undefined): Promise<string> {
    const target = sessionAction(action);
    if (!target) throw new Error("session_action_invalid");
    const result = await record.context.requestJSON(target, {
      method: "POST",
      headers: { "Accept": "application/json", "Content-Type": "application/json" },
      body: "{}",
    });
    if (isAborted(record)) throw new Error("AbortError");
    if (!result.response || !result.response.ok) throw new Error("session_action_failed");
    const envelope: Record<string, unknown> = result.data && typeof result.data === "object" ? result.data as unknown as Record<string, unknown> : {};
    const data: Record<string, unknown> = envelope.data && typeof envelope.data === "object" ? envelope.data as unknown as Record<string, unknown> : envelope;
    const secret = String(data.clientSecret || data.client_secret || "");
    if (!secret || secret.length > 4096) throw new Error("client_secret_missing");
    return secret;
  }

  function isAborted(record: StripeRecord): boolean {
    return !!(record.disposed || record.context.signal && record.context.signal.aborted);
  }

  function ownSurfaceElements(root: Element, selector: string): Element[] {
    const nodes = root.querySelectorAll(selector);
    return Array.prototype.filter.call(nodes, function(node: Element) {
      let current: Element | null = node;
      while (current) {
        if (current.getAttribute && current.getAttribute("data-gosx-runtime-surface")) return current === root;
        current = current.parentNode as unknown as Element | null;
      }
      return false;
    }) as Element[];
  }

  function bindElementEvents(record: StripeRecord, mount: Element, element: StripeElementLike): void {
    for (const name of ALLOWED_ELEMENT_EVENTS) {
      if (!element || typeof element.on !== "function") continue;
      const listener = function(event: StripeElementEventLike): void {
        const elementID = boundedID(mount.id);
        if (name === "ready") {
          setState(mount, "ready");
          emit(record, "ready", "element", { element: elementID });
          return;
        }
        if (name === "loaderror") {
          reportError(record, "element-load", event && event.error, mount);
          return;
        }
        const detail: { element: string; status: string; complete?: boolean; empty?: boolean } = { element: elementID, status: name };
        if (name === "change") {
          detail.complete = !!(event && event.complete);
          detail.empty = !!(event && event.empty);
        }
        emit(record, "status", "element", detail);
      };
      try {
        element.on(name, listener);
        record.releases.push(function() {
          if (typeof element.off === "function") element.off(name, listener);
        });
      } catch (_) {}
    }
  }

  function mountElement(record: StripeRecord, mount: Element, type: string | null, checkoutMode: boolean): void {
    const config = configFor(mount);
    const options: Record<string, unknown> = config.options && typeof config.options === "object" ? config.options as unknown as Record<string, unknown> : {};
    const factory = checkoutMode ? record.checkout : record.elements;
    let element: StripeElementLike;
    if (checkoutMode) {
      const method = config.create || checkoutCreateMethod(type);
      if (!factory || typeof (factory as unknown as Record<string, unknown>)[method] !== "function") throw new Error("checkout_element_factory_missing");
      element = (factory as unknown as Record<string, (options: Record<string, unknown>) => StripeElementLike>)[method]!(options);
    } else {
      element = (factory as unknown as StripeElementsLike).create(type, options);
    }
    if (isAborted(record)) {
      if (element && typeof element.destroy === "function") element.destroy();
      return;
    }
    element.mount(mount);
    record.mounted.push(element);
    bindElementEvents(record, mount, element);
  }

  function checkoutCreateMethod(type: string | null | undefined): string {
    switch (String(type || "").toLowerCase()) {
    case "payment":
    case "payment-element":
      return "createPaymentElement";
    case "express-checkout":
    case "expresscheckout":
      return "createExpressCheckoutElement";
    case "billing-address":
      return "createBillingAddressElement";
    case "shipping-address":
      return "createShippingAddressElement";
    default:
      return "";
    }
  }

  function returnURL(path: unknown): string {
    const target = sessionAction(path);
    return target ? new URL(target, window.location.origin).href : "";
  }

  function bindElementsConfirm(record: StripeRecord, control: Element): void {
    const config = configFor(control);
    const listener = async function(event: Event): Promise<void> {
      event.preventDefault();
      setState(control, "submitting");
      emit(record, "status", "confirm", { element: boundedID(control.id), status: "submitting" });
      try {
        if (!config.skipSubmit && record.elements && typeof record.elements.submit === "function") {
          const submitted = await record.elements.submit();
          if (submitted && submitted.error) throw submitted.error;
        }
        if (isAborted(record)) return;
        const method = config.method === "confirmSetup" ? "confirmSetup" : "confirmPayment";
        const args: Record<string, unknown> = { elements: record.elements };
        const target = returnURL(config.returnPath);
        if (target) args.confirmParams = { return_url: target };
        if (config.redirect === "always" || config.redirect === "if_required") args.redirect = config.redirect;
        const result = await (record.stripe as unknown as StripeInstanceLike)[method](args);
        if (result && result.error) throw result.error;
        if (isAborted(record)) return;
        setState(control, "complete");
        emit(record, "complete", "confirm", {
          element: boundedID(control.id),
          method,
          authoritative: false,
        });
      } catch (error) {
        reportError(record, "confirm", error, control);
      }
    };
    record.context.listen(control, "click", listener);
  }

  async function mountElements(record: StripeRecord): Promise<void> {
    const config = configFor(record.root);
    setState(record.root, "loading");
    const values = (await Promise.all([stripeFor(config), requestClientSecret(record, config.sessionAction)])) as unknown as [StripeInstanceLike, string];
    if (isAborted(record)) return;
    record.stripe = values[0];
    const options: Record<string, unknown> = Object.assign({}, config.elementsOptions || {}, { clientSecret: values[1] }) as unknown as Record<string, unknown>;
    record.elements = (record.stripe as unknown as StripeInstanceLike).elements(options);
    for (const mount of ownSurfaceElements(record.root, "[" + ELEMENT_ATTR + "]")) {
      mountElement(record, mount, mount.getAttribute(ELEMENT_ATTR), false);
    }
    for (const control of ownSurfaceElements(record.root, "[" + CONFIRM_ATTR + "]")) bindElementsConfirm(record, control);
    setState(record.root, "ready");
    emit(record, "ready", "surface");
  }

  async function mountEmbedded(record: StripeRecord): Promise<void> {
    const config = configFor(record.root);
    setState(record.root, "loading");
    record.stripe = await stripeFor(config);
    if (isAborted(record)) return;
    const checkout = await (record.stripe as unknown as StripeInstanceLike).initEmbeddedCheckout({
      fetchClientSecret: function() { return requestClientSecret(record, config.sessionAction); },
    });
    if (isAborted(record)) {
      if (checkout && typeof checkout.destroy === "function") checkout.destroy();
      return;
    }
    record.checkout = checkout;
    checkout.mount(record.root);
    setState(record.root, "ready");
    emit(record, "ready", "surface");
  }

  function checkoutActions(record: StripeRecord): Promise<StripeCheckoutActionsResult> {
    if (!record.actionsPromise) record.actionsPromise = (record.checkout as unknown as StripeCheckoutLike).loadActions!();
    return record.actionsPromise as Promise<StripeCheckoutActionsResult>;
  }

  function bindCheckoutConfirm(record: StripeRecord, button: Element): void {
    const listener = async function(event: Event): Promise<void> {
      event.preventDefault();
      setState(button, "submitting");
      emit(record, "status", "confirm", { element: boundedID(button.id), status: "submitting" });
      try {
        const result = await checkoutActions(record);
        if (isAborted(record)) return;
        if (!result || result.type !== "success" || !result.actions || typeof result.actions.confirm !== "function") {
          throw new Error("checkout_actions_unavailable");
        }
        if (isAborted(record)) return;
        const confirmation = await result.actions!.confirm({});
        if (confirmation && confirmation.type === "error") throw confirmation.error;
        if (isAborted(record)) return;
        setState(button, "complete");
        emit(record, "complete", "confirm", {
          element: boundedID(button.id),
          authoritative: false,
        });
      } catch (error) {
        reportError(record, "confirm", error, button);
      }
    };
    record.context.listen(button, "click", listener);
  }

  async function mountCheckout(record: StripeRecord): Promise<void> {
    const config = configFor(record.root);
    setState(record.root, "loading");
    const values = (await Promise.all([stripeFor(config), requestClientSecret(record, config.sessionAction)])) as unknown as [StripeInstanceLike, string];
    if (isAborted(record)) return;
    record.stripe = values[0];
    const init: Record<string, unknown> = { clientSecret: values[1] };
    if (config.elementsOptions) init.elementsOptions = config.elementsOptions;
    const checkout = await (record.stripe as unknown as StripeInstanceLike).initCheckout(init);
    if (isAborted(record)) {
      try {
        if (checkout && typeof checkout.destroy === "function") checkout.destroy();
        else if (checkout && typeof checkout.unmount === "function") checkout.unmount();
      } catch (_) {}
      return;
    }
    record.checkout = checkout;
    if (record.checkout && typeof record.checkout.on === "function") {
      const listener = function() { emit(record, "status", "checkout", { status: "changed" }); };
      record.checkout.on("change", listener);
      record.releases.push(function(): void {
        if (typeof record.checkout!.off === "function") record.checkout!.off!("change", listener);
      });
    }
    for (const mount of ownSurfaceElements(record.root, "[" + CHECKOUT_ELEMENT_ATTR + "]")) {
      mountElement(record, mount, mount.getAttribute(CHECKOUT_ELEMENT_ATTR), true);
    }
    for (const button of ownSurfaceElements(record.root, "[" + CHECKOUT_CONFIRM_ATTR + "]")) {
      bindCheckoutConfirm(record, button);
    }
    setState(record.root, "ready");
    emit(record, "ready", "surface");
  }

  function disposeRecord(record: StripeRecord | null | undefined): void {
    if (!record || record.disposed) return;
    record.disposed = true;
    for (const release of record.releases.splice(0)) {
      try { release(); } catch (_) {}
    }
    for (const mounted of record.mounted.splice(0)) {
      try {
        if (mounted && typeof mounted.destroy === "function") mounted.destroy();
        else if (mounted && typeof mounted.unmount === "function") mounted.unmount();
      } catch (_) {}
    }
    try {
      if (record.checkout && typeof record.checkout.destroy === "function") record.checkout.destroy();
      else if (record.checkout && typeof record.checkout.unmount === "function") record.checkout.unmount();
    } catch (_) {}
    if (state.records.get(record.root) === record) state.records.delete(record.root);
    setState(record.root, "disposed");
  }

  function surfaceFactory(kind: string, mount: StripeMountFn): StripeSurfaceFactory {
    return function(context: StripeSurfaceContext) {
      const existing = state.records.get(context.root);
      if (existing) disposeRecord(existing);
      const record: StripeRecord = {
        kind,
        root: context.root,
        context,
        disposed: false,
        mounted: [],
        releases: [],
        stripe: null,
        elements: null,
        checkout: null,
        actionsPromise: null,
      };
      state.records.set(record.root, record);
      Promise.resolve()
        .then(function() { return mount(record); })
        .catch(function(error: unknown) { reportError(record, "mount", error); });
      return { dispose: function() { disposeRecord(record); } };
    };
  }

  state.stripeFor = stripeFor;
  state.dispose = disposeRecord;
  const factories: StripeFactories = state.factories || {
    elements: surfaceFactory("elements", mountElements),
    embedded: surfaceFactory("embedded-checkout", mountEmbedded),
    checkout: surfaceFactory("checkout", mountCheckout),
  };
  state.factories = factories;
  gosxHost.surfaces.register(SURFACE_ELEMENTS, factories.elements);
  gosxHost.surfaces.register(SURFACE_EMBEDDED, factories.embedded);
  gosxHost.surfaces.register(SURFACE_CHECKOUT, factories.checkout);
})();
