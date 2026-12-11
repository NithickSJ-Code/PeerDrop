/**
 * PeerDrop Signaling Server
 *
 * Responsibilities:
 * - Serve the static frontend from /public
 * - Manage 6-character pairing rooms (create, join, validate, expire, cleanup)
 * - Relay WebRTC signaling messages (SDP offers, SDP answers, ICE candidates)
 *
 * Security & Privacy:
 * - NEVER receives, processes, or stores file data or file chunks.
 * - Enforces 2-peer room exclusivity (1 sender + 1 receiver).
 * - Cleans up empty and inactive rooms automatically.
 */

const express = require('express');
const http = require('http');
const os = require('os');
const path = require('path');
const { Server } = require('socket.io');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const ROOM_TTL_MS = parseInt(process.env.ROOM_TTL_MS, 10) || 15 * 60 * 1000; // 15 minutes
const CLEANUP_INTERVAL_MS = 60 * 1000; // 1 minute
const MAX_FILE_SIZE_BYTES = parseInt(process.env.MAX_FILE_SIZE_BYTES, 10) || 2 * 1024 * 1024 * 1024; // 2 GB configurable limit

// Alphabet excluding ambiguous characters (0, O, 1, I)
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LENGTH = 6;
const ROOM_CODE_REGEX = /^[A-Z0-9]{6}$/;

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  },
  // Signaling messages are small JSON payloads (SDP / ICE).
  // Keep buffer size reasonable so the server cannot be abused for large payloads.
  maxHttpBufferSize: 1e6 // 1 MB max for signaling
});

/**
 * Active rooms map:
 * roomCode -> {
 *   code: string,
 *   senderId: string,
 *   receiverId: string | null,
 *   createdAt: number,
 *   lastActivity: number
 * }
 */
const rooms = new Map();

/**
 * Reverse lookup for fast disconnect cleanup:
 * socketId -> roomCode
 */
const socketToRoom = new Map();

/**
 * Returns non-internal IPv4 addresses on the host machine
 * so users can connect another device on the same Wi-Fi network.
 */
function getLocalIPv4Addresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];

  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        addresses.push({
          interface: name,
          address: iface.address
        });
      }
    }
  }
  return addresses;
}

/**
 * Generates a unique 6-character room code.
 */
function generateRoomCode() {
  let code = '';
  let attempts = 0;
  do {
    code = '';
    for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
      const idx = Math.floor(Math.random() * ROOM_CODE_ALPHABET.length);
      code += ROOM_CODE_ALPHABET[idx];
    }
    attempts++;
  } while (rooms.has(code) && attempts < 100);

  if (rooms.has(code)) {
    throw new Error('Unable to allocate a unique room code. Please try again.');
  }
  return code;
}

/**
 * Normalizes and validates a 6-character room code.
 */
function normalizeRoomCode(rawCode) {
  if (typeof rawCode !== 'string') return '';
  return rawCode.trim().toUpperCase();
}

function isValidRoomCode(code) {
  return typeof code === 'string' && ROOM_CODE_REGEX.test(code);
}

/**
 * Validates that a socket belongs to a room and returns its partner socket ID.
 */
function getPartnerSocketId(room, socketId) {
  if (!room) return null;
  if (room.senderId === socketId) return room.receiverId;
  if (room.receiverId === socketId) return room.senderId;
  return null;
}

/**
 * Cleans up a socket's association with any existing room.
 */
function leaveCurrentRoom(socket, reason = 'Peer disconnected') {
  const roomCode = socketToRoom.get(socket.id);
  if (!roomCode) return;

  socketToRoom.delete(socket.id);
  socket.leave(roomCode);

  const room = rooms.get(roomCode);
  if (!room) return;

  if (room.senderId === socket.id) {
    // Sender left: notify receiver if present and delete room
    if (room.receiverId) {
      socketToRoom.delete(room.receiverId);
      io.to(room.receiverId).emit('peer-disconnected', {
        roomCode,
        role: 'sender',
        reason
      });
    }
    rooms.delete(roomCode);
  } else if (room.receiverId === socket.id) {
    // Receiver left: free the receiver slot and notify sender
    room.receiverId = null;
    room.lastActivity = Date.now();
    if (room.senderId) {
      io.to(room.senderId).emit('peer-disconnected', {
        roomCode,
        role: 'receiver',
        reason
      });
    }
  }
}

