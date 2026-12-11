/**
 * PeerDrop Signaling Client
 *
 * Wraps Socket.IO communication with the Node.js signaling server.
 * Only room pairing and WebRTC SDP/ICE metadata pass through this layer.
 */

export class SignalingClient {
  constructor() {
    this.socket = null;
    this.handlers = new Map();
  }

  on(event, callback) {
    if (!this.handlers.has(event)) {
      this.handlers.set(event, new Set());
    }
    this.handlers.get(event).add(callback);
  }

  _emitLocal(event, data) {
    const callbacks = this.handlers.get(event);
    if (!callbacks) return;
    for (const cb of callbacks) {
      cb(data);
    }
  }

  connect() {
    if (this.socket && this.socket.connected) return;

    if (typeof window.io !== 'function') {
      throw new Error('Socket.IO client library failed to load.');
    }

    this.socket = window.io({
      reconnectionAttempts: 5,
      reconnectionDelay: 1000,
      timeout: 10000
    });

    const forwardedEvents = [
      'connect',
      'disconnect',
      'connect_error',
      'room-created',
      'room-joined',
      'peer-joined',
      'room-error',
      'room-expired',
      'peer-disconnected',
      'webrtc-offer',
      'webrtc-answer',
      'webrtc-ice-candidate'
    ];

    for (const eventName of forwardedEvents) {
      this.socket.on(eventName, (payload) => {
        this._emitLocal(eventName, payload);
      });
    }
  }

  get isConnected() {
    return Boolean(this.socket && this.socket.connected);
  }

  createRoom() {
    if (!this.socket) throw new Error('Signaling socket not initialized.');
    this.socket.emit('create-room');
  }

  joinRoom(roomCode) {
    if (!this.socket) throw new Error('Signaling socket not initialized.');
    this.socket.emit('join-room', { roomCode });
  }

  leaveRoom() {
    if (this.socket && this.socket.connected) {
      this.socket.emit('leave-room');
    }
  }

  sendOffer(roomCode, offer) {
    this.socket.emit('webrtc-offer', { roomCode, offer });
  }

  sendAnswer(roomCode, answer) {
    this.socket.emit('webrtc-answer', { roomCode, answer });
  }

  sendIceCandidate(roomCode, candidate) {
    this.socket.emit('webrtc-ice-candidate', { roomCode, candidate });
  }
}
