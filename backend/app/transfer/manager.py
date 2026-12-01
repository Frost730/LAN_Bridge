import os
import time
import shutil
import hashlib
import logging
import asyncio
from pathlib import Path
from typing import Dict, List, Optional, Tuple
from collections import deque

from ..config import settings
from ..database.db import db
from ..security.sanitization import sanitize_filename, sanitize_relative_path, get_unique_destination_path
from .protocol import TransferState, FileTransferState, ActiveFile
from .engine import HTTPChunkTransport

logger = logging.getLogger(__name__)

class SpeedCalculator:
    def __init__(self, window_seconds: float = 6.0):
        self.window_seconds = window_seconds
        # Deque of (timestamp, total_bytes)
        self.samples: deque[Tuple[float, int]] = deque()
        self.last_positive_speed: float = 0.0
        self.last_record_time: float = 0.0

    def record(self, total_bytes: int) -> None:
        now = time.time()
        self.last_record_time = now
        self.samples.append((now, total_bytes))
        # Drop samples older than window
        while self.samples and (now - self.samples[0][0]) > self.window_seconds:
            self.samples.popleft()

    def get_speed(self) -> float:
        now = time.time()
        # If no chunk received for > 5.0s, the transfer has truly paused or stopped
        if self.last_record_time > 0 and (now - self.last_record_time) > 5.0:
            self.last_positive_speed = 0.0
            return 0.0

        if len(self.samples) >= 2:
            t_first, b_first = self.samples[0]
            t_last, b_last = self.samples[-1]
            dt = t_last - t_first
            db = b_last - b_first
            if dt >= 0.2 and db > 0:
                calculated = db / dt
                current = min(500 * 1024 * 1024.0, max(0.0, calculated))
                if self.last_positive_speed > 0:
                    # Exponential moving average (70% current, 30% historical) prevents wild flickering
                    self.last_positive_speed = round(0.70 * current + 0.30 * self.last_positive_speed, 1)
                else:
                    self.last_positive_speed = round(current, 1)
                return self.last_positive_speed

        return self.last_positive_speed

class TransferSession:
    def __init__(
        self,
        transfer_id: str,
        sender_device_id: str,
        sender_name: str,
        receiver_device_id: str,
        receiver_name: str,
        is_folder: bool,
        root_name: str,
        files: List[ActiveFile],
        is_encrypted: bool = False,
        encryption_key: Optional[str] = None,
        strict_p2p: bool = False
    ):
        self.transfer_id = transfer_id
        self.sender_device_id = sender_device_id
        self.sender_name = sender_name
        self.receiver_device_id = receiver_device_id
        self.receiver_name = receiver_name
        self.is_folder = is_folder
        self.root_name = root_name
        self.is_encrypted = is_encrypted
        self.encryption_key = encryption_key
        self.strict_p2p = strict_p2p
        self.status: TransferState = TransferState.WAITING_FOR_ACCEPTANCE
        self.files: Dict[str, ActiveFile] = {f.file_id: f for f in files}
        self.total_size: int = sum(f.size for f in files)
        self.created_at: float = time.time()
        self.completed_at: Optional[float] = None
        self.error_message: Optional[str] = None
        self.transport: str = "webrtc" if strict_p2p else "http"
        self.speed_calc = SpeedCalculator()
        self.history_recorded: bool = False
        self.last_progress_broadcast: float = 0.0

    @property
    def bytes_transferred(self) -> int:
        return sum(f.bytes_received for f in self.files.values())

    @property
    def progress_percentage(self) -> float:
        if self.total_size == 0:
            return 100.0
        return min(100.0, (self.bytes_transferred / self.total_size) * 100.0)

    def to_dict(self) -> dict:
        speed = self.speed_calc.get_speed()
        remaining_bytes = max(0, self.total_size - self.bytes_transferred)
        eta = max(1, int(remaining_bytes / speed)) if (speed > 1024 and remaining_bytes > 0) else (0 if remaining_bytes == 0 else None)

        return {
            "transfer_id": self.transfer_id,
            "sender_device_id": self.sender_device_id,
            "sender_name": self.sender_name,
            "receiver_device_id": self.receiver_device_id,
            "receiver_name": self.receiver_name,
            "status": self.status.value,
            "total_size": self.total_size,
            "bytes_transferred": self.bytes_transferred,
            "progress_percentage": round(self.progress_percentage, 1),
            "speed_bps": round(speed, 1),
            "eta_seconds": eta,
            "is_folder": self.is_folder,
            "root_name": self.root_name,
            "is_encrypted": self.is_encrypted,
            "strict_p2p": self.strict_p2p,
            "files": [f.to_dict() for f in self.files.values()],
            "transport": self.transport,
            "created_at": self.created_at,
            "completed_at": self.completed_at,
            "error_message": self.error_message
        }

