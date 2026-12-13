/**
 * PeerDrop Application Controller
 *
 * Coordinates UI state, theme switching, Socket.IO signaling,
 * WebRTC peer connections, chunked file transfers, and transfer history.
 */

import { SignalingClient } from './signaling.js';
import { WebRTCManager } from './webrtc.js';
import { FileSender, DEFAULT_CHUNK_SIZE } from './fileSender.js';
import { FileReceiver } from './fileReceiver.js';
import { TransferHistory } from './history.js';

const THEME_STORAGE_KEY = 'peerdrop_theme_v1';
const LARGE_FILE_WARNING_BYTES = 500 * 1024 * 1024; // 500 MB RAM advisory

// ==========================================================================
// Utility Formatters
// ==========================================================================
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, idx);
  return `${value >= 100 || idx === 0 ? value.toFixed(0) : value.toFixed(2)} ${units[idx]}`;
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '--';
  const rounded = Math.ceil(seconds);
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  return `${mins}m ${secs}s`;
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = String(str ?? '');
  return div.innerHTML;
}

// ==========================================================================
// Application State
// ==========================================================================
const state = {
  role: null, // 'sender' | 'receiver' | null
  roomCode: null,
  selectedFiles: [],
  receivedUrls: [],
  maxFileSizeBytes: 2 * 1024 * 1024 * 1024
};

// ==========================================================================
// DOM Elements
// ==========================================================================
const dom = {
  connectionBadge: document.getElementById('connectionBadge'),
  connectionStatusText: document.getElementById('connectionStatusText'),
  themeToggleBtn: document.getElementById('themeToggleBtn'),
  themeIcon: document.getElementById('themeIcon'),
  compatBanner: document.getElementById('compatBanner'),
  compatBannerText: document.getElementById('compatBannerText'),

  statTotalFiles: document.getElementById('statTotalFiles'),
  statTotalBytes: document.getElementById('statTotalBytes'),
  lanUrlText: document.getElementById('lanUrlText'),

  modeSelector: document.getElementById('modeSelector'),
  chooseSendBtn: document.getElementById('chooseSendBtn'),
  chooseReceiveBtn: document.getElementById('chooseReceiveBtn'),

  // Sender DOM
  senderPanel: document.getElementById('senderPanel'),
  senderBackBtn: document.getElementById('senderBackBtn'),
  senderRoomCode: document.getElementById('senderRoomCode'),
  copyCodeBtn: document.getElementById('copyCodeBtn'),
  senderWaitStatus: document.getElementById('senderWaitStatus'),
  chunkSizeSelect: document.getElementById('chunkSizeSelect'),
  dropZone: document.getElementById('dropZone'),
  fileInput: document.getElementById('fileInput'),
  selectedFilesWrap: document.getElementById('selectedFilesWrap'),
  selectedFilesSummary: document.getElementById('selectedFilesSummary'),
  selectedFilesList: document.getElementById('selectedFilesList'),
  clearSelectedBtn: document.getElementById('clearSelectedBtn'),
  sendFilesBtn: document.getElementById('sendFilesBtn'),
  uploadProgressCard: document.getElementById('uploadProgressCard'),
  uploadFileName: document.getElementById('uploadFileName'),
  uploadProgressBar: document.getElementById('uploadProgressBar'),
  uploadPercent: document.getElementById('uploadPercent'),
  uploadBytes: document.getElementById('uploadBytes'),
  uploadSpeed: document.getElementById('uploadSpeed'),
  uploadEta: document.getElementById('uploadEta'),
  cancelSendBtn: document.getElementById('cancelSendBtn'),

  // Receiver DOM
  receiverPanel: document.getElementById('receiverPanel'),
  receiverBackBtn: document.getElementById('receiverBackBtn'),
  joinRoomForm: document.getElementById('joinRoomForm'),
  roomCodeInput: document.getElementById('roomCodeInput'),
  connectRoomBtn: document.getElementById('connectRoomBtn'),
  joinErrorMsg: document.getElementById('joinErrorMsg'),
  receiverStatusBox: document.getElementById('receiverStatusBox'),
  receiverStatusText: document.getElementById('receiverStatusText'),
  receiverEmptyState: document.getElementById('receiverEmptyState'),
  receivedFilesList: document.getElementById('receivedFilesList'),
  downloadProgressCard: document.getElementById('downloadProgressCard'),
  downloadFileName: document.getElementById('downloadFileName'),
  downloadFileMeta: document.getElementById('downloadFileMeta'),
  downloadProgressBar: document.getElementById('downloadProgressBar'),
  downloadPercent: document.getElementById('downloadPercent'),
  downloadBytes: document.getElementById('downloadBytes'),
  downloadSpeed: document.getElementById('downloadSpeed'),
  downloadEta: document.getElementById('downloadEta'),

  // History DOM
  clearHistoryBtn: document.getElementById('clearHistoryBtn'),
  historyEmptyState: document.getElementById('historyEmptyState'),
  historyTableWrap: document.getElementById('historyTableWrap'),
  historyTableBody: document.getElementById('historyTableBody'),

  // Modal & Toast
  confirmModal: document.getElementById('confirmModal'),
  confirmModalBody: document.getElementById('confirmModalBody'),
  confirmCancelBtn: document.getElementById('confirmCancelBtn'),
  confirmProceedBtn: document.getElementById('confirmProceedBtn'),
  toastContainer: document.getElementById('toastContainer')
};

