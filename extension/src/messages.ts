/** Messages between the extension's own parts (content script, popup, service worker). */
import type { DeckStatus, RemoteCommand } from '../../shared/src/protocol.js';

/** Commands the content script executes inside the Slides tab. */
export type TabCommand = Exclude<RemoteCommand, 'refresh'>;

export interface TabState {
  presentationId: string | null;
  authUser: string | null;
  title: string;
  presenting: boolean;
  currentSlideId: string | null;
  /** The page itself is in fullscreen (document.fullscreenElement). */
  documentFullscreen: boolean;
  filmstripIds: string[];
  /** The tab is visible and focused: used to follow the Slides tab you work in. */
  focused: boolean;
}

export interface CommandResult {
  ok: boolean;
  error?: string;
}

export type ContentToBackground = { kind: 'tab-state'; state: TabState };

export type BackgroundToContent = { kind: 'run-command'; command: TabCommand } | { kind: 'get-state' };

export type ConnectionStatus = 'disabled' | 'connecting' | 'online' | 'offline';

export interface Settings {
  serverUrl: string;
  enabled: boolean;
  /** Make the browser window fullscreen while the slideshow runs if the page itself is not. */
  fullscreenWindow: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  serverUrl: 'http://localhost:8737',
  enabled: true,
  fullscreenWindow: true,
};

export interface PopupStatus {
  settings: Settings;
  connection: ConnectionStatus;
  connectionError: string | null;
  pairCode: string | null;
  remoteUrl: string | null;
  remotes: number;
  attachedTabId: number | null;
  title: string | null;
  presenting: boolean;
  slideCount: number;
  currentIndex: number | null;
  imagesReady: number;
  deckStatus: DeckStatus;
  deckError: string | null;
  /** When the notes on hand were read (they stay usable if a later refresh fails). */
  deckLoadedAt: number | null;
}

export type PopupToBackground =
  | { kind: 'popup-status' }
  | { kind: 'popup-save-settings'; settings: Settings }
  | { kind: 'popup-attach-tab'; tabId: number }
  | { kind: 'popup-reset-pairing' }
  | { kind: 'popup-refresh-deck' };

/** Broadcast by the service worker so an open popup re-renders. */
export type BackgroundBroadcast = { kind: 'status-changed' };

/** DOM event names used between content.ts (isolated world) and page-bridge.ts (MAIN world). */
export const BRIDGE_COMMAND_EVENT = '__slides_remote_command';
export const BRIDGE_RESULT_EVENT = '__slides_remote_result';

export interface BridgeCommand {
  id: string;
  command: TabCommand;
}
export interface BridgeResult extends CommandResult {
  id: string;
}
