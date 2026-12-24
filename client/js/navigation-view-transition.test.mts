import assert from 'node:assert/strict';
import fs from 'node:fs';
import { transpileRuntimeSource } from "./runtime-source.ts";
import vm from 'node:vm';
import test from 'node:test';
const source=fs.readFileSync(new URL('../runtime/host/navigation.ts',import.meta.url),'utf8');
const start=source.indexOf('  function observeNativeViewTransition(');
const end=source.indexOf('  const HEAD_START',start);
type NativeTransitionHandler=(event:{type:string;viewTransition:object|null})=>void;
function harness(){
 const handlers:Record<string,NativeTransitionHandler>={},warnings:unknown[][]=[];
 vm.runInNewContext(transpileRuntimeSource('../runtime/host/navigation.ts', source.slice(start,end)),{window:{addEventListener:(name:string,handler:NativeTransitionHandler)=>handlers[name]=handler},console:{warn:(...args:unknown[])=>warnings.push(args)}});
 return {handlers,warnings};
}
test('outbound native fallback owns all promises before synchronously skipping animation',async()=>{
 const {handlers,warnings}=harness(),order:string[]=[];
 const transition:{skipTransition():void}&Partial<Record<'ready'|'finished'|'updateCallbackDone',{catch():void}>>={skipTransition(){order.push('skip');}};
 for(const key of ['ready','finished','updateCallbackDone'] as const)transition[key]={catch(){order.push(key);}};
 handlers.pageswap({type:'pageswap',viewTransition:transition});
 assert.deepEqual(order,['ready','finished','updateCallbackDone','skip']);
 // Incoming transitions remain browser-owned; only the outbound fallback is skipped.
 handlers.pagereveal({type:'pagereveal',viewTransition:transition});
 assert.deepEqual(order.slice(4),['ready','finished','updateCallbackDone']);
 assert.equal(warnings.length,0);
});
test('native transition lifecycle consumes expected cancellation and reports other failures',async()=>{
 const {handlers,warnings}=harness();
 assert.equal(handlers.pageswap,handlers.pagereveal);
 handlers.pageswap({type:'pageswap',viewTransition:{
  ready:Promise.reject(Object.assign(new Error('interrupted'),{name:'AbortError'})),
  finished:Promise.reject(Object.assign(new Error('skipped'),{name:'InvalidStateError'})),
  updateCallbackDone:Promise.reject(Object.assign(new Error('interrupted'),{name:'AbortError'})),
  skipTransition(){},
 }});
 handlers.pagereveal({type:'pagereveal',viewTransition:null});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(warnings.length,0);
 const error=new Error('unexpected update failure');
 handlers.pagereveal({type:'pagereveal',viewTransition:{updateCallbackDone:Promise.reject(error)}});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(warnings.length,1);
 assert.equal(warnings[0][1],error);
});

import {
  buildNavigatedDocument, createContext, FakeElement, flushAsyncWork, hostCompatibilityBundle,
  navigationManagedSource, runScript,
} from "./runtime-test-harness.ts";

type Commit = () => unknown;
interface FakeTransition { ready?: Promise<unknown>; finished?: Promise<unknown>; updateCallbackDone: Promise<unknown> }
interface SoftNavigation {
  reduced?: boolean;
  // null stands for a browser without view transitions.
  transition?: ((commit: Commit) => FakeTransition) | null;
  broken?: Error;
}

function softNavigation({ reduced = false, transition, broken }: SoftNavigation = {}) {
  const base = "http://localhost:3000";
  const input = new FakeElement("input", null);
  input.id = "editable";
  input.value = "local";
  const anchor = new FakeElement("a", null);
  anchor.setAttribute("href", "/next");
  anchor.setAttribute("data-gosx-view-transition", "");
  const env = createContext({
    elements: [input, anchor], hostCompatibility: false,
    fetchRoutes: Object.fromEntries(["/", "/next", "/later"].map((path) => [base + path, { text: path }])),
    parseHTML(path) {
      const next = new FakeElement("input", null);
      next.id = input.id;
      const page = buildNavigatedDocument({ title: path, bodyNodes: [next] });
      page.body.setAttribute("data-route", path);
      return page;
    },
  });
  env.context.matchMedia = () => ({ matches: reduced });
  const calls = { transition: 0, body: 0, history: 0, navigate: 0 };
  if (transition) {
    env.document.startViewTransition = (commit) => {
      calls.transition++;
      return transition(commit);
    };
  }
  const replaceAttribute = env.document.body.setAttribute.bind(env.document.body);
  env.document.body.setAttribute = (name, value) => {
    if (name === "data-route") {
      calls.body++;
      if (broken) throw broken;
    }
    replaceAttribute(name, value);
  };
  for (const method of ["pushState", "replaceState"]) {
    const original = env.context.history[method];
    env.context.history[method] = (...args: unknown[]) => {
      calls.history++;
      original(...args);
    };
  }
  env.document.addEventListener("gosx:navigate", () => { calls.navigate++; });
  runScript(hostCompatibilityBundle, env.context, "host-compat.js");
  runScript(navigationManagedSource, env.context, "navigation-managed.js");
  input.focus();
  return { env, calls, input, anchor, navigation: env.context.__gosx.navigation };
}

function fakeTransition(commit: Commit) {
  return {
    ready: Promise.resolve(), finished: Promise.resolve(),
    updateCallbackDone: Promise.resolve().then(commit),
  };
}