// ==========================================================================
// Toast Notifications & Connection Status
// ==========================================================================
function showToast(message, type = 'info') {
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;

  const iconClass =
    type === 'success'
      ? 'fa-circle-check'
      : type === 'error'
      ? 'fa-circle-exclamation'
      : 'fa-circle-info';

  toast.innerHTML = `<i class="fa-solid ${iconClass}"></i><span>${escapeHtml(message)}</span>`;
  dom.toastContainer.appendChild(toast);

  setTimeout(() => {
    toast.remove();
  }, 4500);
}

function setConnectionStatus(statusType, text) {
  dom.connectionBadge.className = `status-badge status-${statusType}`;
  dom.connectionStatusText.textContent = text;
}

// ==========================================================================
// Theme Management
// ==========================================================================
function initTheme() {
  const saved = localStorage.getItem(THEME_STORAGE_KEY) || 'light';
  applyTheme(saved);

  dom.themeToggleBtn.addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme') || 'light';
    const next = current === 'light' ? 'dark' : 'light';
    applyTheme(next);
    localStorage.setItem(THEME_STORAGE_KEY, next);
  });
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  dom.themeIcon.className = theme === 'dark' ? 'fa-solid fa-sun' : 'fa-solid fa-moon';
}

// ==========================================================================
// Browser Support & Server Info
// ==========================================================================
function checkBrowserCompatibility() {
  const missing = [];
  if (typeof window.RTCPeerConnection !== 'function') missing.push('WebRTC (RTCPeerConnection)');
  if (!window.File || typeof window.File.prototype.slice !== 'function') missing.push('File.slice()');
  if (!window.Blob) missing.push('Blob API');

  if (missing.length > 0) {
    dom.compatBannerText.textContent = `Your browser is missing required features: ${missing.join(', ')}. Please use a modern browser (Chrome, Edge, Firefox, or Safari).`;
    dom.compatBanner.classList.remove('hidden');
    dom.chooseSendBtn.disabled = true;
    dom.chooseReceiveBtn.disabled = true;
    return false;
  }
  return true;
}

function isLocalHostname(hostname) {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname.startsWith('192.168.') ||
    hostname.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname)
  );
}

async function fetchServerInfo() {
  try {
    const res = await fetch('/api/info');
    if (!res.ok) return;
    const info = await res.json();
    if (info.maxFileSizeBytes) {
      state.maxFileSizeBytes = info.maxFileSizeBytes;
      fileSender.maxFileSize = info.maxFileSizeBytes;
      fileReceiver.maxFileSize = info.maxFileSizeBytes;
    }
    if (Array.isArray(info.iceServers)) {
      webrtc.setIceServers(info.iceServers);
    }
    if (!isLocalHostname(window.location.hostname)) {
      dom.lanUrlText.textContent = window.location.origin;
    } else if (Array.isArray(info.localIPs) && info.localIPs.length > 0) {
      dom.lanUrlText.textContent = `http://${info.localIPs[0].address}:${info.port}`;
    } else {
      dom.lanUrlText.textContent = window.location.origin;
    }
  } catch {
    dom.lanUrlText.textContent = window.location.origin;
  }
}

// ==========================================================================
// Core Module Instances
// ==========================================================================
const history = new TransferHistory();
const signaling = new SignalingClient();

