import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../../editor/vscode/extension.js", import.meta.url), "utf8");

interface Doc { uri: { scheme: string; toString(): string }; languageId: string; version: number; getText(): string }
type Listener = (value: never) => void;

const doc = (name: string, languageId: string, text: string): Doc =>
  ({ uri: { scheme: "file", toString: () => "file:///" + name }, languageId, version: 1, getText: () => text });

// vscode-languageclient's State values.
const State = { Stopped: 1, Running: 2, Starting: 3 };
type StateListener = (change: { newState: number }) => void;

// boot runs the built extension against a stand-in editor and language client.
function boot(documents: Doc[], start: () => Promise<void> = () => Promise.resolve()) {
  // sent holds the notifications each server process received, oldest first.
  const sent: [string, any][] = [];
  const listeners: Record<string, Listener> = {};
  const listen = (name: string) => (listener: Listener) => { listeners[name] = listener; return { dispose() {} }; };
  let selector: unknown;
  let client!: LanguageClient;
  class LanguageClient {
    state = State.Stopped;
    watchers: StateListener[] = [];
    constructor(_id: string, _name: string, _server: unknown, options: { documentSelector: unknown }) { selector = options.documentSelector; client = this; }
    onDidChangeState(listener: StateListener) { this.watchers.push(listener); return { dispose() {} }; }
    change(newState: number) { this.state = newState; this.watchers.forEach((listener) => listener({ newState })); }
    start() {
      this.change(State.Starting);
      return start().then(() => this.change(State.Running), (error) => { this.change(State.Stopped); throw error; });
    }
    stop() { return Promise.resolve(); }
    sendNotification(method: string, params: unknown) {
      if (this.state !== State.Running) return Promise.reject(new Error("server is not running"));
      sent.push([method, params]);
      return Promise.resolve();
    }
  }
  const vscode = {
    workspace: {
      getConfiguration: () => ({ get: () => undefined }),
      createFileSystemWatcher: () => ({ dispose() {} }),
      workspaceFolders: undefined,
      textDocuments: documents,
      onDidOpenTextDocument: listen("open"),
      onDidChangeTextDocument: listen("change"),
      onDidCloseTextDocument: listen("close"),
    },
  };
  const module = { exports: {} as { activate(context: { subscriptions: unknown[] }): void } };
  vm.runInNewContext(source, {
    module,
    process: { cwd: () => "/work" },
    require: (id: string) => id === "vscode" ? vscode : { LanguageClient, State, TransportKind: { stdio: 0 } },
  });
  module.exports.activate({ subscriptions: [] });
  return {
    client,
    selector: () => JSON.parse(JSON.stringify(selector)),
    emit: (name: string, value: unknown) => listeners[name]?.(value as never),
    received: () => JSON.parse(JSON.stringify(sent.splice(0).map(([method, params]) => [method, params.textDocument.uri, params.textDocument.text ?? params.contentChanges?.[0].text ?? null]))),
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

// The server only sees unsaved Go text if the client sends it. Go files stay
// out of the document selector so GoSX does not compete with the Go extension.
test("the VS Code client mirrors Go buffers to the language server", async () => {
  const editor = boot([doc("open.go", "go", "package a"), doc("page.gsx", "gosx", "package a")]);
  await settle();
  editor.emit("open", doc("new.go", "go", "package b"));
  editor.emit("change", { document: doc("new.go", "go", "package c") });
  editor.emit("change", { document: doc("page.gsx", "gosx", "ignored") });
  editor.emit("close", doc("new.go", "go", ""));
  await settle();

  assert.deepEqual(editor.received(), [
    ["textDocument/didOpen", "file:///open.go", "package a"],
    ["textDocument/didOpen", "file:///new.go", "package b"],
    ["textDocument/didChange", "file:///new.go", "package c"],
    ["textDocument/didClose", "file:///new.go", null],
  ]);
  assert.deepEqual(editor.selector(), [{ scheme: "file", language: "gosx" }]);
});

// A restarted server has only the disk text. A rename would then edit unsaved
// Go code at the wrong lines, so every open buffer is sent again.
test("a restarted language server receives the unsaved Go buffers again", async () => {
  let text = "package a";
  const unsaved: Doc = { ...doc("label.go", "go", ""), getText: () => text };
  const editor = boot([unsaved]);
  await settle();
  assert.deepEqual(editor.received(), [["textDocument/didOpen", "file:///label.go", "package a"]]);

  editor.client.change(State.Stopped);
  text = "package a // unsaved";
  editor.emit("change", { document: unsaved });
  await settle();
  assert.deepEqual(editor.received(), [], "nothing is sent while the server is down");

  editor.client.change(State.Starting);
  editor.client.change(State.Running);
  await settle();
  assert.deepEqual(editor.received(), [["textDocument/didOpen", "file:///label.go", "package a // unsaved"]]);
});

// Without a gosx binary the client never runs, so edits must not be sent.
// node:test fails this on any unhandled rejection.
test("a language server that cannot start receives nothing and leaves no rejection", async () => {
  const editor = boot([doc("open.go", "go", "package a")], () => Promise.reject(new Error("spawn gosx ENOENT")));
  await settle();
  editor.emit("open", doc("new.go", "go", "package b"));
  editor.emit("change", { document: doc("new.go", "go", "package c") });
  editor.emit("close", doc("new.go", "go", ""));
  await settle();
  assert.deepEqual(editor.received(), []);
});
