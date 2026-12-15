# Slides Remote

Control Google Slides from your phone. Start and stop the slideshow, go to the next or previous slide, and see the speaker notes and the current, previous and next slides while you present.

```
 Chrome on your computer                     Node.js server                 Phone
┌───────────────────────────┐   WebSocket   ┌──────────────┐  WebSocket   ┌──────────────┐
│ Google Slides tab         │◄─────────────►│ relay +      │◄────────────►│ PWA          │
│  └ content script + page  │  state, deck, │ pairing +    │  state, deck │ (installable │
│    bridge (drives Slides) │  images,      │ image cache  │  commands    │  web app)    │
│ Extension service worker  │  commands     │ serves PWA   │◄── HTTP ─────│ slide images │
└───────────────────────────┘               └──────────────┘              └──────────────┘
```

| Part | Folder | What it does |
| --- | --- | --- |
| Chrome extension (MV3, TypeScript) | [extension/](extension/) | Watches the Google Slides tab, reads notes and slide images, and runs the commands sent from the phone. |
| Server (Node.js, TypeScript) | [server/](server/) | Pairs phones with the extension, relays state and commands, caches slide images, and serves the phone app. |
| Phone app (PWA, TypeScript) | [pwa/](pwa/) | The remote: buttons, swipe, speaker notes, slide previews and a talk timer. |
| Shared protocol | [shared/src/protocol.ts](shared/src/protocol.ts) | Message types used by all three parts. |

The extension works through your normal Google login in Chrome: you don't need a Google Cloud project, API key or OAuth setup.

## Quick start

You need Node.js 22.9 or newer and Google Chrome 116 or newer.

1. **Install and build**

   ```sh
   npm install
   npm run build
   ```

2. **Start the server**

   ```sh
   npm start
   ```

   It prints the addresses to use:

   ```
   Slides Remote server listening on http://0.0.0.0:8737
     Extension "Server URL":  http://localhost:8737
     Phone app:               http://192.168.1.20:8737
   ```

   On Windows, allow Node.js through the firewall on private networks when asked, so the phone can reach it.

3. **Load the extension**: open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose the `extension/dist` folder. Pin the extension to the toolbar.

4. **Open a presentation** in Google Slides (`docs.google.com/presentation/...`).

5. **Pair your phone**: click the extension icon. Scan the QR code with the phone's camera, or open the address shown and type the 6-digit code. The phone and computer must be on the same network (or see [HTTPS for the phone](#https-for-the-phone) for a tunnel).

6. **Present**: tap **Start slideshow** on the phone. Use **Next**, the **back** arrow, or swipe on the slide. **Stop slideshow** asks for a second tap so a stray touch can't end your talk.

The phone stays paired. Next time, open the app (or the bookmark) and it reconnects by itself.

### On the phone

- The current slide is shown large, with the previous and next slides below it. Skipped slides are left out, as in the slideshow.
- Speaker notes scroll on their own. **A−** and **A+** change the text size, which is remembered.
- Two timers at the top: **Total** counts from the moment the slideshow starts (each start resets it), and **Slide** counts the time on the current slide, restarting at every slide change. Both stop when the slideshow ends. Tap them twice to reset.
- The screen stays on while you're connected (needs HTTPS, see below).
- A Bluetooth keyboard or presentation clicker paired with the phone works too: → / PgDn / Space for next, ← / PgUp for previous.
- The **⋯** menu has: a switch to turn swiping on the slide on or off (remembered on the phone), go to slide 1, reload notes and previews (after you edit the deck), and unpair.
- **Next** and **Previous** work like a clicker: they also step through animations.

### In the extension popup

- Connection status, the pairing QR code and code, and how many phones are connected.
- **Unpair all phones**: makes a new code and disconnects every paired phone.
- **Control this tab**: when several Slides tabs are open, choose which one the phone controls. Otherwise the extension follows the Slides tab you're using, and never switches away from a running slideshow.
- **Reload**: re-reads notes and slide images.
- **Settings**: the server URL; turning the connection on or off; "Fill the screen when the slideshow is started from the phone".

