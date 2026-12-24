"use strict";

const test = require("node:test");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");

const {
  bootstrapLiteSource,
  stripeBridgeSource,
  FakeElement,
  createContext,
  runScript,
  flushAsyncWork,
} = require("./runtime-test-harness.ts");

type FakeElement = import("./runtime-test-harness.ts").FakeElement;
type RuntimeTestEnv = import("./runtime-test-harness.ts").RuntimeTestEnv;
type FetchReply = import("./runtime-test-harness.ts").FetchReply;
type StripeListener = (value: object) => void;

interface CheckoutActions { type: string; actions: { confirm(): Promise<{ type: string }> }; }
interface StripeCheckout { on?(): void; off?(): void; destroy?(): void; loadActions?(): Promise<CheckoutActions>; }
interface StripeOverrides { initCheckout?(init: object): Promise<StripeCheckout>; }
interface StripeElement { type: string; mount(target: FakeElement): void; destroy(): void; fire(name: string, value: object): void; }
interface EmbeddedInit { fetchClientSecret(): Promise<string>; }
interface StripeCaptures {
  instances: { key: string; options: object }[];
  elementsOptions: { clientSecret: string }[]; elements: StripeElement[]; mounts: FakeElement[]; destroyed: string[];
  embeddedInit: EmbeddedInit[]; embeddedMounts: FakeElement[]; embeddedDestroyed: number;
  checkoutInit: object[]; confirmCalls: number;
}

function stripeSurface(kind: "elements" | "embedded" | "checkout", id: string, action: string, children: FakeElement[] = []) {
  const root = new FakeElement(kind === "embedded" ? "div" : "section", null);
  root.id = id;
  root.setAttribute("data-gosx-runtime-surface", kind === "elements"
    ? "stripe-elements"
    : (kind === "embedded" ? "stripe-embedded-checkout" : "stripe-checkout"));
  root.setAttribute("data-gosx-runtime-surface-version", "1");
  const config = new FakeElement("script", null);
  config.id = id + "-config";
  config.textContent = JSON.stringify({
    publishableKey: "pk_test_public",
    sessionAction: action,
  });
  root.setAttribute("data-gosx-stripe-config-id", config.id);
  root.appendChild(config);
  for (const child of children) root.appendChild(child);
  return root;
}

function paymentMount(id: string) {
  const mount = new FakeElement("div", null);
  mount.id = id;
  mount.setAttribute("data-gosx-stripe-element", "payment");
  const config = new FakeElement("script", null);
  config.id = id + "-config";
  config.textContent = JSON.stringify({ options: { layout: "tabs" } });
  mount.setAttribute("data-gosx-stripe-config-id", config.id);
  return { mount, config };
}

function confirmControl(id: string) {
  const control = new FakeElement("button", null);
  control.id = id;
  control.setAttribute("type", "button");
  control.setAttribute("aria-busy", "false");
  control.setAttribute("data-gosx-stripe-confirm-control", "");
  const config = new FakeElement("script", null);
  config.id = id + "-config";
  config.textContent = JSON.stringify({ method: "confirmPayment", returnPath: "/checkout/return" });
  control.setAttribute("data-gosx-stripe-config-id", config.id);
  return { control, config };
}

function checkoutConfirmControl(id: string) {
  const control = new FakeElement("button", null);
  control.id = id;
  control.setAttribute("type", "button");
  control.setAttribute("data-gosx-stripe-checkout-confirm", "");
  return control;
}

