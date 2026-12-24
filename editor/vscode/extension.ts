const vscode = require("vscode");
const { LanguageClient, State, TransportKind } = require("vscode-languageclient/node");

let client: import("vscode-languageclient/node").LanguageClient | undefined;

function activate(context: import("vscode").ExtensionContext) {
  const config = vscode.workspace.getConfiguration("gosx");
  const command = config.get<string>("languageServer.path") || "gosx";
  const extraArgs = config.get<string[]>("languageServer.args") || [];

  const serverOptions = {
    command,
    args: extraArgs.concat(["lsp"]),
    transport: TransportKind.stdio,
    options: {
      cwd: workspaceRoot(),
    },
  };

  const clientOptions = {
    documentSelector: [{ scheme: "file", language: "gosx" }],
    synchronize: {
      fileEvents: vscode.workspace.createFileSystemWatcher("**/*.gsx"),
    },
  };

  client = new LanguageClient(
    "gosx",
    "GoSX Language Server",
    serverOptions,
    clientOptions,
  );

  // Listen before start() so the first run is seen too. deactivate() stops the client.
  sendGoBuffers(context, client);
  // The client reports a failed start to the user itself.
  void client.start().catch(() => {});
}

// The server needs unsaved Go text for references and rename across .gsx and
// .go. Plain notifications keep Go files out of documentSelector, so GoSX does
// not add hover or completion beside the Go extension. A change without a range
// replaces the whole document.
//
// The client restarts a crashed server but reopens only selected documents, so
// send every Go buffer each time the server starts running. While it is down
// nothing is sent; the next start carries the current text.
function sendGoBuffers(context: import("vscode").ExtensionContext, server: import("vscode-languageclient/node").LanguageClient) {
  const isGo = (d: import("vscode").TextDocument) => d.uri.scheme === "file" && d.languageId === "go";
  const send = (method: string, params: unknown) => {
    // A send can lose a race with a crash; the restart repeats the buffer.
    if (server.state === State.Running) void server.sendNotification(method, params).catch(() => {});
  };
  const open = (d: import("vscode").TextDocument) => {
    if (isGo(d)) send("textDocument/didOpen", { textDocument: { uri: d.uri.toString(), languageId: "go", version: d.version, text: d.getText() } });
  };
  context.subscriptions.push(
    server.onDidChangeState(({ newState }) => {
      if (newState === State.Running) vscode.workspace.textDocuments.forEach(open);
    }),
    vscode.workspace.onDidOpenTextDocument(open),
    vscode.workspace.onDidChangeTextDocument(({ document: d }) => {
      if (isGo(d)) send("textDocument/didChange", { textDocument: { uri: d.uri.toString(), version: d.version }, contentChanges: [{ text: d.getText() }] });
    }),
    vscode.workspace.onDidCloseTextDocument((d) => {
      if (isGo(d)) send("textDocument/didClose", { textDocument: { uri: d.uri.toString() } });
    }),
  );
}

function deactivate() {
  if (!client) {
    return undefined;
  }
  return client.stop();
}

function workspaceRoot() {
  const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  if (!folder) {
    return process.cwd();
  }
  return folder.uri.fsPath;
}

module.exports = {
  activate,
  deactivate,
};