const fileSender = new FileSender({
  chunkSize: DEFAULT_CHUNK_SIZE,
  maxFileSize: state.maxFileSizeBytes,
  onBatchStart: ({ count, totalBytes }) => {
    dom.uploadProgressCard.classList.remove('hidden');
    dom.sendFilesBtn.disabled = true;
    showToast(`Starting transfer of ${count} file(s) (${formatBytes(totalBytes)})...`, 'info');
  },
  onFileStart: ({ name, size, fileIndex, totalFiles }) => {
    dom.uploadFileName.textContent = `${name} (${fileIndex + 1}/${totalFiles})`;
    dom.uploadProgressBar.style.width = '0%';
    dom.uploadPercent.textContent = '0%';
    dom.uploadBytes.textContent = `0 B / ${formatBytes(size)}`;
    dom.uploadSpeed.textContent = '0.00 MB/s';
    dom.uploadEta.textContent = 'ETA: --';
  },
  onProgress: ({ sentBytes, totalBytes, percent, speedMBps, etaSeconds }) => {
    dom.uploadProgressBar.style.width = `${percent.toFixed(1)}%`;
    dom.uploadPercent.textContent = `${percent.toFixed(1)}%`;
    dom.uploadBytes.textContent = `${formatBytes(sentBytes)} / ${formatBytes(totalBytes)}`;
    dom.uploadSpeed.textContent = `${speedMBps.toFixed(2)} MB/s`;
    dom.uploadEta.textContent = `ETA: ${formatEta(etaSeconds)}`;
  },
  onFileComplete: ({ name, size, mimeType, checksumVerified }) => {
    history.addEntry({
      fileName: name,
      fileSize: size,
      fileType: mimeType,
      direction: 'sent',
      status: 'completed',
      checksumVerified
    });
    renderHistoryAndStats();
  },
  onBatchComplete: () => {
    showToast('All files sent and verified by receiver!', 'success');
    dom.sendFilesBtn.disabled = !webrtc.isDataChannelOpen || state.selectedFiles.length === 0;
  },
  onError: ({ name, size, mimeType, error }) => {
    history.addEntry({
      fileName: name,
      fileSize: size,
      fileType: mimeType,
      direction: 'sent',
      status: error.message.includes('cancel') ? 'cancelled' : 'failed'
    });
    renderHistoryAndStats();
    showToast(error.message || 'File transfer failed.', 'error');
    dom.sendFilesBtn.disabled = !webrtc.isDataChannelOpen || state.selectedFiles.length === 0;
  }
});

const fileReceiver = new FileReceiver({
  maxFileSize: state.maxFileSizeBytes,
  sendControlMessage: (payload) => webrtc.sendControlMessage(payload),
  onFileStart: (meta) => {
    dom.downloadProgressCard.classList.remove('hidden');
    dom.downloadFileName.textContent = meta.name;
    dom.downloadFileMeta.textContent = `${formatBytes(meta.size)} • ${meta.mimeType}`;
    dom.downloadProgressBar.style.width = '0%';
    dom.downloadPercent.textContent = '0%';
    dom.downloadBytes.textContent = `0 B / ${formatBytes(meta.size)}`;
    dom.downloadSpeed.textContent = '0.00 MB/s';
    dom.downloadEta.textContent = 'ETA: --';
  },
  onProgress: ({ receivedBytes, totalBytes, percent, speedMBps, etaSeconds }) => {
    dom.downloadProgressBar.style.width = `${percent.toFixed(1)}%`;
    dom.downloadPercent.textContent = `${percent.toFixed(1)}%`;
    dom.downloadBytes.textContent = `${formatBytes(receivedBytes)} / ${formatBytes(totalBytes)}`;
    dom.downloadSpeed.textContent = `${speedMBps.toFixed(2)} MB/s`;
    dom.downloadEta.textContent = `ETA: ${formatEta(etaSeconds)}`;
  },
  onFileReceived: (fileData) => {
    state.receivedUrls.push(fileData.objectUrl);
    appendReceivedFileItem(fileData);
    history.addEntry({
      fileName: fileData.name,
      fileSize: fileData.size,
      fileType: fileData.mimeType,
      direction: 'received',
      status: 'completed',
      checksumVerified: fileData.checksumVerified
    });
    renderHistoryAndStats();
    showToast(`Received "${fileData.name}" (${fileData.checksumVerified ? 'SHA-256 verified' : 'size verified'}).`, 'success');
  },
  onError: ({ name, size, mimeType, error }) => {
    history.addEntry({
      fileName: name,
      fileSize: size,
      fileType: mimeType,
      direction: 'received',
      status: 'failed'
    });
    renderHistoryAndStats();
    showToast(error.message || 'Error receiving file.', 'error');
  }
});

