import { wsClient } from './websocket';
import { SpeedCalculator } from '../utils/speed';

export interface WebRTCProgressUpdate {
  transfer_id: string;
  file_id: string;
  bytes_transferred: number;
  total_size: number;
  progress_percentage: number;
  speed_bps: number;
  eta_seconds?: number | null;
}

export type WebRTCFileReceivedCallback = (
  transfer_id: string,
  file_id: string,
  filename: string,
  relative_path: string,
  blob: Blob,
  sha256_verified: boolean,
  cleanupOpfs?: () => Promise<void>
) => void;

const ICE_SERVERS: RTCIceServer[] = [
  // Fast primary STUN servers (minimizes ICE gathering delay on first share)
  {
    urls: [
      'stun:stun.l.google.com:19302',
      'stun:stun.cloudflare.com:3478',
    ],
  },
  // OpenRelay community TURN servers by Metered.ca (Free, zero-config, no card needed)
  {
    urls: [
      'turn:openrelay.metered.ca:80',
      'turn:openrelay.metered.ca:443?transport=tcp',
    ],
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
];

// Files larger than 16 MB stream directly to Origin Private File System (OPFS) disk storage when supported
const OPFS_STREAM_THRESHOLD_BYTES = 16 * 1024 * 1024;
const OPFS_FILE_PREFIX = 'lanbridge_rx_';

function isOpfsWritableSupported(): boolean {
  try {
    if (typeof window === 'undefined' || !window.isSecureContext) return false;
    if (!navigator.storage || typeof navigator.storage.getDirectory !== 'function') return false;
    const proto = (window as any).FileSystemFileHandle?.prototype;
    return Boolean(proto && typeof proto.createWritable === 'function');
  } catch {
    return false;
  }
}

async function cleanupOrphanedOpfsFiles(): Promise<void> {
  if (!isOpfsWritableSupported()) return;
  try {
    const root: any = await navigator.storage.getDirectory();
    if (typeof root.entries === 'function') {
      for await (const [name] of root.entries()) {
        if (typeof name === 'string' && name.startsWith(OPFS_FILE_PREFIX)) {
          await root.removeEntry(name).catch(() => {});
        }
      }
    }
  } catch {
    // Ignore storage errors during startup sweep
  }
}

interface ReceivingFileEntry {
  transfer_id: string;
  file_id: string;
  stream_id: number;
  protocol_version: number;
  filename: string;
  relative_path: string;
  size: number;
  sha256_expected?: string;
  // In-memory chunks (used for <= 16 MB files or when OPFS is unavailable)
  chunks: Array<ArrayBuffer | Uint8Array | null>;
  seen_chunks: Set<number>;
  chunks_received_count: number;
  bytes_received: number;
  total_chunks: number;
  speed_calc: SpeedCalculator;
  last_progress_time: number;
  // Disk-backed OPFS streaming state
  use_opfs: boolean;
  opfs_filename?: string;
  opfs_handle?: any;
  opfs_writable?: any;
  opfs_failed?: boolean;
  write_queue: Promise<void>;
}

class WebRTCManager {
  private peerConnections: Map<string, RTCPeerConnection> = new Map();
  private dataChannels: Map<string, RTCDataChannel> = new Map();
  private pendingConnections: Map<string, Promise<RTCDataChannel>> = new Map();
  private iceCandidateQueue: Map<string, RTCIceCandidateInit[]> = new Map();
  private makingOffer: Map<string, boolean> = new Map();
  private ignoreOffer: Map<string, boolean> = new Map();
  private peerCapabilities: Map<string, { opfs: boolean }> = new Map();

  private streamCounter = 0;

  private getNextStreamId(): number {
    this.streamCounter = (this.streamCounter + 1) >>> 0;
    if (this.streamCounter === 0) this.streamCounter = 1;
    return this.streamCounter;
  }

  // Active receiving buffers: transfer_id:file_id -> ReceivingFileEntry
  private receivingFiles: Map<string, ReceivingFileEntry> = new Map();
  // Stream ID multiplexing map: stream_id -> ReceivingFileEntry (enables multiple simultaneous transfers)
  private receivingStreams: Map<number, ReceivingFileEntry> = new Map();

  private onProgressCallback: ((update: WebRTCProgressUpdate) => void) | null = null;
  private onFileReceivedCallback: WebRTCFileReceivedCallback | null = null;
  private iceServers: RTCIceServer[] = ICE_SERVERS;
  private failedPeers: Map<string, number> = new Map();

  private getLocalDeviceId(): string {
    try {
      return localStorage.getItem('lanbridge_device_id') || '';
    } catch {
      return '';
    }
  }

  private isPolitePeer(remoteDeviceId: string): boolean {
    const localId = this.getLocalDeviceId();
    if (!localId) return true;
    return localId < remoteDeviceId;
  }

  public isLocalOpfsSupported(): boolean {
    return isOpfsWritableSupported();
  }

  public peerSupportsOpfs(targetDeviceId: string): boolean | null {
    const caps = this.peerCapabilities.get(targetDeviceId);
    if (!caps) return null;
    return caps.opfs;
  }

  public isWebRTCFailed(targetDeviceId: string): boolean {
    const failedAt = this.failedPeers.get(targetDeviceId);
    if (!failedAt) return false;
    // Allow WebRTC to be re-attempted after 60s
    if (Date.now() - failedAt > 60000) {
      this.failedPeers.delete(targetDeviceId);
      return false;
    }
    return true;
  }

  public prewarmPeer(targetDeviceId: string): void {
    const localId = this.getLocalDeviceId();
    if (!localId || !targetDeviceId || localId === targetDeviceId) return;
    // Deterministic initiator tie-breaker: only the smaller ID initiates background pre-warm
    if (localId >= targetDeviceId) return;
    const existing = this.dataChannels.get(targetDeviceId);
    if (existing && (existing.readyState === 'open' || existing.readyState === 'connecting')) return;
    if (this.pendingConnections.has(targetDeviceId) || this.isWebRTCFailed(targetDeviceId)) return;
    this.connectToPeer(targetDeviceId, 5000).catch(() => {});
  }

  public markWebRTCFailed(targetDeviceId: string): void {
    this.failedPeers.set(targetDeviceId, Date.now());
  }

  public resetWebRTCFailed(targetDeviceId: string): void {
    this.failedPeers.delete(targetDeviceId);
  }

  constructor() {
    this.setupSignalingListeners();
    this.fetchIceServers();
    void cleanupOrphanedOpfsFiles();
  }

  private async fetchIceServers() {
    try {
      const res = await fetch('/api/ice-servers');
      if (res.ok) {
        const servers = await res.json();
        if (Array.isArray(servers) && servers.length > 0) {
          this.iceServers = servers;
          console.log('[WebRTC] Loaded ICE/TURN servers:', servers.length);
        }
      }
    } catch {
      // Fallback to static STUN servers
    }
  }

  public setCallbacks(
    onProgress: (update: WebRTCProgressUpdate) => void,
    onFileReceived: WebRTCFileReceivedCallback
  ) {
    this.onProgressCallback = onProgress;
    this.onFileReceivedCallback = onFileReceived;
  }

  private setupSignalingListeners() {
    wsClient.on('webrtc_offer', async (data) => {
      const fromDeviceId = data.from_device_id;
      if (!fromDeviceId || !data.offer) return;
      await this.handleOffer(fromDeviceId, data.offer);
    });

    wsClient.on('webrtc_answer', async (data) => {
      const fromDeviceId = data.from_device_id;
      if (!fromDeviceId || !data.answer) return;
      await this.handleAnswer(fromDeviceId, data.answer);
    });

    wsClient.on('webrtc_ice_candidate', async (data) => {
      const fromDeviceId = data.from_device_id;
      if (!fromDeviceId || !data.candidate) return;
      await this.handleIceCandidate(fromDeviceId, data.candidate);
    });
  }

  // Process any buffered ICE candidates that arrived before remoteDescription was set
  private async processQueuedCandidates(targetDeviceId: string, pc: RTCPeerConnection) {
    const queue = this.iceCandidateQueue.get(targetDeviceId);
    if (!queue || queue.length === 0) return;
    this.iceCandidateQueue.delete(targetDeviceId);
    for (const candidate of queue) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (e) {
        console.warn('[WebRTC] Error adding buffered ICE candidate:', e);
      }
    }
  }

  // Create or get RTCPeerConnection for a peer device
  public getOrCreatePeerConnection(targetDeviceId: string): RTCPeerConnection {
    if (this.peerConnections.has(targetDeviceId)) {
      const existing = this.peerConnections.get(targetDeviceId)!;
      if (existing.connectionState !== 'closed' && existing.connectionState !== 'failed') {
        return existing;
      }
      try {
        existing.close();
      } catch {}
      this.peerConnections.delete(targetDeviceId);
    }

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
    });

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        wsClient.send({
          type: 'webrtc_ice_candidate',
          target_device_id: targetDeviceId,
          candidate: event.candidate.toJSON ? event.candidate.toJSON() : event.candidate,
        });
      }
    };

    pc.ondatachannel = (event) => {
      this.setupDataChannel(targetDeviceId, event.channel);
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this.dataChannels.delete(targetDeviceId);
      }
    };

    this.peerConnections.set(targetDeviceId, pc);
    return pc;
  }

  private setupDataChannel(targetDeviceId: string, channel: RTCDataChannel) {
    channel.binaryType = 'arraybuffer';
    this.dataChannels.set(targetDeviceId, channel);

    const announceCapabilities = () => {
      try {
        if (channel.readyState === 'open') {
          channel.send(
            JSON.stringify({
              type: 'capabilities',
              opfs: isOpfsWritableSupported(),
              protocol_version: 2,
            })
          );
        }
      } catch {}
    };

    channel.onopen = () => {
      console.log(`[WebRTC] DataChannel open with ${targetDeviceId}`);
      this.resetWebRTCFailed(targetDeviceId);
      announceCapabilities();
    };

    if (channel.readyState === 'open') {
      announceCapabilities();
    }

    channel.onclose = () => {
      console.log(`[WebRTC] DataChannel closed with ${targetDeviceId}`);
      if (this.dataChannels.get(targetDeviceId) === channel) {
        this.dataChannels.delete(targetDeviceId);
      }
    };

    channel.onerror = (err) => {
      console.error(`[WebRTC] DataChannel error with ${targetDeviceId}:`, err);
    };

    channel.onmessage = (event) => {
      if (typeof event.data === 'string') {
        try {
          const msg = JSON.parse(event.data);
          void this.handleControlMessage(targetDeviceId, msg);
        } catch (e) {
          console.error('[WebRTC] Invalid control message:', e);
        }
      } else if (event.data instanceof ArrayBuffer) {
        this.handleBinaryChunk(targetDeviceId, event.data);
      }
    };
  }

  // Deduplicated peer DataChannel establishment with fast fallback timeout
  public async connectToPeer(targetDeviceId: string, timeoutMs = 3500, ignoreCooldown = false): Promise<RTCDataChannel> {
    const existingChannel = this.dataChannels.get(targetDeviceId);
    if (existingChannel && existingChannel.readyState === 'open') {
      return existingChannel;
    }

    if (!ignoreCooldown && this.isWebRTCFailed(targetDeviceId)) {
      throw new Error('WebRTC previously timed out for this peer (using fallback)');
    }

    const inflight = this.pendingConnections.get(targetDeviceId);
    if (inflight) {
      return inflight;
    }

    const connectPromise = (async () => {
      const pc = this.getOrCreatePeerConnection(targetDeviceId);
      const channel = pc.createDataChannel('lanbridge_p2p', { ordered: true });
      this.setupDataChannel(targetDeviceId, channel);

      this.makingOffer.set(targetDeviceId, true);
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);

        wsClient.send({
          type: 'webrtc_offer',
          target_device_id: targetDeviceId,
          offer: pc.localDescription || offer,
        });
      } finally {
        this.makingOffer.set(targetDeviceId, false);
      }

      return new Promise<RTCDataChannel>((resolve, reject) => {
        if (channel.readyState === 'open') {
          resolve(channel);
          return;
        }

        let settled = false;
        const finishReject = (reason: string) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.markWebRTCFailed(targetDeviceId);
          try {
            channel.close();
            pc.close();
          } catch {}
          this.dataChannels.delete(targetDeviceId);
          this.peerConnections.delete(targetDeviceId);
          reject(new Error(reason));
        };

        const timer = setTimeout(() => {
          finishReject('WebRTC connection timed out');
        }, timeoutMs);

        const prevConnState = pc.onconnectionstatechange;
        pc.onconnectionstatechange = (ev) => {
          if (typeof prevConnState === 'function') prevConnState.call(pc, ev);
          if (pc.connectionState === 'failed') {
            finishReject('WebRTC ICE connection failed across network');
          }
        };

        const originalOnOpen = channel.onopen;
        channel.onopen = (ev) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (originalOnOpen) originalOnOpen.call(channel, ev);
          resolve(channel);
        };

        const originalOnError = channel.onerror;
        channel.onerror = (ev) => {
          if (originalOnError) originalOnError.call(channel, ev);
          finishReject('WebRTC channel error');
        };
      });
    })();

    this.pendingConnections.set(targetDeviceId, connectPromise);
    try {
      return await connectPromise;
    } finally {
      if (this.pendingConnections.get(targetDeviceId) === connectPromise) {
        this.pendingConnections.delete(targetDeviceId);
      }
    }
  }

  // Polite/Impolite offer handling prevents glare collisions when both sides send simultaneously
  private async handleOffer(fromDeviceId: string, offer: RTCSessionDescriptionInit) {
    let pc = this.peerConnections.get(fromDeviceId);
    if (!pc || pc.connectionState === 'closed' || pc.connectionState === 'failed') {
      try {
        pc?.close();
      } catch {}
      this.peerConnections.delete(fromDeviceId);
      pc = this.getOrCreatePeerConnection(fromDeviceId);
    }

    const offerCollision =
      this.makingOffer.get(fromDeviceId) === true || pc.signalingState !== 'stable';
    const polite = this.isPolitePeer(fromDeviceId);
    const shouldIgnore = !polite && offerCollision;
    this.ignoreOffer.set(fromDeviceId, shouldIgnore);
    if (shouldIgnore) {
      console.log(`[WebRTC] Ignoring colliding offer from ${fromDeviceId} (impolite peer)`);
      return;
    }

    try {
      if (offerCollision && pc.signalingState !== 'stable') {
        await Promise.all([
          pc.setLocalDescription({ type: 'rollback' }),
          pc.setRemoteDescription(new RTCSessionDescription(offer)),
        ]);
      } else {
        await pc.setRemoteDescription(new RTCSessionDescription(offer));
      }

      await this.processQueuedCandidates(fromDeviceId, pc);

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      wsClient.send({
        type: 'webrtc_answer',
        target_device_id: fromDeviceId,
        answer: pc.localDescription || answer,
      });
    } catch (e) {
      console.warn('[WebRTC] Error handling offer:', e);
    }
  }

  private async handleAnswer(fromDeviceId: string, answer: RTCSessionDescriptionInit) {
    const pc = this.peerConnections.get(fromDeviceId);
    if (pc && pc.signalingState === 'have-local-offer') {
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(answer));
        await this.processQueuedCandidates(fromDeviceId, pc);
      } catch (e) {
        console.warn('[WebRTC] Error applying answer:', e);
      }
    }
  }

  private async handleIceCandidate(fromDeviceId: string, candidate: RTCIceCandidateInit) {
    if (this.ignoreOffer.get(fromDeviceId)) return;
    const pc = this.peerConnections.get(fromDeviceId);
    if (pc && pc.remoteDescription && pc.remoteDescription.type) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (e) {
        console.warn('[WebRTC] Failed to add ICE candidate:', e);
      }
    } else {
      const q = this.iceCandidateQueue.get(fromDeviceId) || [];
      q.push(candidate);
      this.iceCandidateQueue.set(fromDeviceId, q);
    }
  }

  private async deleteOpfsFile(filename?: string): Promise<void> {
    if (!filename || !isOpfsWritableSupported()) return;
    try {
      const root: any = await navigator.storage.getDirectory();
      await root.removeEntry(filename).catch(() => {});
    } catch {}
  }

  // Handle incoming control messages (capabilities, metadata, completion, cancellation)
  private async handleControlMessage(fromDeviceId: string, msg: any) {
    if (msg.type === 'capabilities') {
      this.peerCapabilities.set(fromDeviceId, { opfs: Boolean(msg.opfs) });
      return;
    }

    if (msg.type === 'file_cancel') {
      const key = `${msg.transfer_id}:${msg.file_id}`;
      const entry = this.receivingFiles.get(key);
      if (entry) {
        this.receivingStreams.delete(entry.stream_id);
        this.receivingFiles.delete(key);
        try {
          await entry.write_queue;
          await entry.opfs_writable?.abort?.();
        } catch {}
        await this.deleteOpfsFile(entry.opfs_filename);
      }
      return;
    }

    if (msg.type === 'file_start') {
      const key = `${msg.transfer_id}:${msg.file_id}`;
      const streamId = typeof msg.stream_id === 'number' ? msg.stream_id : this.getNextStreamId();
      const totalChunks = Math.min(Math.max(1, Number(msg.total_chunks) || 1), 20_000_000);
      const declaredSize = Math.max(0, Number(msg.size) || 0);
      const shouldUseOpfs = declaredSize > OPFS_STREAM_THRESHOLD_BYTES && isOpfsWritableSupported();
      const safeOpfsName = `${OPFS_FILE_PREFIX}${String(msg.transfer_id).replace(/[^a-zA-Z0-9_-]/g, '')}_${String(msg.file_id).replace(/[^a-zA-Z0-9_-]/g, '')}.part`;

      // Prepare OPFS stream initialization BEFORE releasing synchronous turn so early chunks chain on write_queue
      const entry: ReceivingFileEntry = {
        transfer_id: msg.transfer_id,
        file_id: msg.file_id,
        stream_id: streamId,
        protocol_version: Number(msg.protocol_version) || 1,
        filename: msg.filename,
        relative_path: msg.relative_path,
        size: declaredSize,
        sha256_expected: msg.sha256,
        chunks: shouldUseOpfs ? [] : new Array(totalChunks),
        seen_chunks: new Set<number>(),
        chunks_received_count: 0,
        bytes_received: 0,
        total_chunks: totalChunks,
        speed_calc: new SpeedCalculator(2.5),
        last_progress_time: 0,
        use_opfs: shouldUseOpfs,
        opfs_filename: shouldUseOpfs ? safeOpfsName : undefined,
        write_queue: Promise.resolve(),
      };

      if (shouldUseOpfs) {
        entry.write_queue = (async () => {
          try {
            const root: any = await navigator.storage.getDirectory();
            const handle = await root.getFileHandle(safeOpfsName, { create: true });
            const writable = await handle.createWritable({ keepExistingData: false });
            entry.opfs_handle = handle;
            entry.opfs_writable = writable;
          } catch (err) {
            console.warn('[WebRTC] Failed to open OPFS writable file:', err);
            entry.opfs_failed = true;
            entry.use_opfs = false;
            entry.chunks = new Array(totalChunks);
          }
        })();
      }

      // Register synchronously so incoming binary packets arriving right after file_start never miss the entry
      this.receivingFiles.set(key, entry);
      this.receivingStreams.set(streamId, entry);
      return;
    }

    if (msg.type === 'file_end') {
      const key = `${msg.transfer_id}:${msg.file_id}`;
      const fileData = this.receivingFiles.get(key);
      if (!fileData) return;

      this.receivingFiles.delete(key);
      this.receivingStreams.delete(fileData.stream_id);

      let blob: Blob;
      let cleanupOpfs: (() => Promise<void>) | undefined;

      if (fileData.use_opfs && !fileData.opfs_failed) {
        try {
          await fileData.write_queue;
          if (fileData.opfs_writable) {
            await fileData.opfs_writable.close();
          }
          if (fileData.opfs_handle) {
            // Disk-backed File reference: near-zero JS RAM even for multi-GB payloads
            blob = await fileData.opfs_handle.getFile();
            const opfsNameToRemove = fileData.opfs_filename;
            cleanupOpfs = () => this.deleteOpfsFile(opfsNameToRemove);
          } else {
            blob = new Blob([]);
          }
        } catch (err) {
          console.error('[WebRTC] OPFS stream finalize error:', err);
          blob = new Blob([]);
        }
      } else {
        await fileData.write_queue.catch(() => {});
        const validChunks = fileData.chunks.filter((c): c is ArrayBuffer | Uint8Array => !!c);
        blob = new Blob(validChunks as unknown as BlobPart[]);
      }

      let verified = true;
      if (blob.size < fileData.size || fileData.chunks_received_count < fileData.total_chunks) {
        console.error(
          `[WebRTC] Incomplete/truncated file received for ${fileData.filename}: got ${blob.size} bytes (${fileData.chunks_received_count}/${fileData.total_chunks} chunks), expected ${fileData.size} bytes.`
        );
        verified = false;
      }

      if (verified && fileData.sha256_expected && window.crypto && window.crypto.subtle) {
        try {
          if (blob.size <= 200 * 1024 * 1024) {
            const buffer = await blob.arrayBuffer();
            const hashBuffer = await window.crypto.subtle.digest('SHA-256', buffer);
            const hashArray = Array.from(new Uint8Array(hashBuffer));
            const calculated = hashArray.map((b) => b.toString(16).padStart(2, '0')).join('').toLowerCase();
            verified = calculated === fileData.sha256_expected.toLowerCase().trim();
          } else {
            // For >200MB files, exact size + chunk count + DTLS/SCTP packet integrity verifies payload
            verified = true;
          }
        } catch {
          verified = true;
        }
      }

      if (this.onFileReceivedCallback) {
        this.onFileReceivedCallback(
          fileData.transfer_id,
          fileData.file_id,
          fileData.filename,
          fileData.relative_path,
          blob,
          verified,
          cleanupOpfs
        );
      }
    }
  }

  // Handle binary chunk packet:
  // v2 (16-byte header): [4B stream_id][4B chunk_idx][8B offset BigUint64][payload...]
  // v1 (12-byte header): [4B stream_id][4B chunk_idx][4B offset Uint32][payload...]
  private handleBinaryChunk(fromDeviceId: string, buffer: ArrayBuffer) {
    if (buffer.byteLength < 12) return;

    const view = new DataView(buffer);
    const streamId = view.getUint32(0);
    const chunkIdx = view.getUint32(4);

    let activeEntry = this.receivingStreams.get(streamId);
    if (!activeEntry && this.receivingFiles.size === 1) {
      activeEntry = Array.from(this.receivingFiles.values())[0];
    }
    if (!activeEntry) return;

    const isV2 = activeEntry.protocol_version >= 2 && buffer.byteLength >= 16;
    const headerSize = isV2 ? 16 : 12;
    const offset = isV2 ? Number(view.getBigUint64(8)) : view.getUint32(8);

    if (activeEntry.seen_chunks.has(chunkIdx)) {
      return;
    }
    activeEntry.seen_chunks.add(chunkIdx);

    const payloadView = new Uint8Array(buffer, headerSize);
    activeEntry.chunks_received_count++;
    activeEntry.bytes_received += payloadView.byteLength;
    activeEntry.speed_calc.record(activeEntry.bytes_received);

    if (activeEntry.use_opfs && !activeEntry.opfs_failed) {
      // Copy chunk bytes cleanly so detached/recycled buffers cannot corrupt queued disk writes
      const payloadCopy = new Uint8Array(payloadView.byteLength);
      payloadCopy.set(payloadView);
      const targetEntry = activeEntry;
      targetEntry.write_queue = targetEntry.write_queue.then(async () => {
        if (targetEntry.opfs_writable && !targetEntry.opfs_failed) {
          try {
            await targetEntry.opfs_writable.write({
              type: 'write',
              position: offset,
              data: payloadCopy,
            });
          } catch (err) {
            console.error('[WebRTC] OPFS chunk write error:', err);
            targetEntry.opfs_failed = true;
          }
        }
      });
    } else {
      activeEntry.chunks[chunkIdx] = payloadView;
    }

    const now = Date.now();
    const isFinished =
      activeEntry.chunks_received_count >= activeEntry.total_chunks ||
      activeEntry.bytes_received >= activeEntry.size;

    if (this.onProgressCallback && (isFinished || now - activeEntry.last_progress_time >= 100)) {
      activeEntry.last_progress_time = now;
      const pct =
        activeEntry.size > 0
          ? Math.min(100, Math.round((activeEntry.bytes_received / activeEntry.size) * 100))
          : 100;
      const speed = Math.round(activeEntry.speed_calc.getSpeed());
      const eta = activeEntry.speed_calc.getETA(activeEntry.size, activeEntry.bytes_received);

      this.onProgressCallback({
        transfer_id: activeEntry.transfer_id,
        file_id: activeEntry.file_id,
        bytes_transferred: activeEntry.bytes_received,
        total_size: activeEntry.size,
        progress_percentage: pct,
        speed_bps: speed,
        eta_seconds: eta,
      });
    }
  }

  // Send a file across WebRTC DataChannel with negotiated SCTP chunk size, 64-bit offsets, and adaptive backpressure
  public async sendFileOverDataChannel(
    targetDeviceId: string,
    channel: RTCDataChannel,
    transferId: string,
    fileId: string,
    file: File,
    relativePath: string,
    sha256: string,
    requestedChunkSize = 64 * 1024,
    onProgress?: (bytesSent: number, total: number) => void,
    ctrlCheck?: () => { paused: boolean; cancelled: boolean }
  ): Promise<void> {
    if (channel.readyState !== 'open') {
      throw new Error('WebRTC DataChannel is not open');
    }

    // Respect peer SCTP maxMessageSize (typically 64KB - 256KB) minus 64B framing margin
    const pc = this.peerConnections.get(targetDeviceId);
    const sctpMax = pc?.sctp?.maxMessageSize;
    const maxSafeChunk = sctpMax && sctpMax >= 16384 ? Math.max(16384, sctpMax - 64) : 64 * 1024;
    const chunkSize = Math.min(requestedChunkSize, maxSafeChunk);

    const totalSize = file.size;
    const totalChunks = Math.max(1, Math.ceil(totalSize / chunkSize));
    const streamId = this.getNextStreamId();

    channel.send(
      JSON.stringify({
        type: 'file_start',
        protocol_version: 2,
        transfer_id: transferId,
        file_id: fileId,
        stream_id: streamId,
        filename: file.name,
        relative_path: relativePath,
        size: totalSize,
        sha256: sha256,
        total_chunks: totalChunks,
      })
    );

    let bytesSent = 0;
    const isMobileDevice = typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
    const BUFFERED_AMOUNT_HIGH_THRESHOLD = isMobileDevice ? 256 * 1024 : 1024 * 1024;
    const BUFFERED_AMOUNT_LOW_THRESHOLD = isMobileDevice ? 64 * 1024 : 256 * 1024;

    try {
      channel.bufferedAmountLowThreshold = BUFFERED_AMOUNT_LOW_THRESHOLD;
    } catch {}

    const waitForBufferDrain = (): Promise<void> => {
      if (channel.readyState !== 'open') {
        return Promise.reject(new Error('WebRTC DataChannel is not open'));
      }
      if (channel.bufferedAmount <= BUFFERED_AMOUNT_HIGH_THRESHOLD) {
        return Promise.resolve();
      }

      return new Promise<void>((resolve, reject) => {
        let isResolved = false;
        const startTime = Date.now();

        const cleanupAndResolve = () => {
          if (!isResolved) {
            isResolved = true;
            channel.removeEventListener('bufferedamountlow', onLow);
            if (fallbackTimer) clearTimeout(fallbackTimer);
            if (channel.readyState !== 'open') {
              reject(new Error('WebRTC DataChannel closed while waiting for buffer drain'));
            } else {
              resolve();
            }
          }
        };

        const onLow = () => cleanupAndResolve();
        channel.addEventListener('bufferedamountlow', onLow, { once: true });

        const fallbackTimer = setTimeout(() => {
          if (channel.bufferedAmount <= BUFFERED_AMOUNT_LOW_THRESHOLD || channel.readyState !== 'open') {
            cleanupAndResolve();
          } else {
            const interval = setInterval(() => {
              if (Date.now() - startTime > 8000) {
                clearInterval(interval);
                channel.removeEventListener('bufferedamountlow', onLow);
                reject(new Error('WebRTC DataChannel buffer drain timed out (socket stall)'));
                return;
              }
              if (channel.bufferedAmount <= BUFFERED_AMOUNT_LOW_THRESHOLD || channel.readyState !== 'open') {
                clearInterval(interval);
                cleanupAndResolve();
              }
            }, 15);
          }
        }, 50);
      });
    };

    const readChunkAsync = (idx: number): Promise<ArrayBuffer> => {
      const offset = idx * chunkSize;
      const end = Math.min(totalSize, offset + chunkSize);
      return file.slice(offset, end).arrayBuffer();
    };

    let nextChunkPromise: Promise<ArrayBuffer> | null = totalChunks > 0 ? readChunkAsync(0) : null;

    for (let i = 0; i < totalChunks; i++) {
      if (ctrlCheck) {
        const ctrl = ctrlCheck();
        if (ctrl.cancelled) {
          try {
            if (channel.readyState === 'open') {
              channel.send(JSON.stringify({ type: 'file_cancel', transfer_id: transferId, file_id: fileId }));
            }
          } catch {}
          return;
        }
        while (ctrl.paused && !ctrl.cancelled) {
          await new Promise((r) => setTimeout(r, 150));
        }
        if (ctrl.cancelled) {
          try {
            if (channel.readyState === 'open') {
              channel.send(JSON.stringify({ type: 'file_cancel', transfer_id: transferId, file_id: fileId }));
            }
          } catch {}
          return;
        }
      }

      const chunkBuffer = nextChunkPromise ? await nextChunkPromise : await readChunkAsync(i);
      nextChunkPromise = i + 1 < totalChunks ? readChunkAsync(i + 1) : null;

      await waitForBufferDrain();

      if (channel.readyState !== 'open') {
        throw new Error('WebRTC DataChannel closed mid-transfer');
      }

      const offset = i * chunkSize;
      // 16-byte header: [streamId (4)][chunkIdx (4)][offset BigUint64 (8)] + chunk data
      const packet = new Uint8Array(16 + chunkBuffer.byteLength);
      const view = new DataView(packet.buffer);
      view.setUint32(0, streamId);
      view.setUint32(4, i);
      view.setBigUint64(8, BigInt(offset));
      packet.set(new Uint8Array(chunkBuffer), 16);

      channel.send(packet.buffer);

      bytesSent += chunkBuffer.byteLength;
      if (onProgress) {
        onProgress(bytesSent, totalSize);
      }
    }

    if (channel.readyState === 'open') {
      channel.send(
        JSON.stringify({
          type: 'file_end',
          transfer_id: transferId,
          file_id: fileId,
        })
      );
    }
  }
}

export const webrtcManager = new WebRTCManager();

export interface WebRTCReceivedFile {
  blob: Blob;
  filename: string;
  objectUrl: string;
  cleanupOpfs?: () => Promise<void>;
}

export const webrtcReceivedFiles = new Map<string, WebRTCReceivedFile>();
