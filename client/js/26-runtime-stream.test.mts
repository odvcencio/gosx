// Contract tests for bootstrap-owned streamed-template consumption.
import test from "node:test";
import { hostFragmentScope } from "./host-test-source.ts";
import { transpileRuntimeSource } from "./runtime-source.ts";
import assert from "node:assert/strict";
import vm from "node:vm";

type TelemetryRecord = import("./runtime-test-harness.ts").TelemetryRecord;

const moduleSrc = [
  hostFragmentScope,
  transpileRuntimeSource("../runtime/host/stream.ts"),
].join("\n");

interface StreamFragment { kind: string; targetID: string; }
interface FakeTarget {
  id: string;
  parentNode: { replaced?: { next: StreamFragment; previous: FakeTarget }; replaceChild(next: StreamFragment, previous: FakeTarget): void };
  replaced?: StreamFragment;
  replaceWith(next: StreamFragment): void;
}
interface FakeTemplate {
  content: { cloneNode(): StreamFragment };
  removed?: boolean;
  getAttribute(name: string): string | null;
  remove?(): void;
}

function makeTarget(id: string): FakeTarget {
  return {
    id,
    parentNode: {
      replaceChild(next, previous) {
        this.replaced = { next, previous };
      },
    },
    replaceWith(next) {
      this.replaced = next;
    },
  };
}

function makeTemplate(targetID: string) {
  const content = { cloneNode: () => ({ kind: "fragment", targetID }) };
  const template: FakeTemplate = {
    content,
    getAttribute(name) {
      return name === "data-gosx-stream-target" ? targetID : null;
    },
  };
  template.remove = () => { template.removed = true; };
  return template;
}

interface StreamDOM { replaceFragment(target: FakeTarget, content: StreamFragment): boolean; }
type ConsumeTemplates = (root: object) => number;
interface StreamWindow {
  __gosx: { dom?: StreamDOM; stream?: { consume: ConsumeTemplates } };
  __gosx_mount_stream_templates?: ConsumeTemplates;
  [name: string]: unknown;
}
function runModule(template: FakeTemplate, target: FakeTarget, options: { gosx?: { dom: StreamDOM } } = {}) {
  const events: { type: string }[] = [];
  const telemetry: TelemetryRecord[] = [];
  const document = {
    body: { querySelectorAll: () => [template] },
    documentElement: { querySelectorAll: () => [template] },
    getElementById(id: string) { return id === target.id ? target : null; },
    dispatchEvent(event: { type: string }) { events.push(event); },
  };
  class CustomEvent {
    declare type: string;
    declare detail: unknown;
    constructor(type: string, init: { detail?: unknown } = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  const window: StreamWindow = {
    __gosx: options.gosx || {},
    __gosx_emit(level: string, category: string, message: string, fields: unknown) {
      telemetry.push({ level, category, message, fields });
    },
  };
  const context = { window, document, CustomEvent, console };
  vm.createContext(context);
  vm.runInContext(moduleSrc, context);
  return { context, events, telemetry };
}

test("stream templates replace their target through the bootstrap contract", () => {
  const target = makeTarget("slot-1");
  const template = makeTemplate("slot-1");
  const { context, events, telemetry } = runModule(template, target);

  const consumed = context.window.__gosx_mount_stream_templates!(context.document.body);
  assert.equal(consumed, 1);
  assert.equal(target.replaced!.kind, "fragment");
  assert.equal(template.removed, true);
  assert.equal(events.at(-1)!.type, "gosx:stream:consume");
  assert.equal(telemetry.at(-1)!.message, "stream template consumed");
  assert.equal(context.window.__gosx.stream!.consume, context.window.__gosx_mount_stream_templates);
});

test("stream templates remain pending when their target is not present", () => {
  const target = makeTarget("other-slot");
  const template = makeTemplate("missing-slot");
  const { context } = runModule(template, target);

  assert.equal(context.window.__gosx_mount_stream_templates!(context.document.body), 0);
  assert.equal(target.replaced, undefined);
});

test("stream templates delegate fragment replacement to the core DOM lifecycle", () => {
  const target = makeTarget("slot-1");
  const template = makeTemplate("slot-1");
  const calls: { receivedTarget: FakeTarget; content: StreamFragment }[] = [];
  const { context } = runModule(template, target, {
    gosx: {
      dom: {
        replaceFragment(receivedTarget, content) {
          calls.push({ receivedTarget, content });
          return true;
        },
      },
    },
  });

  assert.equal(context.window.__gosx.stream!.consume(context.document.body), 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].receivedTarget, target);
  assert.equal(calls[0].content.kind, "fragment");
  assert.equal(template.removed, true);
  assert.equal(target.replaced, undefined);
});
