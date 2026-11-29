import type { TabMessage } from "../types/messages";
import { FloatingPillPlayer } from "./ui/player";

let playerInstance: FloatingPillPlayer | null = null;

function getPlayer(): FloatingPillPlayer {
  if (!playerInstance) {
    playerInstance = new FloatingPillPlayer();
  }
  return playerInstance;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  return target.isContentEditable;
}

function handleTextSelectionEvent(event: Event): void {
  if (playerInstance && playerInstance.isEventInsidePlayer(event)) {
    return;
  }
  if (isEditableElement(event.target)) {
    return;
  }

  window.setTimeout(() => {
    const selection = window.getSelection();
    const selectedText = selection?.toString().trim() ?? "";
    if (selectedText.length < 2) {
      return;
    }

    getPlayer().stageSelectedText(selectedText);
  }, 15);
}

document.addEventListener("mouseup", handleTextSelectionEvent, {
  passive: true,
});

document.addEventListener("keyup", (event: KeyboardEvent) => {
  if (event.shiftKey) {
    handleTextSelectionEvent(event);
  }
});

chrome.runtime.onMessage.addListener((message: TabMessage) => {
  if (
    message &&
    typeof message === "object" &&
    message.type === "CONTEXT_MENU_READ" &&
    typeof message.text === "string"
  ) {
    void getPlayer().readTextImmediately(message.text);
  }
});
