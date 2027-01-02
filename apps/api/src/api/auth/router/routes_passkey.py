"""Legacy passkey endpoints retained for route compatibility only.

The legacy ceremony accepted client-supplied enrollment keys and non-empty
assertion fields, but did not bind enrollment to an authenticated owner or
verify an assertion against an issued challenge, RP ID, origin and credential.
Do not mint sessions or mutate credentials until a complete reviewed WebAuthn
ceremony (including purpose-bound, single-use challenges and credential
ownership) is implemented.
"""

from typing import NoReturn

from fastapi import APIRouter, HTTPException, status

from ...core.contracts import SuccessEnvelope
from .schemas import PasskeyAuthRequest, PasskeyRegistrationRequest, TokenWithRefresh

router = APIRouter()


def _passkey_unavailable() -> NoReturn:
    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="Passkey authentication is temporarily unavailable. Use another sign-in method.",
        headers={"Cache-Control": "no-store"},
    )


@router.post("/passkey/challenge")
async def get_passkey_challenge():
    """Get a challenge for passkey registration/authentication."""
    _passkey_unavailable()


@router.post("/passkey/register")
async def register_passkey(request: PasskeyRegistrationRequest):
    # Keep the existing request contract, but never trust the supplied key.
    del request
    _passkey_unavailable()


@router.post("/passkey/auth", response_model=SuccessEnvelope[TokenWithRefresh])
async def authenticate_passkey(request: PasskeyAuthRequest):
    # No account lookup, cookie write, token mint, or session creation.
    del request
    _passkey_unavailable()
