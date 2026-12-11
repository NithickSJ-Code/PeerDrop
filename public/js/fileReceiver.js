/**
 * PeerDrop Chunked File Receiver
 *
 * Receives file metadata and binary chunks over an RTCDataChannel,
 * verifies byte counts and incremental SHA-256 checksums, and reconstructs
 * the original file as a Blob for download.
 *
 * Memory Note:
 * Reconstructing a file via Blob in browser memory holds the received chunks
 * in RAM until downloaded and released. For very large files (> 1-2 GB),
 * browser tab memory limits may apply depending on the user's device.
 */

import { IncrementalSha256 } from './sha256.js';

export class FileReceiver {
  /**
   * @param {Object} options
   * @param {number} [options.maxFileSize]
   * @param {Function} [options.onBatchStart]
   * @param {Function} [options.onFileStart]
   * @param {Function} [options.onProgress]
   * @param {Function} [options.onFileReceived]
   * @param {Function} [options.onBatchComplete]
   * @param {Function} [options.onError]
   * @param {Function} [options.sendControlMessage]
   */
  constructor(options = {}) {
    this.maxFileSize = options.maxFileSize || 2 * 1024 * 1024 * 1024; // 2 GB
    this.callbacks = options;
    this.current = null;
  }

  /**
   * Resets any in-progress transfer and releases buffered chunks from memory.
   */
  reset(reason = null) {
    if (this.current) {
      const failedMeta = this.current.meta;
      this.current.chunks = [];
      this.current = null;
      if (reason && this.callbacks.onError) {
        this.callbacks.onError({
          id: failedMeta.id,
          name: failedMeta.name,
          size: failedMeta.size,
          mimeType: failedMeta.mimeType,
          error: new Error(reason)
        });
      }
    }
  }

  /**
   * Entry point for all incoming RTCDataChannel messages.
   */
  async handleMessage(data) {
    if (typeof data === 'string') {
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      await this._handleControlMessage(message);
      return;
    }

    let arrayBuffer;
    if (data instanceof ArrayBuffer) {
      arrayBuffer = data;
    } else if (data instanceof Blob) {
      arrayBuffer = await data.arrayBuffer();
    } else {
      return;
    }

    this._handleBinaryChunk(arrayBuffer);
  }

  async _handleControlMessage(message) {
    if (!message || typeof message.type !== 'string') return;

    switch (message.type) {
      case 'BATCH_START': {
        if (this.callbacks.onBatchStart) {
          this.callbacks.onBatchStart({
            count: Number(message.count) || 1,
            totalBytes: Number(message.totalBytes) || 0
          });
        }
        break;
      }

      case 'FILE_META': {
        this._startNewFile(message);
        break;
      }

      case 'FILE_COMPLETE': {
        this._completeCurrentFile(message);
        break;
      }

      case 'FILE_CANCEL': {
        this.reset(message.reason || 'Transfer cancelled by sender.');
        break;
      }

      case 'BATCH_COMPLETE': {
        if (this.callbacks.onBatchComplete) {
          this.callbacks.onBatchComplete();
        }
        break;
      }

      default:
        break;
    }
  }

  _startNewFile(meta) {
    // Validate incoming metadata
    const name = this._sanitizeFilename(meta.name);
    const size = Number(meta.size);
    const mimeType = typeof meta.mimeType === 'string' && meta.mimeType ? meta.mimeType : 'application/octet-stream';

    if (!Number.isFinite(size) || size < 0 || size > this.maxFileSize) {
      const errMsg = `Rejected "${name}": invalid or oversized file (${size} bytes).`;
      this._sendAck(meta.id, 'error', errMsg);
      if (this.callbacks.onError) {
        this.callbacks.onError({
          id: meta.id,
          name,
          size: 0,
          mimeType,
          error: new Error(errMsg)
        });
      }
      return;
    }

    this.current = {
      meta: {
        id: String(meta.id || Date.now()),
        name,
        size,
        mimeType
      },
      chunks: [],
      receivedBytes: 0,
      hasher: new IncrementalSha256(),
      startTime: performance.now(),
      lastUiUpdate: 0
    };

    if (this.callbacks.onFileStart) {
      this.callbacks.onFileStart(this.current.meta);
    }
  }

