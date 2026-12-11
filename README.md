# PeerDrop — Peer-to-Peer Local File Transfer Utility

PeerDrop is a modern, browser-based Peer-to-Peer (P2P) file-sharing application built with **WebRTC DataChannels**, **Socket.IO**, **Express.js**, and **Vanilla JavaScript**. It transfers files directly between two devices without uploading file contents to any cloud service or storing them on the signaling server.

---

## Project Structure

```text
peer-drop/
├── server/
│   ├── server.js          # Express static server + Socket.IO signaling & room manager
│   └── package.json       # Server-level npm manifest
├── public/
│   ├── index.html         # Single-page dashboard UI
│   ├── css/
│   │   └── style.css      # Responsive dark/light theme design system
│   ├── js/
│   │   ├── app.js         # UI controller & module orchestration
│   │   ├── signaling.js   # Socket.IO client wrapper
│   │   ├── webrtc.js      # RTCPeerConnection, STUN, ICE & RTCDataChannel manager
│   │   ├── sha256.js      # Incremental FIPS 180-4 SHA-256 hasher + Web Crypto helper
│   │   ├── fileSender.js  # File.slice() chunked sender with bufferedAmount backpressure
│   │   ├── fileReceiver.js# Chunk reassembly, size/SHA-256 verification & Blob download
│   │   └── history.js     # localStorage transfer metadata history
│   └── assets/
│       └── logo.svg       # PeerDrop vector icon
├── README.md
└── package.json           # Root npm manifest (npm install && npm start)
```

---

## Installation & Execution

### Prerequisites
- **Node.js** v18+ and **npm**

### 1. Install Dependencies
From the `peer-drop` directory:
```bash
npm install
```

### 2. Start the Signaling Server
```bash
npm start
```
The server starts on `http://0.0.0.0:3000` by default (configurable via `PORT` environment variable) and prints both your `localhost` URL and your local Wi-Fi IPv4 address(es):
```text
========================================
  PeerDrop Signaling Server Running
========================================
  Local:   http://localhost:3000
  Network: http://192.168.1.42:3000 (Wi-Fi)
========================================
```

### 3. Connect Two Devices on the Same Wi-Fi Network
1. Ensure both devices are connected to the **same Wi-Fi / LAN** and that your OS firewall allows incoming TCP traffic on port `3000`.
2. On **Device A (Sender)**, open `http://localhost:3000` (or `http://<HOST_IP>:3000`), click **Send Files**, and note the 6-character room code.
3. On **Device B (Receiver)**, open `http://<HOST_IP>:3000` (shown in the **Same Wi-Fi URL** card on the dashboard or in the server terminal), click **Receive Files**, enter the 6-character room code, and click **Connect**.
4. Once the status badge shows **P2P Ready (Encrypted)**, select or drag-and-drop files on Device A and click **Send Files**.

> **Note on NAT & Firewalls:** PeerDrop uses public STUN servers (`stun.l.google.com:19302`) for NAT discovery. STUN enables direct P2P connections on most home and office networks, but it does **not** guarantee connectivity across restrictive corporate firewalls or symmetric NATs—those environments require a TURN relay server.

---

## Cloud Deployment (Render / Railway / Fly.io)

PeerDrop includes `render.yaml`, `Dockerfile`, `.dockerignore`, and a `/health` endpoint for zero-config cloud hosting:

- **Render:** Push the `peer-drop` folder to GitHub, choose **New + -> Blueprint** (uses `render.yaml`) or **Web Service** (`Build: npm install`, `Start: npm start`, `Health Check: /health`).
- **Railway:** Create a new project from your GitHub repo (set Root Directory to `peer-drop` if in a monorepo). Railway auto-detects `package.json` or `Dockerfile` and binds `PORT` automatically.
- **Fly.io:** Run `fly launch` inside `peer-drop/` (uses `Dockerfile`), then `fly deploy`.

### Optional TURN Server via Environment Variables
For reliable transfers across mobile carrier networks (CGNAT) or strict firewalls, set these environment variables in your hosting dashboard:
- `TURN_URLS` (e.g., `turn:relay.example.com:3478,turns:relay.example.com:5349`)
- `TURN_USERNAME`
- `TURN_CREDENTIAL`

---

## Architecture & Technical Design

