import os
import sys
import socket
import platform
from fastapi import APIRouter, Request, HTTPException
from typing import List, Dict, Any, Optional
from ..config import settings, is_cloud_env
from ..database.db import db
from ..websocket.manager import ws_manager
from ..discovery.interfaces import get_primary_lan_ip
from ..models.schemas import DeviceInfo, AppSettings

router = APIRouter(prefix="/api", tags=["device"])

@router.get("/device")
async def get_host_device(request: Request) -> Dict[str, Any]:
    cloud_active = is_cloud_env()
    
    if cloud_active:
        saved_name = "Cloud Relay Host"
        os_display = "Cloud Platform"
        browser_display = "Cloud Relay"
        primary_ip = "Protected"
    else:
        saved_name = await db.get_setting("device_name", None)
        if not saved_name or saved_name.startswith("srv-"):
            saved_name = socket.gethostname() or "LANBridge-Host"
            await db.set_setting("device_name", saved_name)
        os_display = platform.system()
        browser_display = "Host Server"
        primary_ip = get_primary_lan_ip()

    host_id = await db.get_setting("host_device_id", None)
    if not host_id:
        import uuid
        host_id = str(uuid.uuid4())
        await db.set_setting("host_device_id", host_id)

    ws_manager.set_host_device_id(host_id)

    return {
        "device_id": host_id,
        "device_name": saved_name,
        "device_type": "desktop",
        "os": os_display,
        "browser": browser_display,
        "ip_address": primary_ip,
        "is_host": True,
        "online": True,
        "is_cloud": cloud_active,
        "can_shutdown": not cloud_active
    }

@router.put("/device")
async def update_device_name(payload: Dict[str, str]) -> Dict[str, Any]:
    new_name = payload.get("device_name", "").strip()
    if not new_name:
        raise HTTPException(status_code=400, detail="Device name cannot be empty")
    await db.set_setting("device_name", new_name)
    await ws_manager.broadcast_peer_list()
    return {"status": "ok", "device_name": new_name}

@router.get("/devices")
async def list_connected_devices(request: Request, device_id: Optional[str] = None) -> List[Dict[str, Any]]:
    forwarded_for = request.headers.get("x-forwarded-for")
    if forwarded_for:
        client_ip = forwarded_for.split(",")[0].strip()
    elif request.client:
        client_ip = request.client.host
    else:
        client_ip = "unknown"

    # Get active websocket devices isolated to same Wi-Fi/network room or explicitly paired
    online_peers = ws_manager.get_online_devices(for_device_id=device_id, client_ip=client_ip)
    for peer in online_peers:
        peer["is_trusted"] = await db.is_trusted_device(peer["device_id"], owner_device_id=device_id)
    return online_peers

@router.get("/devices/trusted")
async def list_trusted_devices(request: Request, device_id: Optional[str] = None) -> List[Dict[str, Any]]:
    owner_id = device_id or request.headers.get("x-device-id")
    return await db.get_trusted_devices(owner_device_id=owner_id)

@router.post("/devices/trusted")
async def add_trusted_device(request: Request, payload: Dict[str, str]) -> Dict[str, Any]:
    device_id = payload.get("device_id")
    device_name = payload.get("device_name", "Trusted Device")
    owner_id = payload.get("owner_device_id") or request.headers.get("x-device-id")
    if not device_id:
        raise HTTPException(status_code=400, detail="device_id is required")
    await db.trust_device(device_id, device_name, owner_device_id=owner_id)
    await ws_manager.broadcast_peer_list()
    return {"status": "ok", "device_id": device_id, "device_name": device_name}

@router.delete("/devices/trusted/{device_id}")
async def remove_trusted_device(request: Request, device_id: str, owner_device_id: Optional[str] = None) -> Dict[str, Any]:
    owner_id = owner_device_id or request.headers.get("x-device-id")
    await db.remove_trusted_device(device_id, owner_device_id=owner_id)
    await ws_manager.broadcast_peer_list()
    return {"status": "ok", "device_id": device_id}

@router.post("/devices/{device_id}/disconnect")
async def disconnect_device(device_id: str, untrust: bool = False) -> Dict[str, Any]:
    from ..security.tokens import token_manager
    token_manager.revoke_device_sessions(device_id)
    if untrust:
        await db.remove_trusted_device(device_id)
    disconnected = await ws_manager.disconnect_device(device_id)
    return {"status": "ok", "device_id": device_id, "disconnected": disconnected}

@router.get("/settings")
async def get_settings() -> Dict[str, Any]:
    cloud_active = is_cloud_env()
    default_name = "Cloud Relay Host" if cloud_active else socket.gethostname()
    saved_name = await db.get_setting("device_name", default_name)
    if cloud_active and (saved_name.startswith("srv-") or "hibernate" in saved_name):
        saved_name = "Cloud Relay Host"
        await db.set_setting("device_name", saved_name)

    return {
        "device_name": saved_name,
        "server_port": 443 if cloud_active else await db.get_setting("server_port", 8000),
        "require_approval": False if cloud_active else await db.get_setting("require_approval", True),
        "concurrent_transfers": await db.get_setting("concurrent_transfers", 3),
        "chunk_size": await db.get_setting("chunk_size", 2097152),
        "performance_mode": await db.get_setting("performance_mode", False),
        "notifications": await db.get_setting("notifications", True),
        "theme": await db.get_setting("theme", "system"),
        "auto_delete_on_download": await db.get_setting("auto_delete_on_download", settings.AUTO_DELETE_ON_DOWNLOAD)
    }

