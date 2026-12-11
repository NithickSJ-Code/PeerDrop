/**
 * PeerDrop Transfer History Manager
 *
 * Persists transfer metadata (file name, size, timestamp, direction, status)
 * in browser localStorage. Actual file contents are NEVER stored.
 */

const HISTORY_STORAGE_KEY = 'peerdrop_transfer_history_v1';
const MAX_HISTORY_ITEMS = 100;

export class TransferHistory {
  constructor() {
    this.items = this._load();
  }

  _load() {
    try {
      const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  _save() {
    try {
      localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(this.items));
    } catch {
      // Ignore storage quota errors gracefully
    }
  }

  /**
   * Records a transfer event in history.
   * @param {Object} entry
   * @param {string} entry.fileName
   * @param {number} entry.fileSize
   * @param {string} entry.fileType
   * @param {'sent'|'received'} entry.direction
   * @param {'completed'|'failed'|'cancelled'} entry.status
   * @param {boolean|null} [entry.checksumVerified]
   */
  addEntry({ fileName, fileSize, fileType, direction, status, checksumVerified = null }) {
    const record = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      fileName: String(fileName || 'unknown'),
      fileSize: Number(fileSize) || 0,
      fileType: String(fileType || 'application/octet-stream'),
      direction: direction === 'received' ? 'received' : 'sent',
      status: ['completed', 'failed', 'cancelled'].includes(status) ? status : 'failed',
      checksumVerified,
      timestamp: new Date().toISOString()
    };

    this.items.unshift(record);
    if (this.items.length > MAX_HISTORY_ITEMS) {
      this.items = this.items.slice(0, MAX_HISTORY_ITEMS);
    }
    this._save();
    return record;
  }

  getAll() {
    return [...this.items];
  }

  clear() {
    this.items = [];
    try {
      localStorage.removeItem(HISTORY_STORAGE_KEY);
    } catch {
      // Ignore
    }
  }

  /**
   * Computes aggregate statistics across completed transfers.
   */
  getStats() {
    let totalFiles = 0;
    let totalBytes = 0;

    for (const item of this.items) {
      if (item.status === 'completed') {
        totalFiles += 1;
        totalBytes += Number(item.fileSize) || 0;
      }
    }

    return { totalFiles, totalBytes };
  }
}
