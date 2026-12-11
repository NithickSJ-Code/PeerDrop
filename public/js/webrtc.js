/**
 * PeerDrop WebRTC Connection Manager
 *
 * Manages RTCPeerConnection, STUN configuration, SDP offer/answer exchange,
 * ICE candidate buffering, and RTCDataChannel setup with DTLS/SRTP encryption.
 *
 * Note: Public STUN servers assist with NAT discovery. Restrictive symmetric NATs
 * or corporate firewalls may still require a TURN relay server.
 */

const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' }
];

const DATA_CHANNEL_LABEL = 'peerdrop-file-transfer';

export class WebRTCManager {
  /**
   * @param {Object} options
   * @param {Function} options.onIceCandidate - (candidate) => void
   * @param {Function} options.onConnectionStateChange - (state) => void
   * @param {Function} options.onDataChannelOpen - (channel) => void
   * @param {Function} options.onDataChannelClose - () => void
   * @param {Function} options.onDataChannelMessage - (data) => void
   * @param {Function} options.onDataChannelError - (error) => void
   */
  constructor(options = {}) {
    this.callbacks = options;
    this.iceServers = Array.isArray(options.iceServers) && options.iceServers.length > 0
      ? options.iceServers
      : DEFAULT_ICE_SERVERS;
    this.pc = null;
    this.dataChannel = null;
    this.pendingIceCandidates = [];
    this.remoteDescriptionSet = false;
  }

  setIceServers(iceServers) {
    if (Array.isArray(iceServers) && iceServers.length > 0) {
      this.iceServers = iceServers;
    }
  }

  /**
   * Initializes a new RTCPeerConnection.
   * @param {boolean} isInitiator - true for sender, false for receiver
   */
  initConnection(isInitiator) {
    this.close();

    this.pc = new RTCPeerConnection({
      iceServers: this.iceServers
    });

    this.pendingIceCandidates = [];
    this.remoteDescriptionSet = false;

    this.pc.onicecandidate = (event) => {
      if (event.candidate && this.callbacks.onIceCandidate) {
        this.callbacks.onIceCandidate(event.candidate);
      }
    };

    this.pc.onconnectionstatechange = () => {
      if (!this.pc) return;
      if (this.callbacks.onConnectionStateChange) {
        this.callbacks.onConnectionStateChange(this.pc.connectionState);
      }
    };

    this.pc.oniceconnectionstatechange = () => {
      if (!this.pc) return;
      if (this.pc.iceConnectionState === 'failed' && this.callbacks.onConnectionStateChange) {
        this.callbacks.onConnectionStateChange('failed');
      }
    };

    if (isInitiator) {
      this.dataChannel = this.pc.createDataChannel(DATA_CHANNEL_LABEL, {
        ordered: true
      });
      this._attachDataChannelListeners(this.dataChannel);
    } else {
      this.pc.ondatachannel = (event) => {
        this.dataChannel = event.channel;
        this._attachDataChannelListeners(this.dataChannel);
      };
    }
  }

  _attachDataChannelListeners(channel) {
    channel.binaryType = 'arraybuffer';

    channel.onopen = () => {
      if (this.callbacks.onDataChannelOpen) {
        this.callbacks.onDataChannelOpen(channel);
      }
    };

    channel.onclose = () => {
      if (this.callbacks.onDataChannelClose) {
        this.callbacks.onDataChannelClose();
      }
    };

    channel.onerror = (event) => {
      if (this.callbacks.onDataChannelError) {
        this.callbacks.onDataChannelError(event.error || new Error('DataChannel error'));
      }
    };

    channel.onmessage = (event) => {
      if (this.callbacks.onDataChannelMessage) {
        this.callbacks.onDataChannelMessage(event.data);
      }
    };
  }

  async createOffer() {
    if (!this.pc) throw new Error('PeerConnection not initialized.');
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    return this.pc.localDescription;
  }

  async handleOfferAndCreateAnswer(offer) {
    if (!this.pc) throw new Error('PeerConnection not initialized.');
    await this.pc.setRemoteDescription(new RTCSessionDescription(offer));
    this.remoteDescriptionSet = true;
    await this._flushPendingIceCandidates();

    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    return this.pc.localDescription;
  }

  async handleAnswer(answer) {
    if (!this.pc) throw new Error('PeerConnection not initialized.');
    await this.pc.setRemoteDescription(new RTCSessionDescription(answer));
    this.remoteDescriptionSet = true;
    await this._flushPendingIceCandidates();
  }

  async addIceCandidate(candidate) {
    if (!this.pc || !candidate) return;
    if (!this.remoteDescriptionSet) {
      this.pendingIceCandidates.push(candidate);
      return;
    }
    try {
      await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch {
      // Ignore stale ICE candidates during renegotiation or teardown
    }
  }

  async _flushPendingIceCandidates() {
    const queued = this.pendingIceCandidates.splice(0);
    for (const candidate of queued) {
      try {
        await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        // Ignore stale candidates
      }
    }
  }

  get isDataChannelOpen() {
    return Boolean(this.dataChannel && this.dataChannel.readyState === 'open');
  }

  sendControlMessage(payload) {
    if (!this.isDataChannelOpen) {
      throw new Error('WebRTC DataChannel is not open.');
    }
    this.dataChannel.send(JSON.stringify(payload));
  }

  close() {
    if (this.dataChannel) {
      try {
        this.dataChannel.close();
      } catch {
        // Ignore
      }
      this.dataChannel = null;
    }

    if (this.pc) {
      try {
        this.pc.close();
      } catch {
        // Ignore
      }
      this.pc = null;
    }

    this.pendingIceCandidates = [];
    this.remoteDescriptionSet = false;
  }
}
