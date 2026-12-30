from fastapi import APIRouter

router = APIRouter(prefix="/entitlements", tags=["entitlements"])


@router.get("/ping")
async def ping() -> dict:
    return {"module": "entitlements", "status": "ok"}
