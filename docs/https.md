# HTTPS for the phone

The remote works in the phone's browser over plain `http://` on your network. But to **install it as an app** and **keep the screen on**, browsers require `https://`. Three ways to get it:

## A. Cloudflare Tunnel (easiest, works from any network)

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

## B. Local certificate with mkcert (same network only)

Uses [mkcert](https://github.com/FiloSottile/mkcert).

```sh
mkcert -install
mkdir certs
mkcert -cert-file certs/cert.pem -key-file certs/key.pem localhost 192.168.1.20   # your LAN IP
```

Then create `apps/server/.env` with `TLS_CERT=../../certs/cert.pem` and `TLS_KEY=../../certs/key.pem`. Set the extension's server URL to `https://localhost:8737`. Install mkcert's root certificate on the phone (`mkcert -CAROOT` shows where it is; on iOS also enable it under *Settings → General → About → Certificate Trust Settings*).

## C. Your own server with Docker

```sh
PUBLIC_URL=https://remote.example.com TRUST_PROXY=1 docker compose up -d --build
```

This builds the server and the phone app into one image and publishes port 8737. Put an HTTPS reverse proxy or a named tunnel in front of it; it must pass WebSocket connections through. Then set the extension's server URL to the public address.

Without Docker, run `npm start` on any machine with Node.js and set the same two variables.
