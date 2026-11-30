import type { TabActionResponse, TabMessage } from "../types/messages";
import { addRuntimeMessageListener } from "../utils/ext";
import { DomHighlighter } from "./highlighter";
import { FloatingPillPlayer } from "./ui/player";

let playerInstance: FloatingPillPlayer | null = null;
let cachedSelectionText = "";
let cachedSelectionRanges: Range[] = [];
let selectionDebounceTimer: number | null = null;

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
  }, 25);
}

document.addEventListener("mouseup", handleTextSelectionEvent, {
  passive: true,
});

// Mobile touch selection support (Firefox Android / IronFox)
document.addEventListener("touchend", handleTextSelectionEvent, {
  passive: true,
});

document.addEventListener("keyup", (event: KeyboardEvent) => {
  if (event.shiftKey) {
    handleTextSelectionEvent(event);
  }
});

// Keep cached selection ranges fresh when adjusting mobile selection handles
document.addEventListener(
  "selectionchange",
  () => {
    if (selectionDebounceTimer !== null) {
      window.clearTimeout(selectionDebounceTimer);
    }
    selectionDebounceTimer = window.setTimeout(() => {
      if (!isEditableElement(document.activeElement)) {
        snapshotLiveSelection();
      }
    }, 80);
  },
  { passive: true }
);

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

addRuntimeMessageListener<TabMessage, TabActionResponse>((message) => {
  if (!message || typeof message !== "object" || !("type" in message)) {
    return undefined;
  }

  if (message.type === "CONTEXT_MENU_READ") {
    return (async (): Promise<TabActionResponse> => {
      const cleaned = message.text.trim();
      const live = snapshotLiveSelection();
      const ranges =
        live.text === cleaned && live.ranges.length > 0
          ? live.ranges
          : cachedSelectionText === cleaned
            ? cachedSelectionRanges
            : live.ranges;

      const ok = await getPlayer().readTextImmediately(cleaned, ranges);
      return ok
        ? { ok: true }
        : { ok: false, error: "Nothing speakable selected." };
    })();
  }

  if (message.type === "POPUP_READ_SELECTION") {
    return (async (): Promise<TabActionResponse> => {
      const live = snapshotLiveSelection();
      const text = live.text || cachedSelectionText;
      const ranges =
        live.text && live.ranges.length > 0
          ? live.ranges
          : cachedSelectionRanges;

      if (!text) {
        return {
          ok: false,
          error: "Select text on the page first, or tap Read Page.",
        };
      }

      const started = await getPlayer().readTextImmediately(text, ranges);
      return started
        ? { ok: true }
        : { ok: false, error: "Selected block contains no speakable text." };
    })();
  }

  if (message.type === "POPUP_READ_PAGE") {
    return (async (): Promise<TabActionResponse> => {
      const started = await getPlayer().readReadablePageImmediately();
      return started
        ? { ok: true }
        : { ok: false, error: "No readable article content found on this page." };
    })();
  }

  return undefined;
});