function installStripeFake(context: RuntimeTestEnv["context"], captures: StripeCaptures, overrides: StripeOverrides = {}) {
  context.Stripe = function(key: string, options: object) {
    captures.instances.push({ key, options });
    return {
      elements(init: { clientSecret: string }) {
        captures.elementsOptions.push(init);
        return {
          create(type: string, elementOptions: object) {
            const listeners = new Map<string, StripeListener>();
            const element = {
              type,
              elementOptions,
              mount(target: FakeElement) { captures.mounts.push(target); },
              destroy() { captures.destroyed.push(type); },
              on(name: string, listener: StripeListener) { listeners.set(name, listener); },
              off(name: string, listener: StripeListener) {
                if (listeners.get(name) === listener) listeners.delete(name);
              },
              fire(name: string, value: object) {
                const listener = listeners.get(name);
                if (listener) listener(value);
              },
            };
            captures.elements.push(element);
            return element;
          },
          async submit() { return {}; },
        };
      },
      async confirmPayment() {
        captures.confirmCalls += 1;
        return { paymentIntent: { client_secret: "RAW_CONFIRM_RESULT_SECRET" } };
      },
      async initEmbeddedCheckout(init: EmbeddedInit) {
        captures.embeddedInit.push(init);
        await init.fetchClientSecret();
        return {
          mount(target: FakeElement) { captures.embeddedMounts.push(target); },
          destroy() { captures.embeddedDestroyed += 1; },
        };
      },
      async initCheckout(init: object) {
        captures.checkoutInit.push(init);
        if (overrides.initCheckout) return overrides.initCheckout(init);
        return {
          on() {},
          off() {},
          loadActions: async () => ({ type: "success", actions: { confirm: async () => ({ type: "success" }) } }),
        };
      },
    };
  };
}

function newCaptures(): StripeCaptures {
  return {
    instances: [],
    elementsOptions: [],
    elements: [],
    mounts: [],
    destroyed: [],
    embeddedInit: [],
    embeddedMounts: [],
    embeddedDestroyed: 0,
    checkoutInit: [],
    confirmCalls: 0,
  };
}

async function bootStripe(env: RuntimeTestEnv, captures: StripeCaptures, overrides?: StripeOverrides) {
  installStripeFake(env.context, captures, overrides);
  runScript(bootstrapLiteSource, env.context, "bootstrap-lite.js");
  await flushAsyncWork();
  runScript(stripeBridgeSource, env.context, "stripe-bridge.js");
  await flushAsyncWork();
}

test("Stripe bridge keeps a strict CSP and lifecycle authority boundary", () => {
  assert.match(stripeBridgeSource, /https:\/\/js\.stripe\.com\/clover\/stripe\.js/);
  for (const forbidden of [
    "eval(",
    "new Function",
    "config.stripeJS",
    "spec.headers",
    "spec.body",
    'install("__gosx_bootstrap_page"',
    'install("__gosx_dispose_page"',
  ]) {
    assert.equal(stripeBridgeSource.includes(forbidden), false, "bridge must not contain " + forbidden);
  }
});

test("repeated bridge execution keeps an existing surface mounted exactly once", async () => {
  const child = paymentMount("payment-idempotent");
  const root = stripeSurface("elements", "elements-idempotent", "/session/idempotent", [child.config, child.mount]);
  const env = createContext({
    elements: [root],
    fetchRoutes: {
      "/session/idempotent": { text: JSON.stringify({ clientSecret: "secret_idempotent" }), headers: { "content-type": "application/json" } },
    },
  });
  const captures = newCaptures();
  await bootStripe(env, captures);
  runScript(stripeBridgeSource, env.context, "stripe-bridge-second.js");
  await flushAsyncWork();
  assert.equal(env.fetchCalls.filter((call) => call.url === env.context.location.origin + "/session/idempotent").length, 1);
  assert.equal(captures.mounts.length, 1);
  assert.equal(captures.destroyed.length, 0);
  assert.equal(env.context.__gosx.runtimeSurfaces.size, 1);
});