const webrtc = new WebRTCManager({
  onIceCandidate: (candidate) => {
    if (state.roomCode) {
      signaling.sendIceCandidate(state.roomCode, candidate);
    }
  },
  onConnectionStateChange: (connState) => {
    if (connState === 'connected') {
      setConnectionStatus('connected', 'P2P Connected (Encrypted)');
    } else if (connState === 'connecting') {
      setConnectionStatus('connecting', 'Establishing P2P...');
    } else if (connState === 'failed' || connState === 'disconnected') {
      setConnectionStatus('error', 'P2P Connection Lost');
      if (fileSender.isSending) {
        fileSender.abort('Peer connection lost during transfer.');
      }
      fileReceiver.reset('Peer connection lost during transfer.');
      showToast('WebRTC peer connection failed or disconnected.', 'error');
      updateSendButtonState();
    }
  },
  onDataChannelOpen: () => {
    setConnectionStatus('connected', 'P2P Ready (Encrypted)');
    if (state.role === 'sender') {
      dom.senderWaitStatus.classList.add('paired');
      dom.senderWaitStatus.innerHTML = '<span class="pulse-ring"></span><span>Receiver connected! Ready to send files.</span>';
      updateSendButtonState();
    } else if (state.role === 'receiver') {
      dom.receiverStatusBox.classList.remove('hidden');
      dom.receiverStatusBox.classList.add('paired');
      dom.receiverStatusText.textContent = 'Connected to sender! Waiting for incoming files...';
    }
    showToast('Direct P2P DataChannel established!', 'success');
  },
  onDataChannelClose: () => {
    if (fileSender.isSending) {
      fileSender.abort('DataChannel closed during transfer.');
    }
    fileReceiver.reset('DataChannel closed during transfer.');
    updateSendButtonState();
  },
  onDataChannelError: (err) => {
    showToast(`DataChannel error: ${err.message}`, 'error');
  },
  onDataChannelMessage: (data) => {
    if (state.role === 'sender' && typeof data === 'string') {
      try {
        fileSender.handleControlMessage(JSON.parse(data));
      } catch {
        // Ignore malformed JSON
      }
      return;
    }
    if (state.role === 'receiver') {
      fileReceiver.handleMessage(data);
    }
  }
});

