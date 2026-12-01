import logging
from fastapi import APIRouter, Request, HTTPException, BackgroundTasks
from typing import Dict, Any, Optional
from ..config import settings
from ..security.tokens import token_manager
from ..database.db import db
from ..websocket.manager import ws_manager
from ..discovery.interfaces import get_primary_lan_ip
from ..models.schemas import PairRequestPayload, PairApprovalPayload

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/pair", tags=["pair"])

# Store in-memory pending pairing requests: device_id -> details
pending_pair_requests: Dict[str, dict] = {}

@router.post("/code")
async def get_or_create_pairing_code(payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    creator_device_id = payload.get("device_id") if payload else None
    active = token_manager.get_current_pairing_code()
    if active:
        code, remaining = active
    else:
        code = token_manager.generate_pairing_code(owner_device_id=creator_device_id)
        remaining = settings.PAIRING_CODE_EXPIRY_SECONDS
    return {
        "code": code,
        "formatted": f"{code[:3]} {code[3:]}",
        "expires_in_seconds": remaining
    }

@router.post("/token")
async def generate_qr_pairing_token(request: Request, payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    from .routes_device import is_cloud_env
    creator_device_id = payload.get("device_id") if payload else None
    token = token_manager.generate_pairing_token(owner_device_id=creator_device_id)
    if is_cloud_env():
        proto = request.headers.get("x-forwarded-proto", request.url.scheme)
        host = request.headers.get("x-forwarded-host", request.url.netloc)
        url = f"{proto}://{host}/?pair={token}"
    else:
        primary_ip = get_primary_lan_ip()
        port = settings.PORT
        url = f"http://{primary_ip}:{port}/?pair={token}"
    return {
        "token": token,
        "connect_url": url,
        "expires_in_seconds": settings.PAIRING_TOKEN_EXPIRY_SECONDS
    }

@router.post("/request")
async def request_pairing(payload: PairRequestPayload, request: Request) -> Dict[str, Any]:
    from .routes_device import is_cloud_env
    cloud_active = is_cloud_env()
    client_ip = "Protected" if cloud_active else (request.client.host if request.client else "unknown")

    # 1. Check if device is already trusted
    if await db.is_trusted_device(payload.device_id):
        session_token = token_manager.create_session(payload.device_id, payload.device_name)
        await db.upsert_device(
            device_id=payload.device_id,
            name=payload.device_name,
            device_type=payload.device_type,
            os_name=payload.os,
            browser=payload.browser,
            ip=client_ip
        )
        return {
            "status": "approved",
            "session_token": session_token,
            "message": "Trusted device connected automatically"
        }

    # 2. Verify code or token if provided
    is_valid = False
    owner_id: Optional[str] = None
    if payload.pairing_token:
        is_valid, owner_id = token_manager.verify_pairing_token_with_owner(payload.pairing_token)
        if not is_valid:
            raise HTTPException(status_code=400, detail="Invalid or expired QR pairing token")
    elif payload.pairing_code:
        is_valid, owner_id = token_manager.verify_pairing_code_with_owner(payload.pairing_code, client_ip)
        if not is_valid:
            raise HTTPException(status_code=400, detail="Invalid or expired 6-digit pairing code")
    else:
        raise HTTPException(status_code=400, detail="Pairing code or QR token required")

    # If this pair was with a specific owner device, link them across networks
    if owner_id:
        ws_manager.pair_devices(payload.device_id, owner_id)

    # 3. Check if host requires approval (Cloud relay auto-approves devices with valid code/token)
    require_approval = False if cloud_active else await db.get_setting("require_approval", True)
    if not require_approval:
        session_token = token_manager.create_session(payload.device_id, payload.device_name)
        await db.upsert_device(
            device_id=payload.device_id,
            name=payload.device_name,
            device_type=payload.device_type,
            os_name=payload.os,
            browser=payload.browser,
            ip=client_ip
        )
        await ws_manager.broadcast_peer_list()
        return {
            "status": "approved",
            "session_token": session_token,
            "message": "Connected successfully"
        }

    # 4. Save to pending and notify only the pairing owner (or local host) via WebSocket
    pending_pair_requests[payload.device_id] = {
        "device_id": payload.device_id,
        "device_name": payload.device_name,
        "device_type": payload.device_type,
        "os": payload.os,
        "browser": payload.browser,
        "ip_address": client_ip,
        "owner_device_id": owner_id,
    }

    pair_event = {
        "type": "pair_request",
        "device": pending_pair_requests[payload.device_id]
    }
    if owner_id:
        await ws_manager.send_to_device(owner_id, pair_event)
    else:
        sent = await ws_manager.send_to_host(pair_event)
        if not sent and not cloud_active:
            await ws_manager.broadcast(pair_event)

    return {
        "status": "pending",
        "message": "Pairing request sent. Waiting for host approval..."
    }

@router.post("/approve")
async def approve_pairing(payload: PairApprovalPayload) -> Dict[str, Any]:
    pending = pending_pair_requests.pop(payload.device_id, None)
    device_name = pending["device_name"] if pending else "Paired Device"
    owner_id = pending.get("owner_device_id") if pending else None

    if payload.trust_device:
        await db.trust_device(payload.device_id, device_name, owner_device_id=owner_id)

    session_token = token_manager.create_session(payload.device_id, device_name)

    # Notify the client via WebSocket
    await ws_manager.send_to_device(payload.device_id, {
        "type": "pair_approved",
        "session_token": session_token,
        "device_id": payload.device_id
    })

    return {"status": "ok", "message": f"Approved {device_name}"}

@router.post("/reject")
async def reject_pairing(payload: PairApprovalPayload) -> Dict[str, Any]:
    pending = pending_pair_requests.pop(payload.device_id, None)
    device_name = pending["device_name"] if pending else "Device"

    await ws_manager.send_to_device(payload.device_id, {
        "type": "pair_rejected",
        "device_id": payload.device_id,
        "message": "Pairing request was declined"
    })

    return {"status": "ok", "message": f"Rejected {device_name}"}