test("Elements requests its secret through scoped same-origin transport and emits redacted events", async () => {
  const child = paymentMount("payment-one");
  const confirm = confirmControl("confirm-one");
  const unrelated = new FakeElement("div", null);
  unrelated.id = "unrelated-control";
  unrelated.setAttribute("role", "group");
  unrelated.setAttribute("data-gosx-stripe-confirm", "confirmPayment");
  const root = stripeSurface("elements", "elements-one", "/account/__actions/stripe-session", [child.config, child.mount, confirm.config, confirm.control, unrelated]);
  const csrf = new FakeElement("meta", null);
  csrf.setAttribute("name", "csrf-token");
  csrf.setAttribute("content", "csrf-token-public");
  const env = createContext({
    elements: [csrf, root],
    fetchRoutes: {
      "/account/__actions/stripe-session": {
        text: JSON.stringify({ clientSecret: "pi_secret_BROWSER_ONLY" }),
        headers: { "content-type": "application/json" },
      },
    },
  });
  const captures = newCaptures();
  await bootStripe(env, captures);

  const request = env.fetchCalls.find((call) => call.url === env.context.location.origin + "/account/__actions/stripe-session");
  assert.ok(request, "expected the fixed session action to be called");
  assert.equal(request.init.method, "POST");
  assert.equal(request.init.headers!["X-CSRF-Token"], "csrf-token-public");
  assert.equal(request.init.signal!.aborted, false);
  assert.equal(captures.elementsOptions[0].clientSecret, "pi_secret_BROWSER_ONLY");
  assert.equal(captures.mounts[0], child.mount);

  captures.elements[0].fire("change", {
    complete: true,
    empty: false,
    client_secret: "RAW_VENDOR_EVENT_SECRET",
    value: { card: "4242424242424242" },
  });
  captures.elements[0].fire("loaderror", {
    error: { code: "loader_failed", raw: "RAW_VENDOR_ERROR_SECRET" },
  });
  unrelated.dispatchEvent({ type: "click", preventDefault() {} });
  await flushAsyncWork();
  assert.equal(captures.confirmCalls, 0, "a legacy role=group target must not confirm payment");
  confirm.control.dispatchEvent({ type: "click", preventDefault() {} });
  await flushAsyncWork();
  assert.equal(captures.confirmCalls, 1);
  assert.equal(confirm.control.getAttribute("aria-busy"), "false");
  const stripeEvents = env.document.dispatchedEvents.filter((event) => event.type.indexOf("gosx:stripe:") === 0);
  const serialized = JSON.stringify(stripeEvents.map((event) => ({ type: event.type, detail: event.detail })));
  assert.match(serialized, /gosx:stripe:status/);
  assert.match(serialized, /"complete":true/);
  assert.match(serialized, /element-load_failed/);
  for (const forbidden of ["RAW_VENDOR_EVENT_SECRET", "RAW_VENDOR_ERROR_SECRET", "RAW_CONFIRM_RESULT_SECRET", "4242424242424242", '"payload"', '"result"']) {
    assert.equal(serialized.includes(forbidden), false, "events must not contain " + forbidden);
  }
  assert.match(serialized, /gosx:stripe:complete/);
  assert.match(serialized, /"authoritative":false/);
});

test("invalid and query-bearing session actions fail closed without fetching", async () => {
  for (const action of ["https://evil.example/session", "/session?tenant=secret", "//evil.example/session"]) {
    const root = stripeSurface("elements", "invalid-" + action.length, action);
    const env = createContext({ elements: [root] });
    const captures = newCaptures();
    await bootStripe(env, captures);
    assert.equal(env.fetchCalls.some((call) => String(call.url).includes("session")), false);
    assert.equal(root.getAttribute("data-gosx-stripe-state"), "error");
    const serialized = JSON.stringify(env.document.dispatchedEvents
      .filter((event) => event.type.indexOf("gosx:stripe:") === 0)
      .map((event) => event.detail));
    assert.equal(serialized.includes("evil.example"), false);
    assert.equal(serialized.includes("tenant=secret"), false);
  }
});