// ==========================================================================
// Signaling Event Bindings
// ==========================================================================
function bindSignalingEvents() {
  signaling.on('connect', () => {
    if (!webrtc.isDataChannelOpen) {
      setConnectionStatus('disconnected', 'Signaling Online');
    }
  });

  signaling.on('disconnect', () => {
    setConnectionStatus('error', 'Server Disconnected');
    if (state.role) {
      showToast('Disconnected from signaling server. Check your network connection.', 'error');
    }
  });

  signaling.on('connect_error', () => {
    setConnectionStatus('error', 'Signaling Offline');
  });

  signaling.on('room-created', ({ roomCode }) => {
    state.roomCode = roomCode;
    dom.senderRoomCode.textContent = roomCode;
    dom.senderWaitStatus.classList.remove('paired');
    dom.senderWaitStatus.innerHTML = '<span class="pulse-ring"></span><span>Waiting for receiver to join...</span>';
    setConnectionStatus('connecting', `Room ${roomCode} Waiting`);
  });

  signaling.on('peer-joined', async ({ roomCode }) => {
    if (state.role !== 'sender' || state.roomCode !== roomCode) return;
    try {
      setConnectionStatus('connecting', 'Negotiating WebRTC...');
      webrtc.initConnection(true);
      const offer = await webrtc.createOffer();
      signaling.sendOffer(roomCode, offer);
    } catch (err) {
      showToast(`Failed to initiate WebRTC offer: ${err.message}`, 'error');
    }
  });

  signaling.on('room-joined', ({ roomCode }) => {
    state.roomCode = roomCode;
    dom.joinErrorMsg.classList.add('hidden');
    dom.receiverStatusBox.classList.remove('hidden', 'paired');
    dom.receiverStatusText.textContent = `Joined room ${roomCode}. Establishing P2P link...`;
    setConnectionStatus('connecting', `Joining ${roomCode}...`);
    webrtc.initConnection(false);
  });

  signaling.on('webrtc-offer', async ({ roomCode, offer }) => {
    if (state.role !== 'receiver' || state.roomCode !== roomCode) return;
    try {
      const answer = await webrtc.handleOfferAndCreateAnswer(offer);
      signaling.sendAnswer(roomCode, answer);
    } catch (err) {
      showToast(`Failed to handle WebRTC offer: ${err.message}`, 'error');
    }
  });

  signaling.on('webrtc-answer', async ({ roomCode, answer }) => {
    if (state.role !== 'sender' || state.roomCode !== roomCode) return;
    try {
      await webrtc.handleAnswer(answer);
    } catch (err) {
      showToast(`Failed to complete WebRTC handshake: ${err.message}`, 'error');
    }
  });

  signaling.on('webrtc-ice-candidate', async ({ roomCode, candidate }) => {
    if (state.roomCode !== roomCode) return;
    await webrtc.addIceCandidate(candidate);
  });

  signaling.on('room-error', ({ message }) => {
    if (state.role === 'receiver') {
      dom.joinErrorMsg.textContent = message;
      dom.joinErrorMsg.classList.remove('hidden');
    }
    showToast(message, 'error');
  });

  signaling.on('room-expired', ({ message }) => {
    showToast(message || 'Room expired due to inactivity.', 'error');
    resetToDashboard();
  });

  signaling.on('peer-disconnected', ({ role, reason }) => {
    if (fileSender.isSending) {
      fileSender.abort(reason || 'Receiver disconnected.');
    }
    fileReceiver.reset(reason || 'Sender disconnected.');
    webrtc.close();

    if (state.role === 'sender' && role === 'receiver') {
      dom.senderWaitStatus.classList.remove('paired');
      dom.senderWaitStatus.innerHTML = '<span class="pulse-ring"></span><span>Receiver disconnected. Waiting for a receiver to join...</span>';
      setConnectionStatus('connecting', `Room ${state.roomCode} Waiting`);
      updateSendButtonState();
      showToast('Receiver disconnected from the room.', 'info');
    } else {
      showToast(reason || 'Peer disconnected.', 'error');
      resetToDashboard();
    }
  });
}

// ==========================================================================
// UI Actions & File Selection
// ==========================================================================
function openSenderMode() {
  if (!signaling.isConnected) {
    showToast('Connecting to signaling server, please try again in a moment.', 'error');
    return;
  }
  state.role = 'sender';
  dom.modeSelector.classList.add('hidden');
  dom.receiverPanel.classList.add('hidden');
  dom.senderPanel.classList.remove('hidden');
  dom.uploadProgressCard.classList.add('hidden');
  signaling.createRoom();
}

function openReceiverMode() {
  if (!signaling.isConnected) {
    showToast('Connecting to signaling server, please try again in a moment.', 'error');
    return;
  }
  state.role = 'receiver';
  dom.modeSelector.classList.add('hidden');
  dom.senderPanel.classList.add('hidden');
  dom.receiverPanel.classList.remove('hidden');
  dom.joinErrorMsg.classList.add('hidden');
  dom.receiverStatusBox.classList.add('hidden');
  dom.downloadProgressCard.classList.add('hidden');
  dom.roomCodeInput.value = '';
  dom.roomCodeInput.focus();
}

function resetToDashboard() {
  if (fileSender.isSending) {
    fileSender.abort('Session ended.');
  }
  fileReceiver.reset();
  webrtc.close();
  signaling.leaveRoom();

  state.role = null;
  state.roomCode = null;
  dom.senderPanel.classList.add('hidden');
  dom.receiverPanel.classList.add('hidden');
  dom.modeSelector.classList.remove('hidden');
  setConnectionStatus(signaling.isConnected ? 'disconnected' : 'error', signaling.isConnected ? 'Signaling Online' : 'Offline');
}

