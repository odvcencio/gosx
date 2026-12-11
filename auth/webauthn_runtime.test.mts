import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const src = fs.readFileSync(new URL("./webauthn_runtime.ts", import.meta.url), "utf8");

function b64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

function loadHelper(fetchImpl, credentials, elements = []) {
  const assigned = [];
  const calls = [];
  const window = {
    location: {
      assign(url) {
        assigned.push(url);
      },
    },
  };
  const document = {
    readyState: "complete",
    querySelectorAll() {
      return elements;
    },
    querySelector() {
      return null;
    },
    addEventListener() {},
  };
  const fetch = async (url, init) => {
    const call = { url, headers: init.headers, body: JSON.parse(init.body) };
    calls.push(call);
    const payload = await fetchImpl(url, call);
    return { ok: true, status: 200, json: async () => payload };
  };
  const context = vm.createContext({
    window,
    document,
    navigator: { credentials },
    fetch,
    atob,
    btoa,
    Uint8Array,
    console,
  });
  vm.runInContext(src, context);
  return { api: window.GoSXWebAuthn, calls, assigned };
}

function createOptions(csrfToken) {
  return {
    ok: true,
    csrfToken,
    options: {
      challenge: b64url([1, 2, 3]),
      user: { id: b64url([4, 5]), name: "Ada", displayName: "Ada" },
    },
  };
}

function requestOptions(csrfToken) {
  return {
    ok: true,
    csrfToken,
    options: { challenge: b64url([1, 2, 3]), allowCredentials: [] },
  };
}

test("register uses getAuthenticatorData and forwards the CSRF token to finish", async () => {
  const credential = {
    id: "cred-1",
    rawId: new Uint8Array([1, 2]),
    type: "public-key",
    response: {
      clientDataJSON: new Uint8Array([3, 4]),
      getAuthenticatorData: () => new Uint8Array([9, 8, 7]),
      getPublicKey: () => new Uint8Array([5, 6]),
      getPublicKeyAlgorithm: () => -7,
      getTransports: () => ["internal"],
    },
  };
  const { api, calls } = loadHelper(
    async (url) => (url === "/options" ? createOptions("token-from-options") : { ok: true, target: "/settings" }),
    { create: async () => credential },
  );

  await api.register("/options", "/finish", { csrfToken: "original-token" });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers["X-CSRF-Token"], "original-token");
  assert.equal(calls[1].headers["X-CSRF-Token"], "token-from-options");
  assert.equal(calls[1].body.response.authenticatorData, b64url([9, 8, 7]));
  assert.equal(calls[1].body.response.publicKey, b64url([5, 6]));
});

test("authenticate forwards the token returned with anonymous options to finish", async () => {
  const credential = {
    id: "cred-1",
    rawId: new Uint8Array([1, 2]),
    type: "public-key",
    response: {
      clientDataJSON: new Uint8Array([3, 4]),
      authenticatorData: new Uint8Array([9, 9]),
      signature: new Uint8Array([7]),
    },
  };
  const { api, calls } = loadHelper(
    async (url) => (url === "/options" ? requestOptions("fresh-session-token") : { ok: true, target: "/settings" }),
    { get: async () => credential },
  );

  await api.authenticate("/options", "/finish", {});

  assert.equal(calls[0].headers["X-CSRF-Token"], "");
  assert.equal(calls[1].headers["X-CSRF-Token"], "fresh-session-token");
  assert.equal(calls[1].body.response.authenticatorData, b64url([9, 9]));
});

test("declarative binding navigates to the server target", async () => {
  let click;
  const attrs = {
    "data-gosx-webauthn-action": "authenticate",
    "data-gosx-webauthn-options": "/options",
    "data-gosx-webauthn-finish": "/finish",
    "data-gosx-webauthn-payload": "{}",
  };
  const element = {
    getAttribute(name) {
      return attrs[name] ?? null;
    },
    setAttribute(name, value) {
      attrs[name] = value;
    },
    addEventListener(_event, handler) {
      click = handler;
    },
  };
  const credential = {
    id: "cred-1",
    rawId: new Uint8Array([1]),
    type: "public-key",
    response: { clientDataJSON: new Uint8Array([2]), authenticatorData: new Uint8Array([3]), signature: new Uint8Array([4]) },
  };
  const { assigned } = loadHelper(
    async (url) => (url === "/options" ? requestOptions("tok") : { ok: true, target: "/settings" }),
    { get: async () => credential },
    [element],
  );

  await click();
  assert.deepEqual(assigned, ["/settings"]);
});
