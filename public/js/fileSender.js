/**
 * PeerDrop Chunked File Sender
 *
 * Streams files over an RTCDataChannel using File.slice() in configurable
 * chunks (default 64 KB) with bufferedAmount backpressure control and
 * incremental SHA-256 hashing. Never loads large files into RAM all at once.
 */

import { IncrementalSha256 } from './sha256.js';

export const DEFAULT_CHUNK_SIZE = 64 * 1024; // 64 KB
const BUFFER_HIGH_WATER_MARK = 1024 * 1024; // 1 MB
const BUFFER_LOW_THRESHOLD = 256 * 1024; // 256 KB
const ACK_TIMEOUT_MS = 30000;

export class FileSender {
  /**
   * @param {Object} options
   * @param {number} [options.chunkSize]
   * @param {number} [options.maxFileSize]
   * @param {Function} [options.onBatchStart]
   * @param {Function} [options.onFileStart]
   * @param {Function} [options.onProgress]
   * @param {Function} [options.onFileComplete]
   * @param {Function} [options.onBatchComplete]
   * @param {Function} [options.onError]
   */
  constructor(options = {}) {
    this.chunkSize = options.chunkSize || DEFAULT_CHUNK_SIZE;
    this.maxFileSize = options.maxFileSize || 2 * 1024 * 1024 * 1024; // 2 GB
    this.callbacks = options;

    this.isSending = false;
    this.aborted = false;
    this.dataChannel = null;
    this.pendingAckResolvers = new Map();
    this.bufferResumeResolver = null;
  }

  setChunkSize(bytes) {
    if (Number.isFinite(bytes) && bytes >= 4096 && bytes <= 256 * 1024) {
      this.chunkSize = bytes;
    }
  }

