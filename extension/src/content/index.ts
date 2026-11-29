import type { TabMessage } from "../types/messages";
import { DomHighlighter } from "./highlighter";
import { FloatingPillPlayer } from "./ui/player";

let playerInstance: FloatingPillPlayer | null = null;
let cachedSelectionText = "";
let cachedSelectionRanges: Range[] = [];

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

function snapshotLiveSelection(): { text: string; ranges: Range[] } {
  const selection = window.getSelection();
  const text = selection?.toString().trim() ?? "";
  if (text.length < 2) {
    return { text: "", ranges: [] };
  }
  const ranges = DomHighlighter.cloneLiveSelectionRanges();
  cachedSelectionText = text;
  cachedSelectionRanges = ranges;
  return { text, ranges };
}

function handleTextSelectionEvent(event: Event): void {
  if (playerInstance && playerInstance.isEventInsidePlayer(event)) {
    return;
  }
  if (isEditableElement(event.target)) {
    return;
  }

  window.setTimeout(() => {
    const { text, ranges } = snapshotLiveSelection();
    if (!text) {
      return;
    }
    getPlayer().stageSelectedText(text, ranges);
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

// Capture selection right before context menu opens so ranges remain intact
document.addEventListener(
  "contextmenu",
  (event: MouseEvent) => {
    if (playerInstance && playerInstance.isEventInsidePlayer(event)) {
      return;
    }
    if (!isEditableElement(event.target)) {
      snapshotLiveSelection();
    }
  },
  { passive: true }
);

chrome.runtime.onMessage.addListener((message: TabMessage) => {
  if (
    message &&
    typeof message === "object" &&
    message.type === "CONTEXT_MENU_READ" &&
    typeof message.text === "string"
  ) {
    const cleaned = message.text.trim();
    const live = snapshotLiveSelection();
    const ranges =
      live.text === cleaned && live.ranges.length > 0
        ? live.ranges
        : cachedSelectionText === cleaned
          ? cachedSelectionRanges
          : live.ranges;

    void getPlayer().readTextImmediately(cleaned, ranges);
  }
});