## HTTPS for the phone

The remote works in the phone's browser over plain `http://` on your network. But to **install it as an app** and **keep the screen on**, browsers require `https://`. Three ways to get it:

**A. Cloudflare Tunnel (easiest, works from any network)**

```sh
cloudflared tunnel --url http://localhost:8737
```

Copy the `https://….trycloudflare.com` address it prints, and start the server with it:

```sh
# macOS / Linux
PUBLIC_URL=https://xxxx.trycloudflare.com TRUST_PROXY=1 npm start
# Windows PowerShell
$env:PUBLIC_URL="https://xxxx.trycloudflare.com"; $env:TRUST_PROXY="1"; npm start
```

The QR code then points to the tunnel. The extension can keep using `http://localhost:8737`. Quick tunnels get a new address each run; a named tunnel or `ngrok` with a fixed domain avoids re-pairing. Anyone with the address can open the page, but they can't control anything without your pairing code.

**B. Local certificate with [mkcert](https://github.com/FiloSottile/mkcert) (same network only)**

```sh
mkcert -install
mkdir certs
mkcert -cert-file certs/cert.pem -key-file certs/key.pem localhost 192.168.1.20   # your LAN IP
```

Then create `server/.env` with `TLS_CERT=../certs/cert.pem` and `TLS_KEY=../certs/key.pem`. Set the extension's server URL to `https://localhost:8737`. Install mkcert's root certificate on the phone (`mkcert -CAROOT` shows where it is; on iOS also enable it under *Settings → General → About → Certificate Trust Settings*).

**C. Deploy the server** anywhere Node.js runs, behind an HTTPS reverse proxy. Set `PUBLIC_URL` and `TRUST_PROXY=1`, and set the extension's server URL to the public address.

## Configuration

Server settings are environment variables, or put them in `server/.env` (see [server/.env.example](server/.env.example)).

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8737` | Port to listen on. |
| `HOST` | `0.0.0.0` | Interface to listen on. |
| `PUBLIC_URL` | LAN address | Address encoded in the pairing QR code. |
| `TRUST_PROXY` | off | Trust `X-Forwarded-For` / `X-Forwarded-Proto` (behind a proxy or tunnel). |
| `TLS_CERT`, `TLS_KEY` | none | PEM files to serve HTTPS directly. |
| `SESSION_TTL_HOURS` | `24` | Forget sessions with no connected client after this long. |
| `PWA_DIR` | `pwa/dist` | Where the built phone app is. |

## How it works

**Driving Google Slides.** A content script runs on `docs.google.com/presentation/*`. Slides only reacts to keyboard events whose legacy `keyCode` is set, which a content script cannot do from its isolated world. So a second, tiny script runs in the page's own context ([page-bridge.ts](extension/src/page-bridge.ts)) and sends the events:

| Command | How it's done |
| --- | --- |
| Start | Clicks the editor's **Slideshow** button (falls back to Ctrl+F5). |
| Start from slide 1 | Ctrl+Shift+F5 (falls back to Slideshow, then Home). |
| Next / Previous | → / ← in the slideshow frame. |
| Stop | Esc in the slideshow frame. |

The slide on screen is read from the slideshow frame's SVG, whose first group's id is the slide's object id. It falls back to the editor URL (`#slide=id.…`). Neither depends on the Slides UI language. All Slides DOM knowledge is in [slides-dom.ts](extension/src/slides-dom.ts); if Google changes the page, that is the file to update.

**Notes and slide order** come from Google's own PowerPoint export (the *File → Download* URL), fetched with your session. Google names each notes shape `Google Shape;N;<slideId>:notes`, which ties notes to slide ids. Only the XML parts of the file are decompressed. See [deck.ts](extension/src/deck.ts).

**Several Google accounts.** Google answers a download for an account that can't open the file with a web page instead of the file. The extension then tries each signed-in account (`authuser` 0–5) and remembers the one that works for that presentation. Rate limits (HTTP 429) are retried with a back-off. When the slideshow starts, only the notes are read again; all images are downloaded again only on **Reload**. If a refresh fails, the last notes stay in use and are marked as possibly out of date.

**Slide images** come from the per-slide PNG export. They are re-encoded as ~1280 px JPEGs, the slides around the current one first, and uploaded to the server. The phone loads them over HTTP with cache-forever, content-addressed URLs.

**Fullscreen.** When the slideshow is started from the phone there is no click in Chrome, so Chrome refuses the page's fullscreen request. The extension makes the browser window fullscreen instead, and restores it when the slideshow ends. You can turn this off in Settings.

**Pairing and security.**
- The extension gets a session id and a secret from the server and keeps them.
- Phones pair with a 6-digit code; wrong codes are rate-limited per IP.
- After pairing, a phone holds a token derived from the secret (HMAC). Phones therefore stay paired across server restarts: the server re-creates the session when the extension reconnects.
- **Unpair all phones** rotates the secret.
- Image URLs carry the token, and pages are sent with `Referrer-Policy: no-referrer`.
- The server keeps everything in memory and stores nothing on disk.

**Service-worker lifetime.** MV3 workers may be stopped at any time. The extension sends a ping every 20 s, which keeps the worker alive while connected (Chrome 116+), and a 30-second alarm restores the connection after a restart. Its state is kept in `chrome.storage.session`.

### Limitations

- The presentation must be open in the Slides **editor** tab (`/edit`). The standalone `/present` and published (`/pub`) pages are only partly supported.
- Notes and previews need permission to download the file. If the owner disabled downloading for viewers, the remote still controls the slideshow but shows no notes or previews.
- **Next** steps through animations, so the slide number changes only when the slide does.
- Speaker notes are plain text (bullets and line breaks kept; no bold, links or colors).

## Development

```sh
npm run dev        # rebuilds server, extension and PWA on change
npm run typecheck  # TypeScript checks for every package
npm test           # server end-to-end tests + PPTX parser tests
npm run icons      # regenerate all icons (scripts/generate-icons.ts)
```

- After an extension rebuild, click the reload icon for the extension on `chrome://extensions`. Already-open Slides tabs get the new content script automatically.
- `npm run serve -w pwa` runs the phone app with hot reload on Vite's port, proxying `/ws` and `/api` to the server.
- The server tests start the real server process and play both the extension and the phone over WebSockets.

```
shared/src/protocol.ts      message types and helpers shared by all parts
server/src/index.ts         HTTP(S) + WebSocket server entry
server/src/hub.ts           pairing, relaying, commands
server/src/sessions.ts      sessions, tokens, image cache
server/src/http.ts          image endpoint, PWA hosting, security headers
extension/src/background.ts service worker: tab tracking, deck, images, server link
extension/src/content.ts    reports slideshow state from the Slides tab
extension/src/page-bridge.ts runs commands in the page's own context
extension/src/slides-dom.ts everything known about the Slides DOM
extension/src/deck.ts       PPTX export → slides + notes
extension/src/images.ts     PNG export → JPEG previews, prioritised upload
extension/src/popup.ts      toolbar popup (pairing QR, status, settings)
pwa/src/main.ts             the remote UI
pwa/src/client.ts           WebSocket client with reconnects
pwa/src/sw.ts               service worker (app shell cache)
```

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Popup says **Offline** | Start the server (`npm start`), and check the server URL in the popup's Settings. |
| Phone can't open the address | Same Wi-Fi? Firewall allows Node.js on private networks? Some guest networks block devices from reaching each other: use a tunnel. |
| The phone shows the wrong slide or nothing | Reload the Google Slides tab once (for tabs opened before the extension was installed or updated). |
| "No signed-in Google account … could download this presentation" | Sign in, in this Chrome profile, to the Google account that can open the deck, and make sure downloading isn't turned off for it. The service worker console (`chrome://extensions` → *service worker*) logs each attempt with its HTTP status. |
| Previews are missing for new slides | **⋯ → Reload notes and previews** on the phone, or **Reload** in the popup. |
| Port 8737 is busy | Set `PORT` (server) and change the server URL in the extension's Settings. |