### 1. Signaling Server (`server/server.js`)
- Serves the static frontend from `public/`.
- Manages 6-character pairing rooms (`create-room`, `join-room`, `leave-room`).
- Enforces 2-peer exclusivity (1 sender + 1 receiver), validates room codes, rejects invalid/non-existent/occupied rooms, and automatically expires inactive rooms after 15 minutes (`ROOM_TTL_MS`).
- Relays only WebRTC signaling payloads (`webrtc-offer`, `webrtc-answer`, `webrtc-ice-candidate`). **File data never passes through or touches the Node.js server.**

### 2. WebRTC Workflow (`public/js/webrtc.js`)
1. Sender creates a room and waits (`create-room` -> `room-created`).
2. Receiver joins with the 6-character code (`join-room` -> `room-joined` & `peer-joined`).
3. Sender initializes `RTCPeerConnection`, creates an ordered `RTCDataChannel` (`peerdrop-file-transfer`), generates an SDP offer, and sends it via Socket.IO.
4. Receiver sets the remote SDP offer, generates an SDP answer, and sends it back.
5. Both peers exchange ICE candidates (buffered until `remoteDescription` is set) and establish a direct **DTLS/SRTP-encrypted** P2P connection.

### 3. Chunked File Transfer Protocol (`fileSender.js` & `fileReceiver.js`)
- **Zero Full-File Read on Sender:** Files are read incrementally via `file.slice(offset, offset + chunkSize)` (default `64 KB`, configurable from `16 KB` to `256 KB`).
- **Backpressure Control:** `dataChannel.bufferedAmountLowThreshold` is set to `256 KB` with a `1 MB` high-water mark. When `bufferedAmount` exceeds `1 MB`, the sender awaits the `bufferedamountlow` event before reading/sending the next slice.
- **Control & Binary Protocol:**
  - `BATCH_START`: `{ type, count, totalBytes }`
  - `FILE_META`: `{ type, id, name, size, mimeType, chunkSize, totalChunks }`
  - Binary frames: Raw `ArrayBuffer` chunks
  - `FILE_COMPLETE`: `{ type, id, sha256 }`
  - `FILE_ACK`: `{ type, id, status, message, sha256Match }`
  - `FILE_CANCEL`: `{ type, id, reason }`
  - `BATCH_COMPLETE`: `{ type }`
- **Integrity Verification:** Both sender and receiver compute an incremental **SHA-256** digest (`sha256.js`) chunk-by-chunk in O(1) memory and verify exact byte size + SHA-256 match before presenting the reconstructed `Blob` download link.

### 4. Browser Memory Limitations
- On the **Sender**, `File.slice()` streams chunks without loading the entire file into RAM.
- On the **Receiver**, incoming chunks are collected and combined into a `Blob` (`new Blob(chunks, { type })`). Because `Blob` holds the assembled file in browser memory/backing store until downloaded, very large files (e.g., > 1–2 GB) may hit tab memory limits depending on the device's available RAM.

---

## Testing Checklist

1. **Two browser tabs on the same computer:** Open `http://localhost:3000` in two tabs, pair via room code, and transfer a file.
2. **Two devices on the same Wi-Fi:** Open `http://<LAN_IP>:3000` on a second device and transfer a file.
3. **Small & large file transfers:** Test both small documents and large media/archive files; verify live progress, MB/s speed, and ETA.
4. **Multiple files:** Select multiple files and verify sequential delivery and individual download buttons.
5. **Invalid / occupied room codes:** Enter `000000` or an already-paired code and verify inline error handling.
6. **Disconnect during transfer:** Close the receiver tab mid-transfer and verify clean abort and error notification on the sender.
7. **File integrity:** Verify the `SHA-256 Verified` badge on received files and compare downloaded file checksums against the original.

---

## Known Limitations & Future Enhancements

- **Symmetric NAT / Corporate Firewalls:** Requires adding a TURN server (`turn:...`) to `DEFAULT_ICE_SERVERS` in `public/js/webrtc.js`.
- **Very Large Files (> 2 GB):** Future versions can integrate the **File System Access API** (`window.showSaveFilePicker()`) on supported Chromium browsers to stream incoming chunks directly to disk instead of holding a `Blob` in RAM.
- **HTTPS for Clipboard/WebCrypto on Non-Localhost Origins:** Some browsers restrict `navigator.clipboard` on plain `http://<LAN_IP>` origins (PeerDrop handles this gracefully with a fallback toast).