function addFilesToQueue(fileList) {
  const incoming = Array.from(fileList || []);
  if (incoming.length === 0) return;

  for (const file of incoming) {
    if (file.size > state.maxFileSizeBytes) {
      showToast(`"${file.name}" exceeds max allowed size (${formatBytes(state.maxFileSizeBytes)}).`, 'error');
      continue;
    }
    if (file.size > LARGE_FILE_WARNING_BYTES) {
      showToast(`"${file.name}" is large (${formatBytes(file.size)}). Receiver browser RAM limits may apply.`, 'info');
    }
    const exists = state.selectedFiles.some((f) => f.name === file.name && f.size === file.size && f.lastModified === file.lastModified);
    if (!exists) {
      state.selectedFiles.push(file);
    }
  }
  renderSelectedFiles();
}

function renderSelectedFiles() {
  if (state.selectedFiles.length === 0) {
    dom.selectedFilesWrap.classList.add('hidden');
    dom.selectedFilesList.innerHTML = '';
    updateSendButtonState();
    return;
  }

  dom.selectedFilesWrap.classList.remove('hidden');
  const totalBytes = state.selectedFiles.reduce((sum, f) => sum + f.size, 0);
  dom.selectedFilesSummary.textContent = `${state.selectedFiles.length} file(s) • ${formatBytes(totalBytes)}`;

  dom.selectedFilesList.innerHTML = '';
  state.selectedFiles.forEach((file, index) => {
    const li = document.createElement('li');
    li.className = 'file-item';
    li.innerHTML = `
      <div class="file-item-meta">
        <span class="file-item-name">${escapeHtml(file.name)}</span>
        <span class="file-item-sub">${formatBytes(file.size)} • ${escapeHtml(file.type || 'application/octet-stream')}</span>
      </div>
      <button class="btn btn-text-danger btn-sm" type="button" data-remove-index="${index}" title="Remove file">
        <i class="fa-solid fa-xmark"></i>
      </button>
    `;
    dom.selectedFilesList.appendChild(li);
  });

  updateSendButtonState();
}

function updateSendButtonState() {
  dom.sendFilesBtn.disabled =
    !webrtc.isDataChannelOpen || state.selectedFiles.length === 0 || fileSender.isSending;
}

function appendReceivedFileItem({ name, size, mimeType, objectUrl, checksumVerified }) {
  dom.receiverEmptyState.classList.add('hidden');
  dom.receivedFilesList.classList.remove('hidden');

  const li = document.createElement('li');
  li.className = 'file-item';
  li.innerHTML = `
    <div class="file-item-meta">
      <span class="file-item-name">${escapeHtml(name)}</span>
      <span class="file-item-sub">
        ${formatBytes(size)} • ${escapeHtml(mimeType)}
        ${checksumVerified ? ' • <span style="color:#34d399">SHA-256 Verified</span>' : ''}
      </span>
    </div>
    <a class="btn btn-primary btn-sm" href="${objectUrl}" download="${escapeHtml(name)}">
      <i class="fa-solid fa-download"></i> Download
    </a>
  `;
  dom.receivedFilesList.prepend(li);
}

function renderHistoryAndStats() {
  const stats = history.getStats();
  dom.statTotalFiles.textContent = String(stats.totalFiles);
  dom.statTotalBytes.textContent = formatBytes(stats.totalBytes);

  const items = history.getAll();
  if (items.length === 0) {
    dom.historyEmptyState.classList.remove('hidden');
    dom.historyTableWrap.classList.add('hidden');
    dom.historyTableBody.innerHTML = '';
    return;
  }

  dom.historyEmptyState.classList.add('hidden');
  dom.historyTableWrap.classList.remove('hidden');
  dom.historyTableBody.innerHTML = items
    .map((item) => {
      const dateStr = new Date(item.timestamp).toLocaleString();
      const dirBadge =
        item.direction === 'sent'
          ? '<span class="badge badge-sent"><i class="fa-solid fa-arrow-up"></i> Sent</span>'
          : '<span class="badge badge-received"><i class="fa-solid fa-arrow-down"></i> Received</span>';
      const statusBadge = `<span class="badge badge-${item.status}">${escapeHtml(item.status)}</span>`;

      return `
        <tr>
          <td>${escapeHtml(item.fileName)}</td>
          <td>${formatBytes(item.fileSize)}</td>
          <td>${dirBadge}</td>
          <td>${statusBadge}</td>
          <td>${escapeHtml(dateStr)}</td>
        </tr>
      `;
    })
    .join('');
}

