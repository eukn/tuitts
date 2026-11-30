/**
 * Cross-browser WebExtension API compatibility shim for Chrome, Firefox Desktop,
 * and Firefox for Android (IronFox).
 */

interface GlobalWithBrowser {
  browser?: typeof chrome;
  chrome?: typeof chrome;
}

const globalScope = globalThis as unknown as GlobalWithBrowser;

export const hasBrowserPromiseApi = typeof globalScope.browser !== "undefined";

export const ext: typeof chrome = (globalScope.browser ??
  globalScope.chrome) as typeof chrome;

/**
 * Registers a cross-browser runtime message listener that supports returning
 * Promises in Firefox (`browser.runtime.onMessage`) and `sendResponse` + `return true`
 * in Chromium (`chrome.runtime.onMessage`).
 */
export function addRuntimeMessageListener<TMessage, TResponse>(
  handler: (
    message: TMessage,
    sender: chrome.runtime.MessageSender
  ) => Promise<TResponse> | TResponse | undefined
): void {
  if (hasBrowserPromiseApi) {
    ext.runtime.onMessage.addListener(
      (message: unknown, sender: chrome.runtime.MessageSender) => {
        const result = handler(message as TMessage, sender);
        if (result === undefined) {
          return false;
        }
        return Promise.resolve(result) as unknown as boolean;
      }
    );
    return;
  }

  ext.runtime.onMessage.addListener(
    (
      message: unknown,
      sender: chrome.runtime.MessageSender,
      sendResponse: (response: TResponse) => void
    ) => {
      const result = handler(message as TMessage, sender);
      if (result === undefined) {
        return false;
      }
      if (result instanceof Promise) {
        void result.then(sendResponse);
        return true;
      }
      sendResponse(result);
      return false;
    }
  );
}