@router.put("/settings")
async def update_settings(request: Request, new_settings: Dict[str, Any]) -> Dict[str, Any]:
    cloud_active = is_cloud_env()
    if cloud_active or not is_local_request(request):
        raise HTTPException(
            status_code=403,
            detail="Server-level settings can only be modified from the local host machine."
        )
    for k, v in new_settings.items():
        if cloud_active and k in ("device_name", "server_port"):
            continue
        await db.set_setting(k, v)
    return {"status": "ok"}

def is_local_request(request: Request) -> bool:
    """Verifies if request originates from localhost / local loopback."""
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        client_ip = forwarded.split(",")[0].strip()
    elif request.client:
        client_ip = request.client.host
    else:
        client_ip = ""
    return client_ip in ("127.0.0.1", "::1", "localhost", "testclient")

@router.post("/shutdown")
async def shutdown_server(request: Request):
    """Cleanly exit the host server process when running in windowed/noconsole mode."""
    if is_cloud_env():
        raise HTTPException(
            status_code=403,
            detail="Server shutdown is disabled in cloud hosting environments."
        )
    if not is_local_request(request):
        raise HTTPException(
            status_code=403,
            detail="Server power actions are restricted to the local host machine."
        )
    import threading
    import time
    def _exit():
        time.sleep(0.5)
        os._exit(0)
    threading.Thread(target=_exit, daemon=True).start()
    return {"status": "shutting_down", "message": "LANBridge server is shutting down..."}

@router.post("/restart")
async def restart_server(request: Request):
    """Restart the host server process."""
    if is_cloud_env():
        raise HTTPException(
            status_code=403,
            detail="Server restart is managed automatically by your cloud platform."
        )
    if not is_local_request(request):
        raise HTTPException(
            status_code=403,
            detail="Server power actions are restricted to the local host machine."
        )
    import sys
    import subprocess
    import threading
    import time
    
    def _do_restart():
        time.sleep(0.5)
        try:
            creation_flags = 0x00000008 if os.name == "nt" else 0  # DETACHED_PROCESS
            if getattr(sys, "frozen", False):
                exe_path = sys.executable
                subprocess.Popen([exe_path], creationflags=creation_flags, close_fds=True)
            else:
                py_exe = sys.executable
                args = [py_exe] + sys.argv
                subprocess.Popen(args, creationflags=creation_flags, close_fds=True)
        except Exception:
            pass
        finally:
            os._exit(0)

    threading.Thread(target=_do_restart, daemon=True).start()
    return {"status": "restarting", "message": "LANBridge server is restarting..."}

@router.get("/ice-servers")
async def get_ice_servers() -> List[Dict[str, Any]]:
    # Baseline public STUN servers for local / permissive NATs
    servers: List[Dict[str, Any]] = [
        {
            "urls": [
                "stun:stun.l.google.com:19302",
                "stun:stun1.l.google.com:19302",
                "stun:stun2.l.google.com:19302",
                "stun:stun.cloudflare.com:3478",
                "stun:global.stun.twilio.com:3478",
            ]
        }
    ]

    # Check for static TURN configuration
    turn_url = settings.TURN_URL or await db.get_setting("turn_url", None)
    turn_username = settings.TURN_USERNAME or await db.get_setting("turn_username", None)
    turn_credential = settings.TURN_CREDENTIAL or await db.get_setting("turn_credential", None)

    has_custom_turn = False
    if turn_url and turn_username and turn_credential:
        has_custom_turn = True
        urls = [u.strip() for u in turn_url.split(",") if u.strip()]
        servers.append({
            "urls": urls,
            "username": turn_username,
            "credential": turn_credential
        })

    # Check for Metered dynamic credentials API
    metered_api_key = settings.METERED_API_KEY or await db.get_setting("metered_api_key", None)
    metered_app = settings.METERED_APP_NAME or await db.get_setting("metered_app_name", None)
    if metered_api_key and metered_app:
        try:
            import httpx
            async with httpx.AsyncClient(timeout=4.0) as client:
                res = await client.get(
                    f"https://{metered_app}.metered.ca/api/v1/turn/credentials?apiKey={metered_api_key}"
                )
                if res.status_code == 200:
                    data = res.json()
                    if isinstance(data, list):
                        has_custom_turn = True
                        servers.extend(data)
        except Exception:
            pass

    # Check for Cloudflare Calls TURN
    cf_key_id = settings.CLOUDFLARE_TURN_KEY_ID or await db.get_setting("cf_turn_key_id", None)
    cf_token = settings.CLOUDFLARE_TURN_API_TOKEN or await db.get_setting("cf_turn_token", None)
    if cf_key_id and cf_token:
        try:
            import httpx
            async with httpx.AsyncClient(timeout=4.0) as client:
                res = await client.post(
                    f"https://rtc.live.cloudflare.com/v1/turn/keys/{cf_key_id}/credentials/generate-ice-servers",
                    headers={"Authorization": f"Bearer {cf_token}", "Content-Type": "application/json"},
                    json={"ttl": 86400}
                )
                if res.status_code == 200:
                    data = res.json()
                    ice = data.get("iceServers")
                    if isinstance(ice, list):
                        has_custom_turn = True
                        servers.extend(ice)
                    elif isinstance(ice, dict):
                        has_custom_turn = True
                        servers.append(ice)
        except Exception:
            pass

    # If no custom TURN configured, add public community OpenRelay (100% free, zero-config, no card needed)
    if not has_custom_turn:
        servers.append({
            "urls": [
                "turn:openrelay.metered.ca:80",
                "turn:openrelay.metered.ca:443",
                "turns:openrelay.metered.ca:443?transport=tcp",
            ],
            "username": "openrelayproject",
            "credential": "openrelayproject"
        })

    return servers