test("multiple Stripe surfaces own independent lifecycle and disposal", async () => {
  const firstChild = paymentMount("payment-first");
  const secondChild = paymentMount("payment-second");
  const first = stripeSurface("elements", "elements-first", "/session/first", [firstChild.config, firstChild.mount]);
  const second = stripeSurface("elements", "elements-second", "/session/second", [secondChild.config, secondChild.mount]);
  const env = createContext({
    elements: [first, second],
    fetchRoutes: {
      "/session/first": { text: JSON.stringify({ clientSecret: "secret_first" }), headers: { "content-type": "application/json" } },
      "/session/second": { text: JSON.stringify({ clientSecret: "secret_second" }), headers: { "content-type": "application/json" } },
    },
  });
  const captures = newCaptures();
  await bootStripe(env, captures);
  assert.equal(captures.mounts.length, 2);
  assert.equal(env.context.__gosx.runtimeSurfaces.size, 2);

  env.context.__gosx_dispose_runtime_surfaces(first);
  assert.equal(captures.destroyed.length, 1);
  assert.equal(env.context.__gosx.runtimeSurfaces.size, 1);
  assert.equal(first.getAttribute("data-gosx-stripe-state"), "disposed");
  assert.equal(second.getAttribute("data-gosx-stripe-state"), "ready");
});

test("disposing a surface aborts an in-flight session request", async () => {
  let release!: (reply: FetchReply) => void;
  const response = new Promise<FetchReply>((resolve) => { release = resolve; });
  const child = paymentMount("payment-pending");
  const root = stripeSurface("elements", "elements-pending", "/session/pending", [child.config, child.mount]);
  const env = createContext({
    elements: [root],
    fetchRoutes: { "/session/pending": async () => response },
  });
  const captures = newCaptures();
  installStripeFake(env.context, captures);
  runScript(bootstrapLiteSource, env.context, "bootstrap-lite.js");
  await flushAsyncWork();
  runScript(stripeBridgeSource, env.context, "stripe-bridge.js");
  await flushAsyncWork();
  const request = env.fetchCalls.find((call) => call.url === env.context.location.origin + "/session/pending");
  assert.ok(request);
  env.context.__gosx_dispose_runtime_surfaces(root);
  assert.equal(request.init.signal!.aborted, true);
  release({ text: JSON.stringify({ clientSecret: "late_secret" }), headers: { "content-type": "application/json" } });
  await flushAsyncWork();
  assert.equal(captures.mounts.length, 0);
  assert.equal(root.getAttribute("data-gosx-stripe-state"), "disposed");
});

test("disposing custom Checkout while loadActions is pending prevents late confirmation", async () => {
  let resolveActions!: (actions: CheckoutActions) => void;
  const pendingActions = new Promise<CheckoutActions>((resolve) => { resolveActions = resolve; });
  let loadActionsCalls = 0;
  let providerConfirmCalls = 0;
  let checkoutDestroyed = 0;
  const confirm = checkoutConfirmControl("checkout-confirm-pending-actions");
  const root = stripeSurface("checkout", "checkout-pending-actions", "/session/checkout-actions", [confirm]);
  const env = createContext({
    elements: [root],
    fetchRoutes: {
      "/session/checkout-actions": { text: JSON.stringify({ clientSecret: "secret_checkout_actions" }), headers: { "content-type": "application/json" } },
    },
  });
  const captures = newCaptures();
  await bootStripe(env, captures, {
    initCheckout: async () => ({
      on() {},
      off() {},
      destroy() { checkoutDestroyed += 1; },
      loadActions() {
        loadActionsCalls += 1;
        return pendingActions;
      },
    }),
  });

  confirm.dispatchEvent({ type: "click", preventDefault() {} });
  await flushAsyncWork();
  assert.equal(loadActionsCalls, 1, "the click listener must start exactly one pending loadActions call");
  env.context.__gosx_dispose_runtime_surfaces(root);
  assert.equal(checkoutDestroyed, 1);
  resolveActions({
    type: "success",
    actions: {
      confirm: async () => {
        providerConfirmCalls += 1;
        return { type: "success" };
      },
    },
  });
  await flushAsyncWork();

  assert.equal(providerConfirmCalls, 0, "a retired surface must not call provider confirmation");
  assert.equal(root.getAttribute("data-gosx-stripe-state"), "disposed");
});