// ==========================================================================
// Event Listeners
// ==========================================================================
function bindUIEvents() {
  dom.chooseSendBtn.addEventListener('click', openSenderMode);
  dom.chooseReceiveBtn.addEventListener('click', openReceiverMode);
  dom.senderBackBtn.addEventListener('click', resetToDashboard);
  dom.receiverBackBtn.addEventListener('click', resetToDashboard);

  dom.copyCodeBtn.addEventListener('click', async () => {
    if (!state.roomCode) return;
    try {
      await navigator.clipboard.writeText(state.roomCode);
      showToast(`Copied room code ${state.roomCode} to clipboard.`, 'success');
    } catch {
      showToast('Clipboard access unavailable. Please copy the code manually.', 'error');
    }
  });

  dom.chunkSizeSelect.addEventListener('change', (e) => {
    fileSender.setChunkSize(Number(e.target.value));
  });

  // Drag & drop + file picker
  dom.dropZone.addEventListener('click', () => dom.fileInput.click());
  dom.dropZone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      dom.fileInput.click();
    }
  });

  dom.fileInput.addEventListener('change', (e) => {
    addFilesToQueue(e.target.files);
    dom.fileInput.value = '';
  });

  dom.dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dom.dropZone.classList.add('drag-over');
  });

  dom.dropZone.addEventListener('dragleave', () => {
    dom.dropZone.classList.remove('drag-over');
  });

  dom.dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dom.dropZone.classList.remove('drag-over');
    addFilesToQueue(e.dataTransfer.files);
  });

  dom.selectedFilesList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-index]');
    if (!btn) return;
    const idx = Number(btn.getAttribute('data-remove-index'));
    if (Number.isInteger(idx) && idx >= 0 && idx < state.selectedFiles.length) {
      state.selectedFiles.splice(idx, 1);
      renderSelectedFiles();
    }
  });

  dom.clearSelectedBtn.addEventListener('click', () => {
    state.selectedFiles = [];
    renderSelectedFiles();
  });

  // Send Confirmation Modal
  dom.sendFilesBtn.addEventListener('click', () => {
    if (state.selectedFiles.length === 0) {
      showToast('Please select at least one file before sending.', 'error');
      return;
    }
    const totalBytes = state.selectedFiles.reduce((sum, f) => sum + f.size, 0);
    dom.confirmModalBody.textContent = `Send ${state.selectedFiles.length} file(s) (${formatBytes(totalBytes)}) directly to room ${state.roomCode}?`;
    dom.confirmModal.classList.remove('hidden');
  });

  dom.confirmCancelBtn.addEventListener('click', () => {
    dom.confirmModal.classList.add('hidden');
  });

  dom.confirmProceedBtn.addEventListener('click', async () => {
    dom.confirmModal.classList.add('hidden');
    try {
      await fileSender.sendFiles(state.selectedFiles, webrtc.dataChannel);
    } catch {
      // Error already handled via fileSender onError callback
    }
  });

  dom.cancelSendBtn.addEventListener('click', () => {
    fileSender.abort('Transfer cancelled by user.');
  });

  // Receiver Join Room Form
  dom.roomCodeInput.addEventListener('input', (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    dom.joinErrorMsg.classList.add('hidden');
  });

  dom.joinRoomForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const code = dom.roomCodeInput.value.trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(code)) {
      dom.joinErrorMsg.textContent = 'Please enter a valid 6-character alphanumeric room code.';
      dom.joinErrorMsg.classList.remove('hidden');
      return;
    }
    signaling.joinRoom(code);
  });

  // Clear History
  dom.clearHistoryBtn.addEventListener('click', () => {
    history.clear();
    renderHistoryAndStats();
    showToast('Transfer history cleared.', 'info');
  });

  window.addEventListener('beforeunload', () => {
    for (const url of state.receivedUrls) {
      URL.revokeObjectURL(url);
    }
    signaling.leaveRoom();
    webrtc.close();
  });
}

// ==========================================================================
// Bootstrap
// ==========================================================================
function init() {
  initTheme();
  renderHistoryAndStats();
  bindUIEvents();
  fetchServerInfo();

  if (checkBrowserCompatibility()) {
    bindSignalingEvents();
    try {
      signaling.connect();
    } catch (err) {
      showToast(err.message, 'error');
      setConnectionStatus('error', 'Signaling Error');
    }
  }
}

init();
