# Architecture

Deckwand has three parts that talk over WebSockets, using the message types in [protocol.ts](../packages/protocol/src/protocol.ts).

```
 Chrome on your computer                     Node.js server                 Phone
┌───────────────────────────┐   WebSocket   ┌──────────────┐  WebSocket   ┌──────────────┐
│ Google Slides tab         │◄─────────────►│ relay +      │◄────────────►│ PWA          │
│  └ content script + page  │  state, deck, │ pairing +    │  state, deck │ (installable │
│    bridge (drives Slides) │  images,      │ image cache  │  commands    │  web app)    │
│ Extension service worker  │  commands     │ serves PWA   │◄── HTTP ─────│ slide images │
└───────────────────────────┘               └──────────────┘              └──────────────┘
```

## Driving Google Slides

A content script runs on `docs.google.com/presentation/*`. Slides only reacts to keyboard events whose legacy `keyCode` is set, which a content script cannot do from its isolated world. So a second, tiny script runs in the page's own context ([page-bridge.ts](../apps/extension/src/page-bridge.ts)) and sends the events:

| Command | How it's done |
| --- | --- |
| Start | Clicks the editor's **Slideshow** button (falls back to Ctrl+F5). |
| Start from slide 1 | Ctrl+Shift+F5 (falls back to Slideshow, then Home). |
| Next / Previous | → / ← in the slideshow frame. |
| Stop | Esc in the slideshow frame. |

The slide on screen is read from the slideshow frame's SVG, whose first group's id is the slide's object id. It falls back to the editor URL (`#slide=id.…`). Neither depends on the Slides UI language. All Slides DOM knowledge is in [slides-dom.ts](../apps/extension/src/slides-dom.ts); if Google changes the page, that is the file to update.

## Notes and slide order

They come from Google's own PowerPoint export (the *File → Download* URL), fetched with your session. Google names each notes shape `Google Shape;N;<slideId>:notes`, which ties notes to slide ids. Only the XML parts of the file are decompressed. See [deck.ts](../apps/extension/src/deck.ts).

## Several Google accounts

Google answers a download for an account that can't open the file with a web page instead of the file. The extension then tries each signed-in account (`authuser` 0–5) and remembers the one that works for that presentation. Rate limits (HTTP 429) are retried with a back-off. When the slideshow starts, only the notes are read again; all images are downloaded again only on **Reload**. If a refresh fails, the last notes stay in use and are marked as possibly out of date.

## Slide images

They come from the per-slide PNG export. They are re-encoded as ~1280 px JPEGs, the slides around the current one first, and uploaded to the server. The phone loads them over HTTP with cache-forever, content-addressed URLs.

## Fullscreen

When the slideshow is started from the phone there is no click in Chrome, so Chrome refuses the page's fullscreen request. The extension makes the browser window fullscreen instead, and restores it when the slideshow ends. You can turn this off in Settings.

## Pairing and security

- The extension gets a session id and a secret from the server and keeps them.
- Phones pair with a 6-digit code; wrong codes are rate-limited per IP.
- After pairing, a phone holds a token derived from the secret (HMAC). Phones therefore stay paired across server restarts: the server re-creates the session when the extension reconnects.
- **Unpair all phones** rotates the secret.
- Image URLs carry the token, and pages are sent with `Referrer-Policy: no-referrer`.
- The server keeps everything in memory and stores nothing on disk.

## Service-worker lifetime

MV3 workers may be stopped at any time. The extension sends a ping every 20 s, which keeps the worker alive while connected (Chrome 116+), and a 30-second alarm restores the connection after a restart. Its state is kept in `chrome.storage.session`.

## Where things are

```
packages/protocol/src/protocol.ts   message types and helpers shared by all parts

apps/server/src/
  index.ts          HTTP(S) + WebSocket server entry
  hub.ts            pairing, relaying, commands
  sessions.ts       sessions, tokens, image cache
  http.ts           image endpoint, phone app hosting, security headers

apps/extension/src/
  background.ts     service worker: tab tracking, deck, images, server link
  content.ts        reports slideshow state from the Slides tab
  page-bridge.ts    runs commands in the page's own context
  slides-dom.ts     everything known about the Slides DOM
  google-export.ts  downloads from Google, across signed-in accounts
  deck.ts           PPTX export -> slides + notes
  images.ts         PNG export -> JPEG previews, prioritised upload
  popup.ts          toolbar popup (pairing QR, status, settings)

apps/pwa/src/
  main.ts           the remote's UI
  client.ts         WebSocket client with reconnects
  sw.ts             service worker (app shell cache)
```
