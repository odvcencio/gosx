// Types that the two desktop page scripts share: the WebView2 message channel
// and the window.gosxDesktop bridge that bridge/bootstrap.ts installs.

interface DesktopWebView {
  postMessage(raw: string): void;
  addEventListener?(type: "message", listener: (event: MessageEvent) => void): void;
}

/** A call on a host service. The host decides which methods exist. */
type DesktopServiceMethod = (payload?: unknown, options?: DesktopCallOptions) => Promise<unknown>;

interface DesktopCallOptions {
  onFrame?: (payload: unknown, envelope: unknown) => void;
}

/** One host service. call takes a method's name; every other name but then is itself a method. */
type DesktopService = Readonly<{
  call(method: string, payload?: unknown, options?: DesktopCallOptions): Promise<unknown>;
  then?: undefined; // So that await does not take a service for a promise.
}> & Readonly<Record<string, DesktopServiceMethod>>;

interface DesktopBridge {
  readonly __gosxDesktopBridge?: boolean;
  readonly __setMethodCapabilities?: (snapshot: unknown) => void;
  readonly service?: (name: string) => DesktopService;
}

interface Window {
  chrome?: { webview?: DesktopWebView };
  readonly gosxDesktop?: DesktopBridge;
}