  /**
   * Handles incoming JSON control messages from the receiver (e.g., FILE_ACK).
   */
  handleControlMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'FILE_ACK' && message.id) {
      const resolver = this.pendingAckResolvers.get(message.id);
      if (resolver) {
        this.pendingAckResolvers.delete(message.id);
        resolver(message);
      }
    }
  }

  /**
   * Aborts any active transfer cleanly.
   */
  abort(reason = 'Transfer cancelled') {
    this.aborted = true;
    this.isSending = false;

    if (this.bufferResumeResolver) {
      this.bufferResumeResolver();
      this.bufferResumeResolver = null;
    }

    for (const [id, resolver] of this.pendingAckResolvers.entries()) {
      this.pendingAckResolvers.delete(id);
      resolver({ type: 'FILE_ACK', id, status: 'error', message: reason });
    }
  }

  /**
   * Sends an array of File objects sequentially over the open RTCDataChannel.
   */
  async sendFiles(files, dataChannel) {
    if (!dataChannel || dataChannel.readyState !== 'open') {
      throw new Error('Peer connection is not ready. DataChannel is not open.');
    }
    if (!files || files.length === 0) {
      throw new Error('Please select at least one file to send.');
    }
    if (this.isSending) {
      throw new Error('A transfer is already in progress.');
    }

    // Validate file sizes
    for (const file of files) {
      if (file.size > this.maxFileSize) {
        throw new Error(`"${file.name}" exceeds the maximum allowed size limit.`);
      }
    }

    this.dataChannel = dataChannel;
    this.isSending = true;
    this.aborted = false;

    // Configure DataChannel backpressure threshold
    try {
      this.dataChannel.bufferedAmountLowThreshold = BUFFER_LOW_THRESHOLD;
    } catch {
      // Some older browsers ignore setting this property
    }

    const totalBatchBytes = files.reduce((sum, f) => sum + f.size, 0);
    if (this.callbacks.onBatchStart) {
      this.callbacks.onBatchStart({ count: files.length, totalBytes: totalBatchBytes });
    }

    this._sendJson({
      type: 'BATCH_START',
      count: files.length,
      totalBytes: totalBatchBytes
    });

    try {
      for (let index = 0; index < files.length; index++) {
        if (this.aborted) break;
        await this._sendSingleFile(files[index], index, files.length);
      }

      if (!this.aborted) {
        this._sendJson({ type: 'BATCH_COMPLETE' });
        if (this.callbacks.onBatchComplete) {
          this.callbacks.onBatchComplete();
        }
      }
    } finally {
      this.isSending = false;
      this.dataChannel = null;
    }
  }

  async _sendSingleFile(file, fileIndex, totalFiles) {
    const fileId = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    const totalChunks = Math.max(1, Math.ceil(file.size / this.chunkSize));
    const hasher = new IncrementalSha256();

    const meta = {
      type: 'FILE_META',
      id: fileId,
      name: file.name,
      size: file.size,
      mimeType: file.type || 'application/octet-stream',
      chunkSize: this.chunkSize,
      totalChunks
    };

    if (this.callbacks.onFileStart) {
      this.callbacks.onFileStart({
        id: fileId,
        name: file.name,
        size: file.size,
        mimeType: meta.mimeType,
        fileIndex,
        totalFiles
      });
    }

    this._sendJson(meta);

    const startTime = performance.now();
    let offset = 0;
    let lastUiUpdate = 0;

    try {
      while (offset < file.size) {
        if (this.aborted) {
          this._sendJson({ type: 'FILE_CANCEL', id: fileId, reason: 'Cancelled by sender' });
          throw new Error('Transfer cancelled by sender.');
        }

        if (!this.dataChannel || this.dataChannel.readyState !== 'open') {
          throw new Error('Connection lost during file transfer.');
        }

        // Backpressure: pause if DataChannel send buffer is above high-water mark
        if (this.dataChannel.bufferedAmount > BUFFER_HIGH_WATER_MARK) {
          await this._waitForBufferLow();
          if (this.aborted) {
            this._sendJson({ type: 'FILE_CANCEL', id: fileId, reason: 'Cancelled by sender' });
            throw new Error('Transfer cancelled by sender.');
          }
        }

        const end = Math.min(offset + this.chunkSize, file.size);
        const slice = file.slice(offset, end);
        const buffer = await slice.arrayBuffer();

        if (!this.dataChannel || this.dataChannel.readyState !== 'open') {
          throw new Error('Connection lost during file transfer.');
        }

        hasher.update(buffer);
        this.dataChannel.send(buffer);
        offset = end;

        const now = performance.now();
        if (now - lastUiUpdate >= 60 || offset === file.size) {
          lastUiUpdate = now;
          this._emitProgress(fileId, file.name, offset, file.size, startTime);
        }
      }

      // Handle 0-byte empty file edge case
      if (file.size === 0) {
        this._emitProgress(fileId, file.name, 0, 0, startTime);
      }

      const sha256 = hasher.digestHex();
      this._sendJson({
        type: 'FILE_COMPLETE',
        id: fileId,
        sha256
      });

      const ack = await this._waitForAck(fileId);
      if (ack.status !== 'verified') {
        throw new Error(ack.message || `Receiver verification failed (${ack.status}).`);
      }

      if (this.callbacks.onFileComplete) {
        this.callbacks.onFileComplete({
          id: fileId,
          name: file.name,
          size: file.size,
          mimeType: meta.mimeType,
          sha256,
          checksumVerified: Boolean(ack.sha256Match)
        });
      }
    } catch (err) {
      if (this.callbacks.onError) {
        this.callbacks.onError({
          id: fileId,
          name: file.name,
          size: file.size,
          mimeType: meta.mimeType,
          error: err
        });
      }
      throw err;
    }
  }

  _emitProgress(fileId, name, sentBytes, totalBytes, startTime) {
    if (!this.callbacks.onProgress) return;
    const elapsedSec = Math.max((performance.now() - startTime) / 1000, 0.001);
    const bytesPerSec = sentBytes / elapsedSec;
    const speedMBps = bytesPerSec / (1024 * 1024);
    const remainingBytes = Math.max(0, totalBytes - sentBytes);
    const etaSeconds = bytesPerSec > 0 ? remainingBytes / bytesPerSec : 0;
    const percent = totalBytes > 0 ? Math.min(100, (sentBytes / totalBytes) * 100) : 100;

    this.callbacks.onProgress({
      id: fileId,
      name,
      sentBytes,
      totalBytes,
      percent,
      speedMBps,
      etaSeconds
    });
  }

  _waitForBufferLow() {
    return new Promise((resolve) => {
      if (!this.dataChannel || this.dataChannel.readyState !== 'open') {
        resolve();
        return;
      }

      const channel = this.dataChannel;
      const cleanup = () => {
        channel.removeEventListener('bufferedamountlow', onLow);
        channel.removeEventListener('close', onClose);
        this.bufferResumeResolver = null;
      };

      const onLow = () => {
        cleanup();
        resolve();
      };

      const onClose = () => {
        cleanup();
        resolve();
      };

      this.bufferResumeResolver = () => {
        cleanup();
        resolve();
      };

      channel.addEventListener('bufferedamountlow', onLow);
      channel.addEventListener('close', onClose);

      // Re-check in case bufferedAmount already drained while setting up listeners
      if (channel.bufferedAmount <= BUFFER_LOW_THRESHOLD) {
        cleanup();
        resolve();
      }
    });
  }

  _waitForAck(fileId) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingAckResolvers.has(fileId)) {
          this.pendingAckResolvers.delete(fileId);
          resolve({ type: 'FILE_ACK', id: fileId, status: 'error', message: 'Timed out waiting for receiver confirmation.' });
        }
      }, ACK_TIMEOUT_MS);

      this.pendingAckResolvers.set(fileId, (ack) => {
        clearTimeout(timer);
        resolve(ack);
      });
    });
  }

  _sendJson(payload) {
    if (this.dataChannel && this.dataChannel.readyState === 'open') {
      this.dataChannel.send(JSON.stringify(payload));
    }
  }
}