// Serve static frontend files
const publicDir = path.join(__dirname, '..', 'public');
app.use(express.static(publicDir));

// Health check endpoint for Render / Railway / Fly.io
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', uptime: Math.round(process.uptime()) });
});

/**
 * Builds ICE server list (public STUN + optional TURN from environment variables).
 */
function getIceServers() {
  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' }
  ];

  if (process.env.TURN_URLS) {
    const urls = process.env.TURN_URLS.split(',').map((u) => u.trim()).filter(Boolean);
    if (urls.length > 0) {
      const turnConfig = { urls };
      if (process.env.TURN_USERNAME) turnConfig.username = process.env.TURN_USERNAME;
      if (process.env.TURN_CREDENTIAL) turnConfig.credential = process.env.TURN_CREDENTIAL;
      iceServers.push(turnConfig);
    }
  }

  return iceServers;
}

// Expose server network info and configuration for the UI
app.get('/api/info', (req, res) => {
  res.json({
    port: PORT,
    localIPs: getLocalIPv4Addresses(),
    maxFileSizeBytes: MAX_FILE_SIZE_BYTES,
    roomTtlMs: ROOM_TTL_MS,
    activeRooms: rooms.size,
    iceServers: getIceServers()
  });
});

// Fallback to index.html for root
app.get('/', (req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

// Socket.IO signaling handlers
io.on('connection', (socket) => {
  // 1. Sender creates a new pairing room
  socket.on('create-room', () => {
    try {
      // Clean up any previous room this socket was in
      leaveCurrentRoom(socket, 'Sender started a new room');

      const roomCode = generateRoomCode();
      const now = Date.now();

      rooms.set(roomCode, {
        code: roomCode,
        senderId: socket.id,
        receiverId: null,
        createdAt: now,
        lastActivity: now
      });

      socketToRoom.set(socket.id, roomCode);
      socket.join(roomCode);

      socket.emit('room-created', { roomCode });
    } catch (err) {
      socket.emit('room-error', {
        code: 'CREATE_FAILED',
        message: err.message || 'Failed to create room.'
      });
    }
  });

  // 2. Receiver joins an existing room using a 6-character code
  socket.on('join-room', (payload) => {
    const rawCode = payload && typeof payload === 'object' ? payload.roomCode : payload;
    const roomCode = normalizeRoomCode(rawCode);

    if (!isValidRoomCode(roomCode)) {
      socket.emit('room-error', {
        code: 'INVALID_CODE',
        message: 'Invalid room code. Please enter a 6-character alphanumeric code.'
      });
      return;
    }

    const room = rooms.get(roomCode);
    if (!room) {
      socket.emit('room-error', {
        code: 'ROOM_NOT_FOUND',
        message: `Room "${roomCode}" does not exist or has expired.`
      });
      return;
    }

    if (room.senderId === socket.id) {
      socket.emit('room-error', {
        code: 'SELF_JOIN',
        message: 'You cannot join your own room from the same session.'
      });
      return;
    }

    if (room.receiverId !== null) {
      socket.emit('room-error', {
        code: 'ROOM_OCCUPIED',
        message: `Room "${roomCode}" is already occupied by another device.`
      });
      return;
    }

    // Leave any prior room before joining the new one
    leaveCurrentRoom(socket, 'Peer joined another room');

    room.receiverId = socket.id;
    room.lastActivity = Date.now();
    socketToRoom.set(socket.id, roomCode);
    socket.join(roomCode);

    socket.emit('room-joined', {
      roomCode,
      role: 'receiver'
    });

    io.to(room.senderId).emit('peer-joined', {
      roomCode,
      peerId: socket.id
    });
  });

  // 3. Relay WebRTC SDP Offer (Sender -> Receiver)
  socket.on('webrtc-offer', (payload) => {
    if (!payload || typeof payload !== 'object' || !payload.offer) {
      socket.emit('room-error', {
        code: 'INVALID_SIGNAL',
        message: 'Invalid WebRTC offer payload.'
      });
      return;
    }

    const roomCode = normalizeRoomCode(payload.roomCode);
    const room = rooms.get(roomCode);
    const partnerId = getPartnerSocketId(room, socket.id);

    if (!room || !partnerId) {
      socket.emit('room-error', {
        code: 'PEER_UNAVAILABLE',
        message: 'Cannot send offer: peer is not connected.'
      });
      return;
    }

    room.lastActivity = Date.now();
    io.to(partnerId).emit('webrtc-offer', {
      roomCode,
      offer: payload.offer
    });
  });

  // 4. Relay WebRTC SDP Answer (Receiver -> Sender)
  socket.on('webrtc-answer', (payload) => {
    if (!payload || typeof payload !== 'object' || !payload.answer) {
      socket.emit('room-error', {
        code: 'INVALID_SIGNAL',
        message: 'Invalid WebRTC answer payload.'
      });
      return;
    }

    const roomCode = normalizeRoomCode(payload.roomCode);
    const room = rooms.get(roomCode);
    const partnerId = getPartnerSocketId(room, socket.id);

    if (!room || !partnerId) {
      socket.emit('room-error', {
        code: 'PEER_UNAVAILABLE',
        message: 'Cannot send answer: peer is not connected.'
      });
      return;
    }

    room.lastActivity = Date.now();
    io.to(partnerId).emit('webrtc-answer', {
      roomCode,
      answer: payload.answer
    });
  });

  // 5. Relay ICE Candidates (Sender <-> Receiver)
  socket.on('webrtc-ice-candidate', (payload) => {
    if (!payload || typeof payload !== 'object' || !payload.candidate) {
      return;
    }

    const roomCode = normalizeRoomCode(payload.roomCode);
    const room = rooms.get(roomCode);
    const partnerId = getPartnerSocketId(room, socket.id);

    if (!room || !partnerId) return;

    room.lastActivity = Date.now();
    io.to(partnerId).emit('webrtc-ice-candidate', {
      roomCode,
      candidate: payload.candidate
    });
  });

  // 6. Explicit room leave
  socket.on('leave-room', () => {
    leaveCurrentRoom(socket, 'Peer left the room');
  });

  // 7. Socket disconnect cleanup
  socket.on('disconnect', () => {
    leaveCurrentRoom(socket, 'Peer disconnected');
  });
});

// Periodic cleanup of inactive or expired rooms
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [roomCode, room] of rooms.entries()) {
    if (now - room.lastActivity > ROOM_TTL_MS) {
      if (room.senderId) {
        socketToRoom.delete(room.senderId);
        io.to(room.senderId).emit('room-expired', {
          roomCode,
          message: 'Room expired due to inactivity.'
        });
      }
      if (room.receiverId) {
        socketToRoom.delete(room.receiverId);
        io.to(room.receiverId).emit('room-expired', {
          roomCode,
          message: 'Room expired due to inactivity.'
        });
      }
      rooms.delete(roomCode);
    }
  }
}, CLEANUP_INTERVAL_MS);

// Avoid keeping Node alive solely for the cleanup timer during tests
if (cleanupTimer.unref) {
  cleanupTimer.unref();
}

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    const localIPs = getLocalIPv4Addresses();
    console.log('\n========================================');
    console.log('  PeerDrop Signaling Server Running');
    console.log('========================================');
    console.log(`  Local:   http://localhost:${PORT}`);
    if (localIPs.length > 0) {
      localIPs.forEach((ip) => {
        console.log(`  Network: http://${ip.address}:${PORT} (${ip.interface})`);
      });
    }
    console.log('========================================\n');
  });
}

module.exports = {
  app,
  server,
  io,
  rooms,
  generateRoomCode,
  isValidRoomCode,
  normalizeRoomCode
};