test("custom Checkout rechecks liveness after an adversarial confirm getter disposes the surface", async () => {
  let confirmGetterCalls = 0;
  let providerConfirmCalls = 0;
  const confirm = checkoutConfirmControl("checkout-confirm-adversarial-getter");
  const root = stripeSurface("checkout", "checkout-adversarial-getter", "/session/checkout-getter", [confirm]);
  const env = createContext({
    elements: [root],
    fetchRoutes: {
      "/session/checkout-getter": { text: JSON.stringify({ clientSecret: "secret_checkout_getter" }), headers: { "content-type": "application/json" } },
    },
  });
  const captures = newCaptures();
  await bootStripe(env, captures, {
    initCheckout: async () => ({
      on() {},
      off() {},
      loadActions: async () => ({
        type: "success",
        actions: {
          get confirm() {
            confirmGetterCalls += 1;
            env.context.__gosx_dispose_runtime_surfaces(root);
            return async () => {
              providerConfirmCalls += 1;
              return { type: "success" };
            };
          },
        },
      }),
    }),
  });

  confirm.dispatchEvent({ type: "click", preventDefault() {} });
  await flushAsyncWork();

  assert.equal(confirmGetterCalls, 1, "the validation path must reach the adversarial confirm getter exactly once");
  assert.equal(providerConfirmCalls, 0, "confirmation must not run after its getter retires the surface");
  assert.equal(root.getAttribute("data-gosx-stripe-state"), "disposed");
});

test("disposing custom Checkout while initCheckout is pending cleans up the late provider object", async () => {
  let resolveInit!: (checkout: StripeCheckout) => void;
  const pendingInit = new Promise<StripeCheckout>((resolve) => { resolveInit = resolve; });
  let lateDestroyCalls = 0;
  const root = stripeSurface("checkout", "checkout-pending-init", "/session/checkout-init");
  const env = createContext({
    elements: [root],
    fetchRoutes: {
      "/session/checkout-init": { text: JSON.stringify({ clientSecret: "secret_checkout_init" }), headers: { "content-type": "application/json" } },
    },
  });
  const captures = newCaptures();
  await bootStripe(env, captures, {
    initCheckout: () => pendingInit,
  });
  assert.equal(captures.checkoutInit.length, 1, "the provider init must be causally pending before disposal");

  env.context.__gosx_dispose_runtime_surfaces(root);
  resolveInit({
    destroy() { lateDestroyCalls += 1; },
  });
  await flushAsyncWork();

  assert.equal(lateDestroyCalls, 1, "a provider object resolving after disposal must be destroyed exactly once");
  assert.equal(root.getAttribute("data-gosx-stripe-state"), "disposed");
});

test("embedded Checkout receives its secret callback without exposing raw completion data", async () => {
  const root = stripeSurface("embedded", "embedded-one", "/session/embedded");
  const env = createContext({
    elements: [root],
    fetchRoutes: {
      "/session/embedded": { text: JSON.stringify({ ok: true, data: { clientSecret: "cs_secret_browser_only" } }), headers: { "content-type": "application/json" } },
    },
  });
  const captures = newCaptures();
  await bootStripe(env, captures);
  assert.equal(captures.embeddedInit.length, 1);
  assert.equal(captures.embeddedMounts[0], root);
  const events = JSON.stringify(env.document.dispatchedEvents
    .filter((event) => event.type.indexOf("gosx:stripe:") === 0)
    .map((event) => event.detail));
  assert.equal(events.includes("cs_secret_browser_only"), false);
});