for (const row of [
  { name: "default off", want: 0 },
  { name: "imperative opt-in", optIn: true, want: 1 },
  { name: "declarative opt-in", declarative: true, want: 1 },
  { name: "missing API", optIn: true, transition: null, want: 0 },
  { name: "reduced motion", optIn: true, reduced: true, want: 0 },
  { name: "hash-only", optIn: true, path: "/#more", want: 0, body: 0 },
  { name: "revalidation", optIn: true, revalidate: true, want: 0 },
]) {
  test("soft navigation view transition is " + row.name, async () => {
    const fixture = softNavigation({ transition: row.transition === null ? null : fakeTransition, reduced: row.reduced });
    const { env, calls, anchor, input, navigation } = fixture;
    if (row.declarative) {
      env.document.dispatchEvent({ type: "click", target: anchor, button: 0, preventDefault() {} });
      await flushAsyncWork();
    } else if (row.revalidate) {
      await navigation.revalidate({ viewTransition: true });
    } else {
      assert.equal(await navigation.navigate(row.path || "/next", { viewTransition: row.optIn }), true);
    }
    assert.deepEqual(calls, { transition: row.want, body: row.body ?? 1, history: 1, navigate: 1 });
    if (!row.path) assert.equal(env.document.activeElement, input);
  });
}

test("soft navigation commits once when the browser skips the animation", async () => {
  const skipped = Object.assign(new Error("skipped"), { name: "AbortError" });
  const { calls, navigation } = softNavigation({
    transition(commit) {
      return {
        ready: Promise.reject(skipped), finished: Promise.reject(skipped),
        updateCallbackDone: Promise.resolve().then(() => { commit(); commit(); }),
      };
    },
  });
  assert.equal(await navigation.navigate("/next", { viewTransition: true }), true);
  assert.deepEqual(calls, { transition: 1, body: 1, history: 1, navigate: 1 });
});

test("a superseded transition cannot commit after a newer navigation", async () => {
  let runUpdate!: () => void;
  let started!: () => void;
  const starting = new Promise<void>((resolve) => { started = resolve; });
  const { calls, navigation, env } = softNavigation({
    transition(commit) {
      const updateCallbackDone = new Promise((resolve) => {
        runUpdate = () => resolve(commit());
      });
      started();
      return { updateCallbackDone };
    },
  });
  const first = navigation.navigate("/next", { viewTransition: true });
  await starting;
  assert.equal(await navigation.navigate("/later"), true);
  runUpdate();
  assert.equal(await first, false);
  assert.equal(env.document.body.getAttribute("data-route"), "/later");
  assert.deepEqual(calls, { transition: 1, body: 1, history: 1, navigate: 1 });
});

test("a fragment navigation supersedes a waiting transition without disposing the page", async () => {
  let runUpdate!: () => void;
  let started!: () => void;
  const starting = new Promise<void>((resolve) => { started = resolve; });
  const { env, calls, input, navigation } = softNavigation({
    transition(commit) {
      const updateCallbackDone = new Promise((resolve) => {
        runUpdate = () => resolve(commit());
      });
      started();
      return { updateCallbackDone };
    },
  });
  env.document.title = "Original";
  input.id = "section";
  let disposals = 0;
  env.context.__gosx_dispose_page = () => { disposals++; };

  const first = navigation.navigate("/next", { viewTransition: true });
  await starting;
  assert.equal(await navigation.navigate("/#section"), true);
  runUpdate();
  assert.equal(await first, false);
  assert.equal(disposals, 0);
  assert.equal(env.document.title, "Original");
  assert.equal(env.document.getElementById("section"), input);
  assert.equal(env.context.location.href, "http://localhost:3000/#section");
  assert.deepEqual(calls, { transition: 1, body: 0, history: 1, navigate: 1 });
});

test("a navigation waits for a transition commit that has started disposal", async () => {
  const { env, navigation } = softNavigation({ transition: fakeTransition });
  let finishDisposal!: (() => void) | undefined;
  let started!: () => void;
  const starting = new Promise<void>((resolve) => { started = resolve; });
  env.context.__gosx_dispose_page = () => {
    if (finishDisposal) return;
    return new Promise<void>((resolve) => {
      finishDisposal = resolve;
      started();
    });
  };
  const first = navigation.navigate("/next", { viewTransition: true });
  await starting;
  const second = navigation.navigate("/next#section");
  await flushAsyncWork();
  assert.equal(env.context.location.href, "http://localhost:3000/");
  assert.equal(env.fetchCalls.length, 1);
  finishDisposal!();
  assert.equal(await first, true);
  assert.equal(await second, true);
  assert.equal(env.document.body.getAttribute("data-route"), "/next");
  assert.equal(env.context.location.href, "http://localhost:3000/next#section");
});

test("a throwing DOM update reaches navigation failure without retrying the commit", async () => {
  const broken = new Error("reconciliation failed");
  const { calls, navigation } = softNavigation({
    broken,
    transition(commit) {
      const updateCallbackDone = Promise.resolve().then(commit);
      return { ready: updateCallbackDone.then(() => {}), finished: updateCallbackDone.then(() => {}), updateCallbackDone };
    },
  });
  await assert.rejects(navigation.navigate("/next", { viewTransition: true }), broken);
  assert.deepEqual(calls, { transition: 1, body: 1, history: 0, navigate: 0 });
});
