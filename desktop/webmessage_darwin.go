//go:build darwin && !ios && (amd64 || arm64)

package desktop

import "encoding/json"

const darwinMessageHandler = "gosxDesktop"

// Install the same string transport the public bridge uses on Windows, before
// the bridge bootstrap runs. Only the main frame can send messages to Go.
const darwinTransportBootstrap = `(function () {
  var transport = new EventTarget();
  transport.postMessage = function (message) {
    if (typeof message !== "string") throw new TypeError("desktop messages must be strings");
    window.webkit.messageHandlers.gosxDesktop.postMessage(message);
  };
  window.__gosxNativeReceive = function (message) {
    var event = new MessageEvent("message", {data: message});
    transport.dispatchEvent(event);
    if (typeof transport.onmessage === "function") transport.onmessage(event);
  };
  window.chrome = window.chrome || {};
  window.chrome.webview = transport;
})();`

func (a *darwinApp) receiveWebMessage(message uintptr) {
	if message == 0 || !sendBool0(send0(message, objcSel("frameInfo")), objcSel("isMainFrame")) {
		return
	}
	body := send0(message, objcSel("body"))
	if !sendBool1(body, objcSel("isKindOfClass:"), objcClass("NSString")) {
		return
	}
	raw, ok := cfStringToString(body)
	a.mu.Lock()
	callback, closing := a.options.OnWebMessage, a.closing
	options := a.options
	a.mu.Unlock()
	if !ok || callback == nil || closing {
		return
	}
	// The main frame alone is not enough: a link followed out of the
	// packaged app keeps the main frame but changes its origin. Only
	// the host-authorized document origin may reach the bridge.
	if !webMessageSourceAllowed(options, darwinWebMessageSource(message)) {
		return
	}
	callback(raw)
}

// darwinWebMessageSource returns the sending document's URL: the web
// view's current URL, falling back to the frame's request URL.
func darwinWebMessageSource(message uintptr) string {
	if webView := send0(message, objcSel("webView")); webView != 0 {
		if u := send0(webView, objcSel("URL")); u != 0 {
			if source, ok := cfStringToString(send0(u, objcSel("absoluteString"))); ok {
				return source
			}
		}
	}
	frameInfo := send0(message, objcSel("frameInfo"))
	if frameInfo == 0 {
		return ""
	}
	request := send0(frameInfo, objcSel("request"))
	if request == 0 {
		return ""
	}
	u := send0(request, objcSel("URL"))
	if u == 0 {
		return ""
	}
	source, _ := cfStringToString(send0(u, objcSel("absoluteString")))
	return source
}

func (a *darwinApp) PostMessage(message string) error {
	encoded, err := json.Marshal(message)
	if err != nil {
		return err
	}
	return a.ExecuteScript("window.__gosxNativeReceive(" + string(encoded) + ")")
}
