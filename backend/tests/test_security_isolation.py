import time
import pytest
import httpx
from httpx import ASGITransport

from app.main import app
from app.config import settings
from app.database.db import db
from app.transfer.manager import TransferManager
from app.transfer.protocol import TransferState


@pytest.mark.asyncio
async def test_scoped_trusted_device_isolation_in_cloud(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "db_path", tmp_path / "test_scoped_trust.db")
    monkeypatch.setenv("LANBRIDGE_CLOUD", "true")
    await db.init_db()

    # Alice trusts Bob specifically under Alice's owner_device_id
    await db.trust_device("bob-dev", "Bob Phone", owner_device_id="alice-dev")

    assert await db.is_trusted_device("bob-dev", owner_device_id="alice-dev") is True
    # Charlie has NOT trusted Bob -> must remain False in cloud mode
    assert await db.is_trusted_device("bob-dev", owner_device_id="charlie-dev") is False


@pytest.mark.asyncio
async def test_transfer_participant_authorization_and_settings_lockdown(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "db_path", tmp_path / "test_authz.db")
    monkeypatch.setattr(settings, "TEMP_DIR", tmp_path / "temp")
    monkeypatch.setattr(settings, "RECEIVED_DIR", tmp_path / "received")
    settings.ensure_directories()
    await db.init_db()

    transport = ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Create a transfer between sender-1 and receiver-1
        resp = await client.post(
            "/api/transfers",
            json={
                "sender_device_id": "sender-1",
                "sender_name": "Sender",
                "receiver_device_id": "receiver-1",
                "is_folder": False,
                "root_name": "secret.pdf",
                "is_encrypted": True,
                "encryption_key": "super-secret-do-not-leak",
                "files": [
                    {
                        "file_id": "f1",
                        "filename": "secret.pdf",
                        "relative_path": "secret.pdf",
                        "size": 128,
                    }
                ],
            },
        )
        assert resp.status_code == 200
        data = resp.json()
        tid = data["transfer_id"]
        # Raw encryption key must never be returned in API payloads
        assert "encryption_key" not in data

        # 2. Intruder device cannot inspect, pause, or delete the transfer
        r_get = await client.get(f"/api/transfers/{tid}", headers={"x-device-id": "intruder-9"})
        assert r_get.status_code == 403

        r_pause = await client.post(f"/api/transfers/{tid}/pause", headers={"x-device-id": "intruder-9"})
        assert r_pause.status_code == 403

        r_del = await client.delete(f"/api/transfers/{tid}", headers={"x-device-id": "intruder-9"})
        assert r_del.status_code == 403

        # 3. Sender or receiver IS authorized
        r_ok = await client.get(f"/api/transfers/{tid}", headers={"x-device-id": "receiver-1"})
        assert r_ok.status_code == 200

        # 4. Remote IP cannot mutate server-level settings
        r_settings = await client.put(
            "/api/settings",
            headers={"x-forwarded-for": "203.0.113.42"},
            json={"require_approval": False},
        )
        assert r_settings.status_code == 403


def test_completed_session_memory_eviction(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "AUTO_CLEANUP_HOURS", 1)
    manager = TransferManager()
    session = manager.create_transfer(
        transfer_id="old-done-1",
        sender_device_id="s1",
        sender_name="S",
        receiver_device_id="r1",
        receiver_name="R",
        is_folder=False,
        root_name="done.bin",
        files_data=[{"file_id": "f1", "filename": "done.bin", "relative_path": "done.bin", "size": 10}],
    )
    session.status = TransferState.COMPLETED
    session.completed_at = time.time() - 7200  # 2 hours ago

    manager.cleanup_stale_transfers()
    assert manager.get_transfer("old-done-1") is None


@pytest.mark.asyncio
async def test_strict_p2p_blocks_http_chunk_relay(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "db_path", tmp_path / "test_strict_p2p.db")
    monkeypatch.setattr(settings, "TEMP_DIR", tmp_path / "temp")
    monkeypatch.setattr(settings, "RECEIVED_DIR", tmp_path / "received")
    settings.ensure_directories()
    await db.init_db()

    transport = ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # Sender creates a transfer; receiver accepts with strict_p2p=true
        resp = await client.post(
            "/api/transfers",
            json={
                "sender_device_id": "s-p2p",
                "sender_name": "Phone",
                "receiver_device_id": "r-p2p",
                "is_folder": False,
                "root_name": "p2p.zip",
                "files": [
                    {
                        "file_id": "f-p2p",
                        "filename": "p2p.zip",
                        "relative_path": "p2p.zip",
                        "size": 100,
                    }
                ],
            },
        )
        assert resp.status_code == 200
        tid = resp.json()["transfer_id"]

        acc = await client.post(
            f"/api/transfers/{tid}/accept?strict_p2p=true",
            headers={"x-device-id": "r-p2p"},
        )
        assert acc.status_code == 200
        assert acc.json()["strict_p2p"] is True

        # HTTP chunk upload must now be rejected with 403 Forbidden
        put_chunk = await client.put(
            f"/api/transfers/{tid}/files/f-p2p/chunks?chunk_index=0&offset=0",
            headers={"x-device-id": "s-p2p"},
            content=b"payload",
        )
        assert put_chunk.status_code == 403

        # Receiver (or sender) can explicitly switch the failed transfer to HTTP Relay
        sw = await client.post(
            f"/api/transfers/{tid}/switch-http",
            headers={"x-device-id": "r-p2p"},
        )
        assert sw.status_code == 200
        sw_data = sw.json()
        assert sw_data["strict_p2p"] is False
        assert sw_data["transport"] == "http"
        assert sw_data["status"] == "transferring"

        # Now HTTP chunk upload succeeds
        put_after = await client.put(
            f"/api/transfers/{tid}/files/f-p2p/chunks?chunk_index=0&offset=0",
            headers={"x-device-id": "s-p2p"},
            content=b"x" * 100,
        )
        assert put_after.status_code == 200
