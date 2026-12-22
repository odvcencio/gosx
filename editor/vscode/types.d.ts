// Declarations for the VS Code and language client APIs that extension.ts
// uses. The repository type check runs without the extension's node_modules.

declare module "vscode" {
  export interface Disposable {
    dispose(): void;
  }
  export interface ExtensionContext {
    subscriptions: Disposable[];
  }
  export interface FileSystemWatcher extends Disposable {}
  export interface TextDocument {
    uri: { scheme: string; toString(): string };
    languageId: string;
    version: number;
    getText(): string;
  }
  type Event<T> = (listener: (value: T) => void) => Disposable;
  export const workspace: {
    getConfiguration(section: string): { get<T>(key: string): T | undefined };
    createFileSystemWatcher(glob: string): FileSystemWatcher;
    workspaceFolders: readonly { uri: { fsPath: string } }[] | undefined;
    textDocuments: readonly TextDocument[];
    onDidOpenTextDocument: Event<TextDocument>;
    onDidChangeTextDocument: Event<{ document: TextDocument }>;
    onDidCloseTextDocument: Event<TextDocument>;
  };
}

declare module "vscode-languageclient/node" {
  import type { Disposable, FileSystemWatcher } from "vscode";

  export enum TransportKind {
    stdio = 0,
  }
  export interface ServerOptions {
    command: string;
    args?: string[];
    transport?: TransportKind;
    options?: { cwd?: string };
  }
  export interface LanguageClientOptions {
    documentSelector?: { scheme: string; language: string }[];
    synchronize?: { fileEvents?: FileSystemWatcher };
  }
  export enum State {
    Stopped = 1,
    Running = 2,
    Starting = 3,
  }
  export class LanguageClient {
    readonly state: State;
    onDidChangeState(listener: (change: { oldState: State; newState: State }) => void): Disposable;
    constructor(id: string, name: string, serverOptions: ServerOptions, clientOptions: LanguageClientOptions);
    start(): Promise<void>;
    stop(): Promise<void>;
    sendNotification(method: string, params: unknown): Promise<void>;
  }
}

// The Node globals the extension host provides.
declare function require(id: "vscode"): typeof import("vscode");
declare function require(id: "vscode-languageclient/node"): typeof import("vscode-languageclient/node");
declare const module: { exports: object };
declare const process: { cwd(): string };
