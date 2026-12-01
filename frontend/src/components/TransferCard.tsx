import React, { useState } from 'react';
import {
  File,
  Folder,
  Pause,
  Play,
  X,
  CheckCircle2,
  AlertCircle,
  Clock,
  Download,
  ShieldCheck,
  RotateCcw,
  Trash2,
  ChevronDown,
  Check,
  Globe,
} from 'lucide-react';
import { TransferItem } from '../types';
import { formatBytes, formatSpeed, formatETA } from '../utils/formatters';
import { webrtcReceivedFiles } from '../services/webrtc';
import { buildZipBlob } from '../utils/clientZip';

interface TransferCardProps {
  transfer: TransferItem;
  onPause: (transferId: string) => void;
  onResume: (transferId: string) => void;
  onCancel: (transferId: string) => void;
  onDelete?: (transferId: string) => void;
  onSwitchToHttp?: (transferId: string) => void;
}

export const TransferCard: React.FC<TransferCardProps> = React.memo(({
  transfer,
  onPause,
  onResume,
  onCancel,
  onDelete,
  onSwitchToHttp,
}) => {
  const isCompleted = transfer.status === 'completed';
  const isFailed = transfer.status === 'failed';
  const isCancelled = transfer.status === 'cancelled';
  const isPaused = transfer.status === 'paused';
  const isTransferring = transfer.status === 'transferring';
  const isVerifying = transfer.status === 'verifying';
  const isWaiting = transfer.status === 'waiting_for_acceptance' || transfer.status === 'queued';

  const [showFileList, setShowFileList] = useState(false);
  const [savedFileIds, setSavedFileIds] = useState<Set<string>>(new Set());
  const [isBundlingZip, setIsBundlingZip] = useState(false);

  const markFileSaved = (id: string) => {
    setSavedFileIds((prev) => new Set(prev).add(id));
  };

  const getDownloadQuery = () => {
    try {
      const devId = localStorage.getItem('lanbridge_device_id');
      return devId ? `?device_id=${encodeURIComponent(devId)}` : '';
    } catch {
      return '';
    }
  };

  const getFileDownloadUrl = (fileId?: string) => {
    const q = getDownloadQuery();
    if (fileId) {
      const webrtcFile = webrtcReceivedFiles.get(`${transfer.transfer_id}:${fileId}`);
      if (webrtcFile) return webrtcFile.objectUrl;
      return `/api/transfers/${transfer.transfer_id}/files/${fileId}/download${q}`;
    }
    if (transfer.files?.[0]?.file_id) {
      const webrtcFile = webrtcReceivedFiles.get(`${transfer.transfer_id}:${transfer.files[0].file_id}`);
      if (webrtcFile) return webrtcFile.objectUrl;
      return `/api/transfers/${transfer.transfer_id}/files/${transfer.files[0].file_id}/download${q}`;
    }
    return `/api/transfers/${transfer.transfer_id}/download${q}`;
  };

  const isMultiFile = transfer.is_folder || (transfer.files && transfer.files.length > 1);

  return (
    <div className="bg-white dark:bg-slate-900 rounded-2xl p-4 sm:p-5 border border-slate-200 dark:border-slate-800 shadow-sm hover:shadow-md transition-all">
      {/* Top Row: File icon, Title, Status & Actions */}
      <div className="flex items-start justify-between gap-2.5 sm:gap-3 mb-3">
        <div className="flex items-center space-x-2.5 sm:space-x-3 min-w-0 flex-1">
          <div
            className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
              isCompleted
                ? 'bg-emerald-100 text-emerald-600 dark:bg-emerald-950/60 dark:text-emerald-400'
                : isFailed || isCancelled
                ? 'bg-rose-100 text-rose-600 dark:bg-rose-950/60 dark:text-rose-400'
                : isPaused
                ? 'bg-amber-100 text-amber-600 dark:bg-amber-950/60 dark:text-amber-400'
                : 'bg-brand-100 text-brand-600 dark:bg-brand-950/60 dark:text-brand-400'
            }`}
          >
            {transfer.is_folder ? <Folder className="w-5 h-5" /> : <File className="w-5 h-5" />}
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-center space-x-2">
              <h4 className="font-semibold text-sm text-slate-900 dark:text-white truncate">
                {transfer.root_name || (transfer.files[0] ? transfer.files[0].filename : 'Transfer')}
              </h4>
              {transfer.transport === 'webrtc' ? (
                <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-400 border border-amber-200 dark:border-amber-800 shrink-0">
                  WebRTC P2P ⚡
                </span>
              ) : (
                <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-400 border border-blue-200 dark:border-blue-800 shrink-0">
                  {typeof window !== 'undefined' &&
                  (window.location.hostname.includes('render') ||
                    window.location.hostname.includes('hf.space') ||
                    !/^(localhost|127\.0\.0\.1|192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(
                      window.location.hostname
                    ))
                    ? 'HTTP Relay 🌐'
                    : 'HTTP LAN 🚀'}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              <span className="truncate">
                {transfer.direction === 'sent' ? `To ${transfer.receiver_name}` : `From ${transfer.sender_name}`}
              </span>
              <span>•</span>
              <span>{transfer.files.length} file{transfer.files.length > 1 ? 's' : ''}</span>
              <span>•</span>
              <span className="font-medium text-slate-700 dark:text-slate-300">
                {formatBytes(transfer.bytes_transferred)} / {formatBytes(transfer.total_size)}
              </span>
            </div>
          </div>
        </div>

        {/* Action Controls */}
        <div className="flex items-center space-x-1.5 shrink-0">
          {isTransferring && (
            <button
              onClick={() => onPause(transfer.transfer_id)}
              className="p-2 min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              title="Pause Transfer"
            >
              <Pause className="w-4 h-4" />
            </button>
          )}

          {isPaused && (
            <button
              onClick={() => onResume(transfer.transfer_id)}
              className="p-2 min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-brand-600 hover:text-brand-700 dark:text-brand-400 hover:bg-brand-50 dark:hover:bg-brand-950 transition-colors"
              title="Resume Transfer"
            >
              <Play className="w-4 h-4" />
            </button>
          )}

          {(isTransferring || isPaused || isWaiting) && (
            <button
              onClick={() => onCancel(transfer.transfer_id)}
              className="p-2 min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-slate-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors"
              title="Cancel Transfer"
            >
              <X className="w-4 h-4" />
            </button>
          )}

          {isFailed && onSwitchToHttp && (transfer.transport === 'webrtc' || transfer.strict_p2p) && (
            <button
              type="button"
              onClick={() => onSwitchToHttp(transfer.transfer_id)}
              className="flex items-center space-x-1.5 px-3 py-1.5 min-h-[36px] rounded-xl bg-blue-600 hover:bg-blue-500 active:scale-[0.98] text-white text-xs font-semibold shadow-sm transition-all select-none"
              title="Retry this transfer over HTTP Relay"
            >
              <Globe className="w-3.5 h-3.5" />
              <span>Use HTTP Relay</span>
            </button>
          )}

          {isCompleted && (
            transfer.direction === 'sent' ? (
              <span className="flex items-center space-x-1 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/60 rounded-lg border border-emerald-200 dark:border-emerald-800">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500" />
                <span>Sent</span>
              </span>
            ) : isMultiFile ? (
              transfer.transport === 'webrtc' ? (
                <button
                  type="button"
                  disabled={isBundlingZip}
                  onClick={async () => {
                    if (isBundlingZip) return;
                    const entries: Array<{ name: string; blob: Blob }> = [];
                    let totalZipBytes = 0;
                    transfer.files.forEach((f) => {
                      const item = webrtcReceivedFiles.get(`${transfer.transfer_id}:${f.file_id}`);
                      if (item?.blob) {
                        entries.push({ name: f.relative_path || f.filename, blob: item.blob });
                        totalZipBytes += item.blob.size;
                      }
                    });

                    // Package into a single client-side ZIP (avoids mobile browser multi-download blocking)
                    // Classic 32-bit ZIP limit is 4GB; fall back to sequential download above 3.8GB
                    if (entries.length > 0 && totalZipBytes < 3.8 * 1024 * 1024 * 1024) {
                      setIsBundlingZip(true);
                      try {
                        const zipBlob = await buildZipBlob(entries);
                        const zipUrl = URL.createObjectURL(zipBlob);
                        const a = document.createElement('a');
                        a.href = zipUrl;
                        a.download = transfer.is_folder
                          ? `${transfer.root_name || 'Folder'}.zip`
                          : `${transfer.transfer_id.slice(0, 8)}_files.zip`;
                        document.body.appendChild(a);
                        a.click();
                        document.body.removeChild(a);
                        setTimeout(() => URL.revokeObjectURL(zipUrl), 30000);
                        markFileSaved('all_zip');
                        transfer.files.forEach((f) => markFileSaved(f.file_id));
                        return;
                      } catch (err) {
                        console.warn('[TransferCard] Client ZIP packaging failed, using sequential save:', err);
                      } finally {
                        setIsBundlingZip(false);
                      }
                    }

                    markFileSaved('all_zip');
                    transfer.files.forEach((f, idx) => {
                      const item = webrtcReceivedFiles.get(`${transfer.transfer_id}:${f.file_id}`);
                      if (item?.objectUrl) {
                        setTimeout(() => {
                          const a = document.createElement('a');
                          a.href = item.objectUrl;
                          a.download = f.filename;
                          document.body.appendChild(a);
                          a.click();
                          document.body.removeChild(a);
                          markFileSaved(f.file_id);
                        }, idx * 250);
                      }
                    });
                  }}
                  className="flex items-center space-x-1.5 px-3 py-1.5 min-h-[36px] rounded-xl bg-brand-600 hover:bg-brand-500 disabled:opacity-60 text-white text-xs font-semibold shadow-sm transition-all select-none"
                  title="Save all files as a ZIP archive"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>
                    {isBundlingZip
                      ? 'Preparing ZIP...'
                      : savedFileIds.has('all_zip')
                      ? 'Save All Again'
                      : 'Save All (ZIP)'}
                  </span>
                </button>
              ) : (
                <a
                  href={`/api/transfers/${transfer.transfer_id}/download-zip${getDownloadQuery()}`}
                  download
                  onClick={() => markFileSaved('all_zip')}
                  className="flex items-center space-x-1.5 px-3 py-1.5 min-h-[36px] rounded-xl bg-brand-600 hover:bg-brand-500 text-white text-xs font-semibold shadow-sm transition-all select-none"
                  title="Save all files into a ZIP archive"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{savedFileIds.has('all_zip') ? 'Save All Again' : 'Save All (ZIP)'}</span>
                </a>
              )
            ) : (
              <a
                href={getFileDownloadUrl(transfer.files?.[0]?.file_id)}
                download={transfer.files?.[0]?.filename || transfer.root_name || 'download'}
                onClick={() => markFileSaved(transfer.files?.[0]?.file_id || 'main')}
                className="flex items-center space-x-1.5 px-3.5 py-1.5 min-h-[36px] rounded-xl bg-brand-600 hover:bg-brand-500 text-white text-xs font-semibold shadow-sm transition-all select-none"
                title="Save file to your device"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{savedFileIds.has(transfer.files?.[0]?.file_id || 'main') ? 'Save Again' : 'Save'}</span>
              </a>
            )
          )}

          {onDelete && (
            <button
              onClick={() => onDelete(transfer.transfer_id)}
              className="p-2 min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-slate-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors"
              title="Delete from list"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Progress Bar */}
      <div className="w-full bg-slate-100 dark:bg-slate-800 h-2.5 rounded-full overflow-hidden mb-2 relative">
        <div
          className={`h-full transition-all duration-300 rounded-full ${
            isCompleted
              ? 'bg-emerald-500'
              : isFailed || isCancelled
              ? 'bg-rose-500'
              : isPaused
              ? 'bg-amber-500'
              : 'bg-brand-500'
          }`}
          style={{ width: `${transfer.progress_percentage}%` }}
        />
      </div>

      {/* Metrics Row: % | Speed | ETA | State */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 sm:gap-2 text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 pt-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="font-bold text-slate-900 dark:text-white">
            {transfer.progress_percentage}%
          </span>
          {isTransferring && (
            transfer.bytes_transferred === 0 ? (
              <>
                <span>•</span>
                <span className="font-semibold text-brand-600 dark:text-brand-400 animate-pulse">
                  Connecting & starting stream...
                </span>
              </>
            ) : (
              <>
                <span>•</span>
                <span className="font-semibold text-brand-600 dark:text-brand-400">
                  {formatSpeed(transfer.speed_bps)}
                </span>
                <span>•</span>
                <span className="flex items-center">
                  <Clock className="w-3 h-3 mr-1 shrink-0" />
                  {formatETA(transfer.eta_seconds)}
                </span>
              </>
            )
          )}
        </div>

        {/* State Badge */}
        <div className="self-start sm:self-auto">
          {isCompleted && (
            <span className="inline-flex items-center text-emerald-600 dark:text-emerald-400 font-medium">
              <CheckCircle2 className="w-3.5 h-3.5 mr-1 shrink-0" />
              {transfer.direction === 'sent' ? 'Delivered & Verified ✓' : 'Ready to Save ✓'}
            </span>
          )}
          {isVerifying && (
            <span className="inline-flex items-center text-brand-600 dark:text-brand-400 animate-pulse font-medium">
              <ShieldCheck className="w-3.5 h-3.5 mr-1 shrink-0" />
              Verifying file integrity...
            </span>
          )}
          {isPaused && (
            <span className="text-amber-600 dark:text-amber-400 font-medium" title={transfer.error_message || undefined}>
              {transfer.error_message || `Paused at ${transfer.progress_percentage}%`}
            </span>
          )}
          {(isFailed || isCancelled) && (
            <span className="inline-flex items-center text-rose-500 font-medium">
              <AlertCircle className="w-3.5 h-3.5 mr-1 shrink-0" />
              {transfer.error_message || (isCancelled ? 'Declined' : 'Transfer failed')}
            </span>
          )}
          {isWaiting && (
            <span className="text-slate-400 dark:text-slate-500 italic">
              Waiting for acceptance...
            </span>
          )}
        </div>
      </div>

      {/* Expandable File List for Multi-File & Folder Transfers */}
      {isMultiFile && (
        <div className="mt-3 pt-2.5 border-t border-slate-100 dark:border-slate-800/80">
          <div className="flex items-center justify-between">
            <span className="text-xs text-slate-500 dark:text-slate-400 font-medium">
              Files in this batch ({transfer.files.length})
            </span>
            <button
              type="button"
              onClick={() => setShowFileList(!showFileList)}
              className="flex items-center space-x-1 text-xs text-brand-600 dark:text-brand-400 hover:underline font-semibold"
            >
              <span>{showFileList ? 'Hide Individual Files' : 'Choose Which to Save'}</span>
              <ChevronDown className={`w-3.5 h-3.5 transition-transform duration-200 ${showFileList ? 'rotate-180' : ''}`} />
            </button>
          </div>

          {showFileList && (
            <div className="mt-2.5 space-y-1.5 max-h-52 overflow-y-auto pr-1">
              {transfer.files.map((file) => {
                const isThisSaved = savedFileIds.has(file.file_id);
                const fileUrl = getFileDownloadUrl(file.file_id);
                return (
                  <div
                    key={file.file_id}
                    className="flex items-center justify-between p-2 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200/60 dark:border-slate-700/60 text-xs"
                  >
                    <div className="flex items-center space-x-2 min-w-0 flex-1 mr-2">
                      <File className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      <div className="truncate">
                        <p className="font-medium text-slate-800 dark:text-slate-200 truncate">{file.filename}</p>
                        <p className="text-[10px] text-slate-400">{formatBytes(file.size)}</p>
                      </div>
                    </div>
                    {isCompleted && transfer.direction === 'received' && (
                      <a
                        href={fileUrl}
                        download={file.filename}
                        onClick={() => markFileSaved(file.file_id)}
                        className={`flex items-center space-x-1 px-2.5 py-1 rounded-lg text-xs font-semibold transition-all shrink-0 ${
                          isThisSaved
                            ? 'bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-200'
                            : 'bg-brand-50 hover:bg-brand-100 dark:bg-brand-950/60 dark:hover:bg-brand-900/60 text-brand-600 dark:text-brand-400'
                        }`}
                        title={`Save ${file.filename} to your device`}
                      >
                        {isThisSaved ? <Check className="w-3 h-3 text-emerald-500" /> : <Download className="w-3 h-3" />}
                        <span>{isThisSaved ? 'Saved' : 'Save'}</span>
                      </a>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

TransferCard.displayName = 'TransferCard';
