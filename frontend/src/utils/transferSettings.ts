export interface TransferEngineConfig {
  concurrentTransfers: number;
  chunkSize: number;
  performanceMode: boolean;
  isMobile: boolean;
  isCloudRelay: boolean;
  strictP2POnly: boolean;
}

export function getTransferConfig(): TransferEngineConfig {
  const isMobile = typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  const isCloudRelay =
    typeof window !== 'undefined' &&
    !/^(localhost|127\.0\.0\.1|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(
      window.location.hostname
    ) &&
    !window.location.hostname.endsWith('.local');

  const perf = localStorage.getItem('lanbridge_performance_mode') === 'true';
  const strictP2POnly = localStorage.getItem('lanbridge_strict_p2p') === 'true';
  const defaultConcurrency = isMobile ? '2' : '3';
  // Balanced 1MB (mobile) / 2MB (desktop) chunks for parallel HTTP/2 WAN relay pipelines
  const defaultChunkSize = isCloudRelay
    ? isMobile
      ? '1048576'  // 1 MB on mobile cloud relay
      : '2097152'  // 2 MB on desktop cloud relay
    : isMobile
    ? '2097152'    // 2 MB on mobile LAN
    : '4194304';   // 4 MB on desktop LAN

  const savedConcurrency = parseInt(localStorage.getItem('lanbridge_concurrent_transfers') || defaultConcurrency, 10);
  const rawSavedChunk = localStorage.getItem('lanbridge_chunk_size');
  const savedChunkSize = parseInt(rawSavedChunk || defaultChunkSize, 10);

  const concurrency = perf
    ? Math.max(savedConcurrency, isMobile ? 3 : 4)
    : Math.max(1, Math.min(6, savedConcurrency || (isMobile ? 2 : 3)));
  const chunkSize = perf
    ? Math.max(savedChunkSize, isMobile ? 2 * 1024 * 1024 : 4 * 1024 * 1024)
    : (savedChunkSize || parseInt(defaultChunkSize, 10));

  return {
    concurrentTransfers: concurrency,
    chunkSize: isCloudRelay && !rawSavedChunk ? parseInt(defaultChunkSize, 10) : chunkSize,
    performanceMode: perf,
    isMobile: isMobile,
    isCloudRelay,
    strictP2POnly,
  };
}