class TransferManager:
    def __init__(self):
        self._transfers: Dict[str, TransferSession] = {}
        self._transport = HTTPChunkTransport()
        self._file_locks: Dict[str, asyncio.Lock] = {}

    def get_transfer(self, transfer_id: str) -> Optional[TransferSession]:
        return self._transfers.get(transfer_id)

    def get_all_transfers(self) -> List[dict]:
        self.cleanup_stale_transfers()
        return [t.to_dict() for t in self._transfers.values()]

    def create_transfer(
        self,
        transfer_id: str,
        sender_device_id: str,
        sender_name: str,
        receiver_device_id: str,
        receiver_name: str,
        is_folder: bool,
        root_name: str,
        files_data: List[dict],
        chunk_size: int = 2097152,
        is_encrypted: bool = False,
        encryption_key: Optional[str] = None,
        strict_p2p: bool = False
    ) -> TransferSession:
        active_files = [
            ActiveFile(
                file_id=fd["file_id"],
                filename=fd["filename"],
                relative_path=fd.get("relative_path", fd["filename"]),
                size=fd["size"],
                sha256_expected=fd.get("sha256"),
                chunk_size=chunk_size
            )
            for fd in files_data
        ]
        session = TransferSession(
            transfer_id=transfer_id,
            sender_device_id=sender_device_id,
            sender_name=sender_name,
            receiver_device_id=receiver_device_id,
            receiver_name=receiver_name,
            is_folder=is_folder,
            root_name=root_name,
            files=active_files,
            is_encrypted=is_encrypted,
            encryption_key=encryption_key,
            strict_p2p=strict_p2p
        )
        self._transfers[transfer_id] = session
        return session

    def accept_transfer(self, transfer_id: str) -> bool:
        session = self.get_transfer(transfer_id)
        if not session or session.status != TransferState.WAITING_FOR_ACCEPTANCE:
            return False
        session.status = TransferState.TRANSFERRING
        for f in session.files.values():
            f.status = FileTransferState.TRANSFERRING
            # Allocate temp file path
            temp_path = settings.TEMP_DIR / f"{session.transfer_id}_{f.file_id}.part"
            f.temp_filepath = str(temp_path)
            # Create or open temp file
            if not temp_path.exists():
                temp_path.touch()
            # If empty file (0 bytes), finalize immediately so it can be saved/downloaded
            if f.size == 0:
                self._finalize_empty_file(session, f)
        return True

    def reject_transfer(self, transfer_id: str) -> bool:
        session = self.get_transfer(transfer_id)
        if not session:
            return False
        session.status = TransferState.CANCELLED
        session.error_message = "Transfer rejected by receiver"
        self.cleanup_temp_files(session)
        return True

    def pause_transfer(self, transfer_id: str) -> bool:
        session = self.get_transfer(transfer_id)
        if not session:
            return False
        if session.status == TransferState.PAUSED:
            return True
        if session.status not in (TransferState.TRANSFERRING, TransferState.WAITING_FOR_ACCEPTANCE, TransferState.QUEUED):
            return False
        session.status = TransferState.PAUSED
        return True

    def resume_transfer(self, transfer_id: str) -> bool:
        session = self.get_transfer(transfer_id)
        if not session:
            return False
        if session.status in (TransferState.PAUSED, TransferState.WAITING_FOR_ACCEPTANCE, TransferState.QUEUED, TransferState.TRANSFERRING):
            session.status = TransferState.TRANSFERRING
            return True
        return False

    def cancel_transfer(self, transfer_id: str) -> bool:
        session = self.get_transfer(transfer_id)
        if not session:
            return False
        session.status = TransferState.CANCELLED
        session.error_message = "Transfer cancelled"
        self.cleanup_temp_files(session)
        return True

    def fail_transfer(self, transfer_id: str, reason: str = "Transfer failed") -> bool:
        session = self.get_transfer(transfer_id)
        if not session:
            return False
        session.status = TransferState.FAILED
        session.error_message = reason[:512] if reason else "Transfer failed"
        self.cleanup_temp_files(session)
        return True

    def switch_to_http_relay(self, transfer_id: str) -> bool:
        session = self.get_transfer(transfer_id)
        if not session:
            return False
        session.strict_p2p = False
        session.transport = "http"
        session.error_message = None
        session.status = TransferState.TRANSFERRING
        for f in session.files.values():
            if f.status != FileTransferState.COMPLETED:
                f.status = FileTransferState.TRANSFERRING
                f.error_message = None
                if not f.temp_filepath:
                    temp_path = settings.TEMP_DIR / f"{session.transfer_id}_{f.file_id}.part"
                    f.temp_filepath = str(temp_path)
                if f.size == 0 and not f.final_filepath:
                    self._finalize_empty_file(session, f)
                elif f.size > 0 and not os.path.exists(f.temp_filepath):
                    Path(f.temp_filepath).touch()
        return True

    def delete_transfer(self, transfer_id: str) -> bool:
        session = self._transfers.pop(transfer_id, None)
        if session:
            self.cleanup_temp_files(session)
            return True
        return False

    def cleanup_stale_transfers(self, max_age_seconds: float = 300.0) -> None:
        """Mark idle transfers cancelled and evict aged terminal sessions from memory."""
        now = time.time()
        eviction_age_seconds = max(3600.0, settings.AUTO_CLEANUP_HOURS * 3600.0)
        for tid, t in list(self._transfers.items()):
            if t.status in (TransferState.TRANSFERRING, TransferState.WAITING_FOR_ACCEPTANCE):
                # If no progress for 5 minutes since creation, mark cancelled
                if (now - t.created_at) > max_age_seconds and t.bytes_transferred == 0:
                    t.status = TransferState.CANCELLED
                    t.error_message = "Transfer session expired or disconnected"
                    self.cleanup_temp_files(t)
            elif t.status in (TransferState.COMPLETED, TransferState.CANCELLED, TransferState.FAILED):
                ref_time = t.completed_at or t.created_at
                if (now - ref_time) > eviction_age_seconds:
                    self.cleanup_temp_files(t)
                    self._transfers.pop(tid, None)

    async def complete_transfer(self, transfer_id: str, transport: str = "webrtc") -> bool:
        session = self.get_transfer(transfer_id)
        if not session:
            return False

        if session.status == TransferState.COMPLETED:
            # Transfer was already completed and verified
            return True

        # For HTTP relay transfers, verify all files actually exist and completed successfully
        if transport == "http":
            for f in session.files.values():
                if f.size == 0:
                    if not f.final_filepath:
                        self._finalize_empty_file(session, f)
                    continue
                # If file is currently verifying in a threadpool, wait briefly for completion
                if f.status == FileTransferState.VERIFYING:
                    for _ in range(50):
                        if f.status == FileTransferState.COMPLETED or f.final_filepath:
                            break
                        await asyncio.sleep(0.1)
                if not f.final_filepath or not os.path.exists(f.final_filepath):
                    # Check if temp file exists and has all bytes
                    if f.temp_filepath and os.path.exists(f.temp_filepath):
                        actual_size = os.path.getsize(f.temp_filepath)
                        if actual_size >= f.size:
                            verified, err = await self._verify_and_finalize_file(session, f)
                            if not verified:
                                session.status = TransferState.FAILED
                                session.error_message = f"Integrity check failed: {err}"
                                return False
                        else:
                            session.status = TransferState.FAILED
                            session.error_message = f"Incomplete transfer: received {actual_size}/{f.size} bytes (server disk limit may have been reached)"
                            return False
                    else:
                        session.status = TransferState.FAILED
                        session.error_message = "File payload missing on server or storage limit exceeded"
                        return False
                else:
                    # Final file exists, strictly verify it is not truncated
                    actual_size = os.path.getsize(f.final_filepath)
                    if actual_size < f.size:
                        session.status = TransferState.FAILED
                        session.error_message = f"Incomplete transfer: file on server has {actual_size}/{f.size} bytes"
                        return False

        session.status = TransferState.COMPLETED
        session.completed_at = time.time()
        session.transport = transport
        for f in session.files.values():
            if f.size == 0 and not f.final_filepath:
                self._finalize_empty_file(session, f)
            else:
                f.status = FileTransferState.COMPLETED
                f.bytes_received = f.size
        # Record in SQLite history for both receiver and sender (idempotent)
        if not session.history_recorded:
            session.history_recorded = True
            try:
                filename = session.root_name if session.is_folder else (list(session.files.values())[0].filename if session.files else "file")
                # Receiver entry: received from sender
                await db.add_history(
                    transfer_id=session.transfer_id,
                    device_name=session.sender_name,
                    direction="received",
                    filename=filename,
                    size=session.total_size,
                    result="completed",
                    sender_device_id=session.sender_device_id,
                    receiver_device_id=session.receiver_device_id
                )
                # Sender entry: sent to receiver
                await db.add_history(
                    transfer_id=session.transfer_id,
                    device_name=session.receiver_name,
                    direction="sent",
                    filename=filename,
                    size=session.total_size,
                    result="completed",
                    sender_device_id=session.sender_device_id,
                    receiver_device_id=session.receiver_device_id
                )
            except Exception as e:
                logger.warning(f"Could not record transfer to history: {e}")
        self.cleanup_temp_files(session)
        return True

    async def write_chunk(
        self,
        transfer_id: str,
        file_id: str,
        chunk_index: int,
        offset: int,
        data: bytes
    ) -> Tuple[bool, Optional[str]]:
        session = self.get_transfer(transfer_id)
        if not session:
            return False, "Transfer session not found"

        if session.status == TransferState.PAUSED:
            return False, "Transfer is paused"
        # Reject writes only if explicitly cancelled, failed or already finished
        if session.status in (TransferState.CANCELLED, TransferState.FAILED, TransferState.COMPLETED):
            return False, f"Transfer is already {session.status.value}"

        file_obj = session.files.get(file_id)
        if not file_obj:
            return False, "File not found in transfer"

        # If file is already finalized (e.g. 0-byte file finalized immediately on accept)
        if file_obj.status == FileTransferState.COMPLETED or (file_obj.final_filepath and os.path.exists(file_obj.final_filepath)):
            return True, None

        if not file_obj.temp_filepath:
            temp_path = settings.TEMP_DIR / f"{session.transfer_id}_{file_obj.file_id}.part"
            file_obj.temp_filepath = str(temp_path)

        # On POSIX (os.pwrite), concurrent positional disk writes are atomic and run in parallel
        # before acquiring the per-file lock for metadata tracking and finalization.
        lock = self._file_locks.setdefault(file_id, asyncio.Lock())
        if hasattr(os, "pwrite"):
            await self._transport.write_chunk(file_obj.temp_filepath, offset, data)
            async with lock:
                chunk_len = len(data)
                if chunk_index not in file_obj.chunks_received:
                    file_obj.chunks_received.add(chunk_index)
                    file_obj.bytes_received += chunk_len

                session.speed_calc.record(session.bytes_transferred)

                if file_obj.bytes_received >= file_obj.size:
                    verified, err = await self._verify_and_finalize_file(session, file_obj)
                    if not verified:
                        return False, err
                    self._file_locks.pop(file_id, None)
        else:
            # Windows fallback: serialize file open/seek/write under per-file lock
            async with lock:
                await self._transport.write_chunk(file_obj.temp_filepath, offset, data)

                chunk_len = len(data)
                if chunk_index not in file_obj.chunks_received:
                    file_obj.chunks_received.add(chunk_index)
                    file_obj.bytes_received += chunk_len

                session.speed_calc.record(session.bytes_transferred)

                if file_obj.bytes_received >= file_obj.size:
                    verified, err = await self._verify_and_finalize_file(session, file_obj)
                    if not verified:
                        return False, err
                    self._file_locks.pop(file_id, None)

        # Check if entire transfer has completed
        all_completed = all(f.status == FileTransferState.COMPLETED for f in session.files.values())
        if all_completed:
            session.status = TransferState.COMPLETED
            session.completed_at = time.time()
            # Record in SQLite history for both receiver and sender (idempotent)
            if not session.history_recorded:
                session.history_recorded = True
                filename = session.root_name if session.is_folder else list(session.files.values())[0].filename
                try:
                    await db.add_history(
                        transfer_id=session.transfer_id,
                        device_name=session.sender_name,
                        direction="received",
                        filename=filename,
                        size=session.total_size,
                        result="completed",
                        sender_device_id=session.sender_device_id,
                        receiver_device_id=session.receiver_device_id
                    )
                    await db.add_history(
                        transfer_id=session.transfer_id,
                        device_name=session.receiver_name,
                        direction="sent",
                        filename=filename,
                        size=session.total_size,
                        result="completed",
                        sender_device_id=session.sender_device_id,
                        receiver_device_id=session.receiver_device_id
                    )
                except Exception as e:
                    logger.warning(f"Could not record transfer to history: {e}")

        return True, None

    def _sync_verify_and_finalize(self, session: TransferSession, file_obj: ActiveFile) -> Tuple[bool, Optional[str]]:
        temp_path = Path(file_obj.temp_filepath)
        if not temp_path.exists():
            return False, "Temporary file missing"

        # Strictly verify size to prevent truncated/partial files from finalizing
        actual_size = temp_path.stat().st_size
        if file_obj.size > 0 and actual_size < file_obj.size:
            return False, f"Incomplete payload: received {actual_size}/{file_obj.size} bytes"

        # Streaming SHA-256 calculation if expected hash provided
        if file_obj.sha256_expected:
            hasher = hashlib.sha256()
            with open(temp_path, "rb") as f:
                while chunk := f.read(1024 * 1024):  # 1MB buffer
                    hasher.update(chunk)

            calculated_hash = hasher.hexdigest().lower()
            file_obj.sha256_actual = calculated_hash

            expected = file_obj.sha256_expected.lower().strip()
            if calculated_hash != expected:
                logger.error(f"SHA-256 mismatch for {file_obj.filename}: expected {expected[:8]}..., got {calculated_hash[:8]}...")
                return False, f"Integrity check failed: expected {expected[:8]}..., got {calculated_hash[:8]}..."
        else:
            file_obj.sha256_actual = ""

        # Determine target path safely with sanitization and traversal prevention
        try:
            if session.is_folder:
                # Target path preserves relative structure under root folder name
                safe_root = sanitize_filename(session.root_name)
                rel = file_obj.relative_path.replace("\\", "/").lstrip("/")
                if rel.startswith(f"{safe_root}/") or rel == safe_root:
                    combined_rel = rel
                elif session.root_name and (rel.startswith(f"{session.root_name}/") or rel == session.root_name):
                    combined_rel = rel
                else:
                    combined_rel = f"{safe_root}/{rel}"
                dest_path = sanitize_relative_path(combined_rel, settings.RECEIVED_DIR)
            else:
                dest_path = sanitize_relative_path(file_obj.filename, settings.RECEIVED_DIR)

            # Ensure parent directories exist
            dest_path.parent.mkdir(parents=True, exist_ok=True)
            # Ensure unique name if file already exists
            final_path = get_unique_destination_path(dest_path)

            # Move temp file to final location
            shutil.move(str(temp_path), str(final_path))
            file_obj.final_filepath = str(final_path)
            file_obj.status = FileTransferState.COMPLETED
            logger.info(f"File finalized successfully: {file_obj.filename} -> {final_path}")
            return True, None

        except Exception as e:
            logger.error(f"Error finalizing file {file_obj.filename}: {e}", exc_info=True)
            return False, f"Failed to save file: {str(e)}"

    async def _verify_and_finalize_file(self, session: TransferSession, file_obj: ActiveFile) -> Tuple[bool, Optional[str]]:
        """
        Verifies SHA-256 hash and securely moves to destination with full path traversal protection.
        Offloads disk hashing and moving to a threadpool to keep the async event loop responsive.
        """
        file_obj.status = FileTransferState.VERIFYING
        ok, err = await asyncio.to_thread(self._sync_verify_and_finalize, session, file_obj)
        if not ok:
            file_obj.status = FileTransferState.FAILED
            file_obj.error_message = err
        return ok, err

    def _finalize_empty_file(self, session: TransferSession, file_obj: ActiveFile) -> bool:
        """Immediately materializes and finalizes a 0-byte file into RECEIVED_DIR"""
        try:
            if session.is_folder:
                safe_root = sanitize_filename(session.root_name)
                rel = file_obj.relative_path.replace("\\", "/").lstrip("/")
                if rel.startswith(f"{safe_root}/") or rel == safe_root:
                    combined_rel = rel
                elif session.root_name and (rel.startswith(f"{session.root_name}/") or rel == session.root_name):
                    combined_rel = rel
                else:
                    combined_rel = f"{safe_root}/{rel}"
                dest_path = sanitize_relative_path(combined_rel, settings.RECEIVED_DIR)
            else:
                dest_path = sanitize_relative_path(file_obj.filename, settings.RECEIVED_DIR)

            dest_path.parent.mkdir(parents=True, exist_ok=True)
            final_path = get_unique_destination_path(dest_path)
            final_path.touch()

            file_obj.final_filepath = str(final_path)
            file_obj.sha256_actual = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
            file_obj.bytes_received = 0
            file_obj.status = FileTransferState.COMPLETED
            logger.info(f"Empty file finalized: {file_obj.filename} -> {final_path}")

            # If all files completed, mark session completed
            if all(f.status == FileTransferState.COMPLETED for f in session.files.values()):
                session.status = TransferState.COMPLETED
                session.completed_at = time.time()
            return True
        except Exception as e:
            file_obj.status = FileTransferState.FAILED
            file_obj.error_message = f"Failed to save empty file: {str(e)}"
            logger.error(f"Error finalizing empty file {file_obj.filename}: {e}", exc_info=True)
            return False

    def cleanup_temp_files(self, session: TransferSession) -> None:
        """Removes incomplete temporary files and releases locks for transfers"""
        for f in session.files.values():
            self._file_locks.pop(f.file_id, None)
            if f.temp_filepath and os.path.exists(f.temp_filepath):
                try:
                    os.remove(f.temp_filepath)
                except Exception as e:
                    logger.debug(f"Could not remove temp file {f.temp_filepath}: {e}")

    def cleanup_old_files(self, max_age_hours: int = 1) -> None:
        """Cleans up received files older than max_age_hours if auto_delete or cloud is active"""
        if not settings.AUTO_DELETE_ON_DOWNLOAD:
            return
        now = time.time()
        max_age_secs = max_age_hours * 3600
        try:
            for root, dirs, files in os.walk(settings.RECEIVED_DIR, topdown=False):
                for name in files:
                    fp = os.path.join(root, name)
                    try:
                        if (now - os.path.getmtime(fp)) > max_age_secs:
                            os.remove(fp)
                            logger.info(f"Ephemeral privacy: automatically purged stale file {name}")
                    except Exception:
                        pass
                for name in dirs:
                    dp = os.path.join(root, name)
                    try:
                        if not os.listdir(dp):
                            os.rmdir(dp)
                    except Exception:
                        pass
        except Exception as e:
            logger.warning(f"Error during ephemeral cleanup: {e}")

transfer_manager = TransferManager()
