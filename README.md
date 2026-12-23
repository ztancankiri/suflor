<div align="center">

<img src="apps/pwa/public/icons/icon-192.png" width="88" alt="">

# Suflor

**Your slides and speaker notes, whispered to your phone.**

![TypeScript](https://img.shields.io/badge/TypeScript-3178c6?logo=typescript&logoColor=white)
![Chrome 116+](https://img.shields.io/badge/Chrome-116%2B-4285f4?logo=googlechrome&logoColor=white)
![Node.js 22.9+](https://img.shields.io/badge/Node.js-22.9%2B-5fa04e?logo=nodedotjs&logoColor=white)
![Installable PWA](https://img.shields.io/badge/PWA-installable-5a0fc8?logo=pwa&logoColor=white)

<img src="docs/images/phone-portrait.png" width="270" alt="The phone app while presenting: current slide, previous and next slides, speaker notes and controls">
&nbsp;&nbsp;
<img src="docs/images/popup.png" width="300" alt="The extension popup with the pairing QR code and code">

</div>

Suflor lets you control Google Slides from your phone and read your speaker notes there while you present. It is named after the *suflör*, Turkish for the theatre prompter who whispers actors their lines.

It is a Chrome extension, a phone web app and a small server you run yourself. It uses the Google login you already have in Chrome, so there is no Google Cloud project, API key or OAuth setup.

## Features

- **Full control:** start and stop the slideshow, and go to the next or previous slide with buttons or a swipe.
- **Speaker notes:** adjustable text size, scrolling separately from the slides.
- **Slide previews:** the current, previous and next slides.
- **Two timers:** total time, and time on the current slide.
- **Quick pairing:** scan a QR code or type six digits. The phone then reconnects by itself.
- **Portrait and landscape:** installable on the home screen, and it keeps the screen on.
- **Self-hosted:** the server keeps your slides and notes in memory only and writes nothing to disk.

<div align="center">
<img src="docs/images/phone-landscape.png" width="620" alt="The phone app in landscape, with the slide on the left and speaker notes on the right">
</div>

## Quick start

You need [Node.js](https://nodejs.org) 22.9 or newer and Google Chrome 116 or newer.

1. **Build and start.** In a copy of this repository:

   ```sh
   npm install
   npm run build
   npm start
   ```

   On Windows, allow Node.js through the firewall on private networks when asked, so the phone can reach it.

2. **Load the extension.** Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose `apps/extension/dist`. Pin Suflor to the toolbar.

3. **Open a presentation** in Google Slides.

4. **Pair your phone.** Click the Suflor icon and scan the QR code. The phone and the computer must be on the same network, unless you use a tunnel.

5. **Present.** Tap **Start slideshow** on the phone.

### HTTPS for the phone

The remote works in the phone's browser over plain `http://`. To **install it as an app** and **keep the screen on**, browsers require `https://`. [Setting up HTTPS](docs/https.md) covers a Cloudflare Tunnel, a local certificate and Docker.

## Using it

**On the phone**

- **Next** and **Previous** work like a clicker: they also step through animations.
- **Stop slideshow** needs a second tap, so a stray touch can't end your talk.
- The timers restart with each slideshow. Tap them twice to reset them yourself.
- The **⋯** menu can turn swiping off, go to slide 1, reload notes and previews after you edit the deck, and unpair the phone.
- A Bluetooth keyboard or clicker paired with the phone works too.

**In the extension popup**

- **Control this tab** chooses the presentation when several are open. Otherwise Suflor follows the one you're using.
- **Reload** reads the notes and slide images again.
- **Unpair all phones** disconnects every phone and makes a new code.
- **Settings** has the server URL and the fullscreen option.

## Configuration

Set environment variables, or copy [apps/server/.env.example](apps/server/.env.example) to `apps/server/.env`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8737` | Port to listen on. |
| `HOST` | `0.0.0.0` | Interface to listen on. |
| `PUBLIC_URL` | LAN address | Address encoded in the pairing QR code. |
| `TRUST_PROXY` | off | Trust `X-Forwarded-For` / `X-Forwarded-Proto` (behind a proxy or tunnel). |
| `TLS_CERT`, `TLS_KEY` | none | PEM files to serve HTTPS directly. |
| `SESSION_TTL_HOURS` | `24` | Forget sessions with no connected client after this long. |
| `PWA_DIR` | `apps/pwa/dist` | Where the built phone app is. |

## Limitations

- The presentation must be open in the Slides **editor** tab (`/edit`). The standalone `/present` and published (`/pub`) pages are only partly supported.
- Notes and previews need permission to download the file. If the owner disabled downloading for viewers, the remote still controls the slideshow but shows no notes or previews.
- **Next** steps through animations, so the slide number changes only when the slide does.
- Speaker notes are plain text (bullets and line breaks kept; no bold, links or colors).


## Development

```
apps/
  extension/    Chrome extension (Manifest V3)
  server/       Node.js relay server; also serves the phone app
  pwa/          phone app
packages/
  protocol/     message types shared by all three
docs/           architecture, HTTPS setup
scripts/        icon generator
```

| Command | What it does |
| --- | --- |
| `npm run dev` | Rebuilds all three parts on change |
| `npm run serve -w @suflor/pwa` | Runs the phone app with hot reload (the server must run too) |
| `npm run typecheck` | Checks types in every package |
| `npm test` | Runs the server and extension tests |
| `npm run icons` | Regenerates the icons |

After rebuilding the extension, reload it on `chrome://extensions`.

[Architecture](docs/architecture.md) explains how Suflor drives Google Slides, reads notes and pairs phones.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Popup says **Offline** | Start the server (`npm start`), and check the server URL in the popup's Settings. |
| Phone can't open the address | Same Wi-Fi? Firewall allows Node.js on private networks? Some guest networks block devices from reaching each other: use a tunnel. |
| The phone shows the wrong slide or nothing | Reload the Google Slides tab once (for tabs opened before the extension was installed or updated). |
| "No signed-in Google account … could download this presentation" | Sign in, in this Chrome profile, to the Google account that can open the deck, and make sure downloading isn't turned off for it. The service worker console (`chrome://extensions` → *service worker*) logs each attempt with its HTTP status. |
| Previews are missing for new slides | **⋯ → Reload notes and previews** on the phone, or **Reload** in the popup. |
| Port 8737 is busy | Set `PORT` (server) and change the server URL in the extension's Settings. |

## License

Suflor was created by **[Zafer Tan ÇANKIRI](https://github.com/ztancankiri)** ([ztan.cankiri@gmail.com](mailto:ztan.cankiri@gmail.com)) and is licensed under the [Apache License 2.0](LICENSE).

You may use, change and share it, also commercially. If you distribute Suflor or something built from it, include the license, keep the copyright notices, pass on the attribution in [NOTICE](NOTICE), and mark the files you changed.

---

Suflor is an independent project, not affiliated with or endorsed by Google. Google Slides and Chrome are trademarks of Google LLC.