  _handleBinaryChunk(buffer) {
    if (!this.current) return;

    const { meta } = this.current;
    const nextSize = this.current.receivedBytes + buffer.byteLength;

    if (nextSize > meta.size) {
      const errMsg = `Received more bytes than expected for "${meta.name}".`;
      this._sendAck(meta.id, 'size_mismatch', errMsg);
      this.reset(errMsg);
      return;
    }

    this.current.chunks.push(buffer);
    this.current.receivedBytes = nextSize;
    this.current.hasher.update(buffer);

    const now = performance.now();
    if (now - this.current.lastUiUpdate >= 60 || nextSize === meta.size) {
      this.current.lastUiUpdate = now;
      this._emitProgress();
    }
  }

  _completeCurrentFile(message) {
    if (!this.current) return;

    const { meta, chunks, receivedBytes, hasher } = this.current;
    const sizeMatch = receivedBytes === meta.size;

    if (!sizeMatch) {
      const errMsg = `File size mismatch for "${meta.name}": expected ${meta.size} bytes, got ${receivedBytes} bytes.`;
      this._sendAck(meta.id, 'size_mismatch', errMsg);
      this.reset(errMsg);
      return;
    }

    const computedSha256 = hasher.digestHex();
    const expectedSha256 = typeof message.sha256 === 'string' ? message.sha256 : null;
    const sha256Match = expectedSha256 ? computedSha256 === expectedSha256 : true;

    if (!sha256Match) {
      const errMsg = `Checksum verification failed for "${meta.name}".`;
      this._sendAck(meta.id, 'checksum_mismatch', errMsg);
      this.reset(errMsg);
      return;
    }

    // Reconstruct original file using Blob, preserving MIME type and filename
    const blob = new Blob(chunks, { type: meta.mimeType });
    const objectUrl = URL.createObjectURL(blob);

    // Clear chunk references so only the Blob holds the data
    this.current.chunks = [];
    this.current = null;

    this._sendAck(meta.id, 'verified', 'File received and verified.', Boolean(expectedSha256));

    if (this.callbacks.onFileReceived) {
      this.callbacks.onFileReceived({
        id: meta.id,
        name: meta.name,
        size: meta.size,
        mimeType: meta.mimeType,
        blob,
        objectUrl,
        sha256: computedSha256,
        checksumVerified: Boolean(expectedSha256)
      });
    }
  }

  _emitProgress() {
    if (!this.current || !this.callbacks.onProgress) return;
    const { meta, receivedBytes, startTime } = this.current;
    const elapsedSec = Math.max((performance.now() - startTime) / 1000, 0.001);
    const bytesPerSec = receivedBytes / elapsedSec;
    const speedMBps = bytesPerSec / (1024 * 1024);
    const remainingBytes = Math.max(0, meta.size - receivedBytes);
    const etaSeconds = bytesPerSec > 0 ? remainingBytes / bytesPerSec : 0;
    const percent = meta.size > 0 ? Math.min(100, (receivedBytes / meta.size) * 100) : 100;

    this.callbacks.onProgress({
      id: meta.id,
      name: meta.name,
      receivedBytes,
      totalBytes: meta.size,
      percent,
      speedMBps,
      etaSeconds
    });
  }

  _sendAck(id, status, message, sha256Match = false) {
    if (this.callbacks.sendControlMessage) {
      try {
        this.callbacks.sendControlMessage({
          type: 'FILE_ACK',
          id,
          status,
          message,
          sha256Match
        });
      } catch {
        // Ignore if DataChannel closed before ACK could be sent
      }
    }
  }

  _sanitizeFilename(rawName) {
    if (typeof rawName !== 'string' || !rawName.trim()) {
      return 'received-file';
    }
    // Strip path traversal characters while preserving original extension
    return rawName.replace(/[/\\?%*:|"<>]/g, '_').trim();
  }
}
