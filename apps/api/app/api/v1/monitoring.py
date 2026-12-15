import asyncio
import base64
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, ValidationError
from sqlalchemy import func, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import AdminContext, DeviceContext, get_current_admin, get_current_device
from app.core.config import get_settings
from app.db.models import ActivityEvent, Alert, Device, Employee, ScreenshotRecord
from app.db.session import get_db
from app.schemas.monitoring import (
    ActivityEventIn,
    ActivityStatsOut,
    AlertOut,
    OverviewOut,
    ScreenshotExportIn,
    ScreenshotOut,
    ScreenshotSaveBatchIn,
    ScreenshotSaveBatchOut,
    ScreenshotSaveFilterIn,
    ScreenshotUploadResponse,
    VideoRenderOut,
    VideoSegmentOut,
)
from app.services.cleanup import get_retention_days
from app.services.storage import resolve_screenshot_path, save_screenshot_bytes
from app.services.video import cache_key, render_timelapse_mp4, video_cache_root
from app.services.zip_stream import iter_store_zip

router = APIRouter(tags=["monitoring"])


def _video_error_message(exc: Exception) -> str:
    text = str(exc).lower()
    if "ffmpeg" in text or "not available" in text:
        return "Video could not be built because ffmpeg is not available on the server."
    if "need at least one frame" in text or "no frames" in text:
        return "This clip has no screenshots to turn into video yet."
    if "invalid" in text or "decoder" in text or "header" in text:
        return "Video could not be built from these screenshots. Capture a few more seconds and try again."
    return "Video could not be built for this clip. Try again in a moment."


def _aware(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt


def _screenshot_out(r: ScreenshotRecord) -> ScreenshotOut:
    return ScreenshotOut(
        id=str(r.id),
        device_id=str(r.device_id),
        captured_at=r.captured_at,
        monitor_index=r.monitor_index,
        content_type=r.content_type,
        byte_size=r.byte_size,
        is_mock=r.is_mock,
        image_url=f"/api/v1/screenshots/{r.id}/image",
        mouse_x=r.mouse_x,
        mouse_y=r.mouse_y,
        mouse_buttons=r.mouse_buttons,
        mouse_action=r.mouse_action,
        is_saved=bool(getattr(r, "is_saved", False)),
        saved_at=getattr(r, "saved_at", None),
    )


async def _set_shots_saved(
    db: AsyncSession,
    *,
    organization_id: UUID,
    shot_ids: list[UUID],
    saved: bool,
) -> int:
    """Bulk save/unsave by id list (chunked — safe for large batches)."""
    if not shot_ids:
        return 0
    now = datetime.now(UTC)
    retention = await get_retention_days(db, organization_id) if not saved else 0
    updated = 0
    chunk_size = 2000
    is_sqlite = get_settings().database_url.startswith("sqlite")

    for i in range(0, len(shot_ids), chunk_size):
        chunk = shot_ids[i : i + chunk_size]
        if saved:
            result = await db.execute(
                update(ScreenshotRecord)
                .where(
                    ScreenshotRecord.organization_id == organization_id,
                    ScreenshotRecord.id.in_(chunk),
                    ScreenshotRecord.is_saved.is_(False),
                )
                .values(is_saved=True, saved_at=now, expires_at=None)
            )
            updated += int(result.rowcount or 0)
            continue

        if is_sqlite:
            result = await db.execute(
                update(ScreenshotRecord)
                .where(
                    ScreenshotRecord.organization_id == organization_id,
                    ScreenshotRecord.id.in_(chunk),
                    ScreenshotRecord.is_saved.is_(True),
                )
                .values(is_saved=False, saved_at=None)
            )
            rows = (
                await db.execute(
                    select(ScreenshotRecord).where(
                        ScreenshotRecord.organization_id == organization_id,
                        ScreenshotRecord.id.in_(chunk),
                    )
                )
            ).scalars().all()
            for row in rows:
                if row.is_saved:
                    continue
                base = _aware(row.captured_at) or now
                row.expires_at = base + timedelta(days=retention)
            updated += int(result.rowcount or 0)
        else:
            result = await db.execute(
                text(
                    """
                    UPDATE screenshot_records
                    SET is_saved = FALSE,
                        saved_at = NULL,
                        expires_at = captured_at + (:days * INTERVAL '1 day')
                    WHERE organization_id = :org
                      AND id = ANY(:ids)
                      AND is_saved = TRUE
                    """
                ),
                {
                    "days": retention,
                    "org": organization_id,
                    "ids": list(chunk),
                },
            )
            updated += int(result.rowcount or 0)

    if updated:
        await db.commit()
    return updated


async def _set_shots_saved_by_filter(
    db: AsyncSession,
    *,
    organization_id: UUID,
    saved: bool,
    from_ts: datetime | None,
    to_ts: datetime | None,
    device_id: UUID | None,
    include_mock: bool,
) -> int:
    """Single SQL UPDATE for day/hour saves — no ID payload."""
    if from_ts is None and to_ts is None and device_id is None:
        raise HTTPException(status_code=400, detail="Provide a time range or device filter")

    now = datetime.now(UTC)
    retention = await get_retention_days(db, organization_id) if not saved else 0
    is_sqlite = get_settings().database_url.startswith("sqlite")

    clauses = [
        "organization_id = :org",
    ]
    params: dict = {"org": organization_id, "now": now, "days": retention}
    if from_ts is not None:
        clauses.append("captured_at >= :from_ts")
        params["from_ts"] = from_ts
    if to_ts is not None:
        clauses.append("captured_at <= :to_ts")
        params["to_ts"] = to_ts
    if device_id is not None:
        clauses.append("device_id = :device_id")
        params["device_id"] = device_id
    if not include_mock:
        clauses.append("is_mock = FALSE" if not is_sqlite else "is_mock = 0")

    where_sql = " AND ".join(clauses)

    if saved:
        sql = f"""
            UPDATE screenshot_records
            SET is_saved = {"TRUE" if not is_sqlite else "1"},
                saved_at = :now,
                expires_at = NULL
            WHERE {where_sql}
              AND is_saved = {"FALSE" if not is_sqlite else "0"}
        """
    elif is_sqlite:
        # Mark unsaved first, then set expires in a follow-up via ORM ids of this filter.
        sql = f"""
            UPDATE screenshot_records
            SET is_saved = 0, saved_at = NULL
            WHERE {where_sql}
              AND is_saved = 1
        """
    else:
        sql = f"""
            UPDATE screenshot_records
            SET is_saved = FALSE,
                saved_at = NULL,
                expires_at = captured_at + (:days * INTERVAL '1 day')
            WHERE {where_sql}
              AND is_saved = TRUE
        """

    result = await db.execute(text(sql), params)
    updated = int(result.rowcount or 0)

    if saved is False and is_sqlite and updated:
        # Apply retention expiry for sqlite rows we just unsaved in range.
        q = select(ScreenshotRecord).where(
            ScreenshotRecord.organization_id == organization_id,
            ScreenshotRecord.is_saved.is_(False),
            ScreenshotRecord.expires_at.is_(None),
        )
        if from_ts is not None:
            q = q.where(ScreenshotRecord.captured_at >= from_ts)
        if to_ts is not None:
            q = q.where(ScreenshotRecord.captured_at <= to_ts)
        if device_id is not None:
            q = q.where(ScreenshotRecord.device_id == device_id)
        if not include_mock:
            q = q.where(ScreenshotRecord.is_mock.is_(False))
        rows = (await db.execute(q.limit(100_000))).scalars().all()
        for row in rows:
            base = _aware(row.captured_at) or now
            row.expires_at = base + timedelta(days=retention)

    if updated:
        await db.commit()
    return updated


@router.get("/overview", response_model=OverviewOut)
async def overview(
    admin: AdminContext = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> OverviewOut:
    settings = get_settings()
    org = admin.organization_id
    employees = (
        await db.execute(select(func.count()).select_from(Employee).where(Employee.organization_id == org))
    ).scalar_one()
    visible = (Device.organization_id == org, Device.is_hidden.is_(False))
    device_count = (
        await db.execute(select(func.count()).select_from(Device).where(*visible))
    ).scalar_one()
    threshold = datetime.now(UTC) - timedelta(seconds=settings.online_threshold_seconds)
    online = (
        await db.execute(
            select(func.count())
            .select_from(Device)
            .where(*visible, Device.last_seen_at >= threshold)
        )
    ).scalar_one()
    authorized = (
        await db.execute(
            select(func.count())
            .select_from(Device)
            .where(
                *visible,
                Device.monitoring_authorization == "authorized",
            )
        )
    ).scalar_one()
    alerts = (
        await db.execute(
            select(func.count())
            .select_from(Alert)
            .where(Alert.organization_id == org, Alert.is_resolved.is_(False))
        )
    ).scalar_one()
    screenshots = (
        await db.execute(
            select(func.count()).select_from(ScreenshotRecord).where(ScreenshotRecord.organization_id == org)
        )
    ).scalar_one()
    return OverviewOut(
        employees=employees,
        devices=device_count,
        online_devices=online,
        offline_devices=max(0, device_count - online),
        authorized_sessions=authorized,
        alerts=alerts,
        screenshots=screenshots,
    )


@router.post("/screenshots", response_model=ScreenshotUploadResponse)
async def upload_screenshot(
    captured_at: str | None = Form(default=None),
    monitor_index: int = Form(default=0),
    is_mock: bool = Form(default=True),
    mouse_x: float | None = Form(default=None),
    mouse_y: float | None = Form(default=None),
    mouse_buttons: int | None = Form(default=None),
    mouse_action: str | None = Form(default=None),
    file: UploadFile | None = File(default=None),
    image_base64: str | None = Form(default=None),
    device_ctx: DeviceContext = Depends(get_current_device),
    db: AsyncSession = Depends(get_db),
) -> ScreenshotUploadResponse:
    device = device_ctx.device
    if device.monitoring_authorization != "authorized":
        raise HTTPException(status_code=403, detail="Monitoring not authorized")

    if file is not None:
        data = await file.read()
        content_type = file.content_type or "image/png"
    elif image_base64:
        data = base64.b64decode(image_base64)
        content_type = "image/png"
    else:
        raise HTTPException(status_code=400, detail="file or image_base64 required")

    record_id = uuid4()
    captured = (
        datetime.fromisoformat(captured_at)
        if captured_at
        else datetime.now(UTC)
    )
    object_key, size = save_screenshot_bytes(
        organization_id=device.organization_id,
        device_id=device.id,
        record_id=record_id,
        data=data,
        content_type=content_type,
    )
    retention_days = await get_retention_days(db, device.organization_id)
    expires = captured + timedelta(days=retention_days)
    action = (mouse_action or None) and mouse_action[:32]
    row = ScreenshotRecord(
        id=record_id,
        organization_id=device.organization_id,
        device_id=device.id,
        captured_at=captured,
        monitor_index=monitor_index,
        object_key=object_key,
        content_type=content_type,
        byte_size=size,
        is_mock=is_mock,
        mouse_x=mouse_x,
        mouse_y=mouse_y,
        mouse_buttons=mouse_buttons,
        mouse_action=action,
        expires_at=expires,
    )
    db.add(row)
    await db.commit()
    return ScreenshotUploadResponse(
        id=str(row.id),
        object_key=object_key,
        captured_at=captured,
        is_mock=is_mock,
    )


class BatchItem(BaseModel):
    file: str
    captured_at: str | None = None
    is_mock: bool = False
    mouse_x: float | None = None
    mouse_y: float | None = None
    mouse_buttons: int | None = None
    mouse_action: str | None = None


class BatchUploadResponse(BaseModel):
    accepted: int
    accepted_files: list[str]


@router.post("/screenshots/batch", response_model=BatchUploadResponse)
async def upload_screenshot_batch(
    manifest: str = Form(...),
    files: list[UploadFile] = File(...),
    device_ctx: DeviceContext = Depends(get_current_device),
    db: AsyncSession = Depends(get_db),
) -> BatchUploadResponse:
    device = device_ctx.device
    if device.monitoring_authorization != "authorized":
        raise HTTPException(status_code=403, detail="Monitoring not authorized")
    try:
        items = [BatchItem.model_validate(item) for item in json.loads(manifest)]
    except (json.JSONDecodeError, ValidationError) as exc:
        raise HTTPException(status_code=400, detail=f"Invalid manifest: {exc}") from exc
    by_name = {}
    for upload in files:
        data = await upload.read()
        by_name[upload.filename or ""] = (data, upload.content_type or "image/jpeg")
    retention_days = await get_retention_days(db, device.organization_id)
    accepted_files: list[str] = []
    for item in items:
        found = by_name.get(item.file)
        if found is None:
            continue
        data, content_type = found
        captured = (
            datetime.fromisoformat(item.captured_at)
            if item.captured_at
            else datetime.now(UTC)
        )
        record_id = uuid4()
        object_key, size = save_screenshot_bytes(
            organization_id=device.organization_id,
            device_id=device.id,
            record_id=record_id,
            data=data,
            content_type=content_type,
        )
        action = (item.mouse_action or None) and item.mouse_action[:32]
        db.add(
            ScreenshotRecord(
                id=record_id,
                organization_id=device.organization_id,
                device_id=device.id,
                captured_at=captured,
                monitor_index=0,
                object_key=object_key,
                content_type=content_type,
                byte_size=size,
                is_mock=item.is_mock,
                mouse_x=item.mouse_x,
                mouse_y=item.mouse_y,
                mouse_buttons=item.mouse_buttons,
                mouse_action=action,
                expires_at=captured + timedelta(days=retention_days),
            )
        )
        accepted_files.append(item.file)
    await db.commit()
    return BatchUploadResponse(accepted=len(accepted_files), accepted_files=accepted_files)


@router.get("/screenshots", response_model=list[ScreenshotOut])
async def list_screenshots(
    device_id: UUID | None = None,
    limit: int = 2000,
    from_ts: datetime | None = None,
    to_ts: datetime | None = None,
    include_mock: bool = False,
    saved_only: bool = False,
    admin: AdminContext = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> list[ScreenshotOut]:
    # Newest first so Activity stays useful when a page truncates older history.
    # Cap is high enough for multi-hour days; clients page with to_ts for full days.
    stmt = (
        select(ScreenshotRecord)
        .where(ScreenshotRecord.organization_id == admin.organization_id)
        .order_by(ScreenshotRecord.captured_at.desc())
        .limit(min(max(limit, 1), 50000))
    )
    if device_id:
        stmt = stmt.where(ScreenshotRecord.device_id == device_id)
    if from_ts is not None:
        stmt = stmt.where(ScreenshotRecord.captured_at >= from_ts)
    if to_ts is not None:
        stmt = stmt.where(ScreenshotRecord.captured_at <= to_ts)
    if not include_mock:
        stmt = stmt.where(ScreenshotRecord.is_mock.is_(False))
    if saved_only:
        stmt = stmt.where(ScreenshotRecord.is_saved.is_(True))
    rows = list((await db.execute(stmt)).scalars().all())
    rows.reverse()
    return [_screenshot_out(r) for r in rows]


@router.get("/activity/video-segments", response_model=list[VideoSegmentOut])
async def list_video_segments(
    device_id: UUID | None = None,
    segment_minutes: int = 30,
    limit_frames: int = 20000,
    admin: AdminContext = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> list[VideoSegmentOut]:
    """Group real screenshots into wall-clock clips (default 30 minutes) for Video mode."""
    minutes = min(max(segment_minutes, 3), 120)
    bucket = timedelta(minutes=minutes)
    stmt = (
        select(ScreenshotRecord)
        .where(
            ScreenshotRecord.organization_id == admin.organization_id,
            ScreenshotRecord.is_mock.is_(False),
        )
        .order_by(ScreenshotRecord.captured_at.asc())
        .limit(min(max(limit_frames, 1), 50000))
    )
    if device_id:
        stmt = stmt.where(ScreenshotRecord.device_id == device_id)
    rows = (await db.execute(stmt)).scalars().all()
    if not rows:
        return []

    segments: list[VideoSegmentOut] = []
    by_device: dict[str, list[ScreenshotRecord]] = {}
    for r in rows:
        by_device.setdefault(str(r.device_id), []).append(r)

    for did, frames in by_device.items():
        first = _aware(frames[0].captured_at) or datetime.now(UTC)
        current_start = first
        current_end = first + bucket
        batch: list[ScreenshotRecord] = []

        def flush(
            start: datetime,
            end: datetime,
            batch_rows: list[ScreenshotRecord],
            device_id: str = did,
        ) -> None:
            if not batch_rows:
                return
            last = _aware(batch_rows[-1].captured_at) or end
            start_a = _aware(batch_rows[0].captured_at) or start
            dur = max(1, int((last - start_a).total_seconds()))
            seg_id = f"{device_id}:{start_a.isoformat()}"
            segments.append(
                VideoSegmentOut(
                    id=seg_id,
                    device_id=device_id,
                    start_at=start_a,
                    end_at=last,
                    duration_seconds=dur,
                    frame_count=len(batch_rows),
                    screenshot_ids=[str(x.id) for x in batch_rows],
                    video_url=(
                        f"/api/v1/activity/video?"
                        f"device_id={device_id}&from_ts={start_a.isoformat()}&to_ts={last.isoformat()}&fps=3"
                    ),
                )
            )

        for r in frames:
            ts = _aware(r.captured_at) or current_start
            while ts >= current_end:
                flush(current_start, current_end, batch)
                batch = []
                current_start = current_end
                current_end = current_start + bucket
            batch.append(r)
        flush(current_start, current_end, batch)

    segments.sort(key=lambda s: s.start_at)
    return segments


@router.get("/activity/video", response_model=None)
async def render_activity_video(
    device_id: UUID,
    from_ts: datetime,
    to_ts: datetime,
    fps: float = 3.0,
    admin: AdminContext = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> FileResponse:
    """Encode a smooth MP4 time-lapse from real screenshots in [from_ts, to_ts]."""
    stmt = (
        select(ScreenshotRecord)
        .where(
            ScreenshotRecord.organization_id == admin.organization_id,
            ScreenshotRecord.device_id == device_id,
            ScreenshotRecord.is_mock.is_(False),
            ScreenshotRecord.captured_at >= from_ts,
            ScreenshotRecord.captured_at <= to_ts,
        )
        .order_by(ScreenshotRecord.captured_at.asc())
        .limit(20000)
    )
    rows = (await db.execute(stmt)).scalars().all()
    if not rows:
        raise HTTPException(status_code=404, detail="No frames in range")

    paths = []
    keys = []
    for r in rows:
        try:
            paths.append(resolve_screenshot_path(r.object_key))
            keys.append(r.object_key)
        except FileNotFoundError:
            continue
    if not paths:
        raise HTTPException(status_code=404, detail="Screenshot files missing")

    out = video_cache_root() / f"{cache_key(keys, fps)}.mp4"
    try:
        await asyncio.to_thread(render_timelapse_mp4, frame_paths=paths, fps=fps, out_path=out)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=_video_error_message(exc)) from exc

    from app.services.audit import write_audit

    await write_audit(
        db,
        organization_id=admin.organization_id,
        actor_user_id=admin.user.id,
        action="video.render",
        resource_type="device",
        resource_id=str(device_id),
        details={"frames": len(paths), "fps": fps},
    )
    return FileResponse(out, media_type="video/mp4", filename="activity-clip.mp4")


@router.post("/activity/video/render", response_model=VideoRenderOut)
async def prepare_activity_video(
    device_id: UUID,
    from_ts: datetime,
    to_ts: datetime,
    fps: float = 3.0,
    admin: AdminContext = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> VideoRenderOut:
    """Pre-render a clip and return metadata + URL (same encode as GET /activity/video)."""
    stmt = (
        select(ScreenshotRecord)
        .where(
            ScreenshotRecord.organization_id == admin.organization_id,
            ScreenshotRecord.device_id == device_id,
            ScreenshotRecord.is_mock.is_(False),
            ScreenshotRecord.captured_at >= from_ts,
            ScreenshotRecord.captured_at <= to_ts,
        )
        .order_by(ScreenshotRecord.captured_at.asc())
        .limit(20000)
    )
    rows = (await db.execute(stmt)).scalars().all()
    if not rows:
        raise HTTPException(status_code=404, detail="No frames in range")
    paths = []
    keys = []
    for r in rows:
        try:
            paths.append(resolve_screenshot_path(r.object_key))
            keys.append(r.object_key)
        except FileNotFoundError:
            continue
    if not paths:
        raise HTTPException(status_code=404, detail="Screenshot files missing")
    out = video_cache_root() / f"{cache_key(keys, fps)}.mp4"
    try:
        await asyncio.to_thread(render_timelapse_mp4, frame_paths=paths, fps=fps, out_path=out)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=_video_error_message(exc)) from exc
    return VideoRenderOut(
        segment_id=f"{device_id}:{from_ts.isoformat()}",
        frame_count=len(paths),
        fps=fps,
        duration_seconds=round(len(paths) / max(fps, 0.1), 2),
        video_url=(
            f"/api/v1/activity/video?device_id={device_id}"
            f"&from_ts={from_ts.isoformat()}&to_ts={to_ts.isoformat()}&fps={fps}"
        ),
        byte_size=out.stat().st_size,
    )


@router.post("/screenshots/{screenshot_id}/save", response_model=ScreenshotOut)
async def save_screenshot(
    screenshot_id: UUID,
    admin: AdminContext = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> ScreenshotOut:
    """Mark a screenshot as permanently saved (skipped by retention cleanup)."""
    result = await db.execute(
        select(ScreenshotRecord).where(
            ScreenshotRecord.id == screenshot_id,
            ScreenshotRecord.organization_id == admin.organization_id,
        )
    )
    row = result.scalar_one_or_none()
    if row is None:
        raise HTTPException(status_code=404, detail="Not found")
    await _set_shots_saved(
        db,
        organization_id=admin.organization_id,
        shot_ids=[row.id],
        saved=True,
    )
    await db.refresh(row)
    return _screenshot_out(row)


@router.delete("/screenshots/{screenshot_id}/save", response_model=ScreenshotOut)
async def unsave_screenshot(
    screenshot_id: UUID,
    admin: AdminContext = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> ScreenshotOut:
    """Remove permanent save; retention expiry applies again."""
    result = await db.execute(
        select(ScreenshotRecord).where(
            ScreenshotRecord.id == screenshot_id,
            ScreenshotRecord.organization_id == admin.organization_id,
        )
    )
    row = result.scalar_one_or_none()
    if row is None:
        raise HTTPException(status_code=404, detail="Not found")
    await _set_shots_saved(
        db,
        organization_id=admin.organization_id,
        shot_ids=[row.id],
        saved=False,
    )
    await db.refresh(row)
    return _screenshot_out(row)


@router.post("/screenshots/save-batch", response_model=ScreenshotSaveBatchOut)
async def save_screenshots_batch(
    body: ScreenshotSaveBatchIn,
    admin: AdminContext = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> ScreenshotSaveBatchOut:
    """Save or unsave many screenshots by id list (chunked bulk UPDATE)."""
    ids: list[UUID] = []
    for raw in body.screenshot_ids[:100_000]:
        try:
            ids.append(UUID(raw))
        except ValueError:
            continue
    updated = await _set_shots_saved(
        db,
        organization_id=admin.organization_id,
        shot_ids=ids,
        saved=body.saved,
    )
    return ScreenshotSaveBatchOut(updated=updated, saved=body.saved)


@router.post("/screenshots/save-filter", response_model=ScreenshotSaveBatchOut)
async def save_screenshots_by_filter(
    body: ScreenshotSaveFilterIn,
    admin: AdminContext = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> ScreenshotSaveBatchOut:
    """
    Fast path for Save day / Save hour: one SQL UPDATE by time range.
    Avoids shipping tens of thousands of UUIDs from the browser.
    """
    device_uuid: UUID | None = None
    if body.device_id:
        try:
            device_uuid = UUID(body.device_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Invalid device_id") from exc

    updated = await _set_shots_saved_by_filter(
        db,
        organization_id=admin.organization_id,
        saved=body.saved,
        from_ts=body.from_ts,
        to_ts=body.to_ts,
        device_id=device_uuid,
        include_mock=body.include_mock,
    )
    return ScreenshotSaveBatchOut(updated=updated, saved=body.saved)


def _export_member_name(row: ScreenshotRecord, used: set[str]) -> str:
    ct = (row.content_type or "").lower()
    if "png" in ct:
        ext = "png"
    elif "webp" in ct:
        ext = "webp"
    else:
        ext = "jpg"
    stamp = row.captured_at.astimezone(UTC).strftime("%Y%m%d_%H%M%S")
    short = str(row.id).replace("-", "")[:8]
    device = str(row.device_id).replace("-", "")[:8]
    base = f"{device}_{stamp}_{short}.{ext}"
    if base in used:
        base = f"{device}_{stamp}_{short}_{str(row.id)[:6]}.{ext}"
    used.add(base)
    return base


@router.post("/screenshots/export.zip")
async def export_screenshots_zip(
    body: ScreenshotExportIn,
    admin: AdminContext = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> StreamingResponse:
    """
    Stream a ZIP of screenshot files from local storage.

    Much faster than N browser image requests for large day exports
    (tens of thousands of frames).
    """
    ids: list[UUID] = []
    for raw in body.screenshot_ids[:100_000]:
        try:
            ids.append(UUID(raw))
        except ValueError:
            continue
    if not ids:
        raise HTTPException(status_code=400, detail="No screenshot ids")

    # Preserve request order when possible; chunk IN queries for very large sets.
    by_id: dict[UUID, ScreenshotRecord] = {}
    chunk = 5000
    for i in range(0, len(ids), chunk):
        part = ids[i : i + chunk]
        rows = (
            await db.execute(
                select(ScreenshotRecord).where(
                    ScreenshotRecord.organization_id == admin.organization_id,
                    ScreenshotRecord.id.in_(part),
                )
            )
        ).scalars().all()
        for row in rows:
            by_id[row.id] = row

    ordered = [by_id[i] for i in ids if i in by_id]
    if not ordered:
        raise HTTPException(status_code=404, detail="No matching screenshots")

    from app.services.audit import write_audit

    await write_audit(
        db,
        organization_id=admin.organization_id,
        actor_user_id=admin.user.id,
        action="screenshot.export_zip",
        resource_type="screenshot_record",
        resource_id=None,
        details={"count": len(ordered)},
    )

    used_names: set[str] = set()
    entries: list[tuple[str, Path]] = []
    for row in ordered:
        try:
            path = resolve_screenshot_path(row.object_key)
        except FileNotFoundError:
            continue
        entries.append((_export_member_name(row, used_names), path))

    if not entries:
        raise HTTPException(status_code=404, detail="Screenshot files missing on disk")

    raw_name = (body.filename or "cu-screenshots.zip").strip() or "cu-screenshots.zip"
    if not raw_name.lower().endswith(".zip"):
        raw_name += ".zip"
    # Prevent header injection
    safe_name = "".join(c for c in raw_name if c.isalnum() or c in "._-")[:180] or "cu-screenshots.zip"

    return StreamingResponse(
        iter_store_zip(entries),
        media_type="application/zip",
        headers={
            "Content-Disposition": f'attachment; filename="{safe_name}"',
            "Cache-Control": "no-store",
            "X-Export-Count": str(len(entries)),
        },
    )


@router.get("/screenshots/{screenshot_id}/image")
async def get_screenshot_image(
    screenshot_id: UUID,
    admin: AdminContext = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> FileResponse:
    result = await db.execute(
        select(ScreenshotRecord).where(
            ScreenshotRecord.id == screenshot_id,
            ScreenshotRecord.organization_id == admin.organization_id,
        )
    )
    row = result.scalar_one_or_none()
    if row is None:
        raise HTTPException(status_code=404, detail="Not found")
    from app.services.audit import write_audit

    await write_audit(
        db,
        organization_id=admin.organization_id,
        actor_user_id=admin.user.id,
        action="screenshot.view",
        resource_type="screenshot_record",
        resource_id=str(row.id),
        details={"device_id": str(row.device_id), "is_mock": row.is_mock},
    )
    try:
        path = resolve_screenshot_path(row.object_key)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail="File missing") from exc
    return FileResponse(path, media_type=row.content_type)


@router.post("/activity/events")
async def post_activity_events(
    events: list[ActivityEventIn],
    device_ctx: DeviceContext = Depends(get_current_device),
    db: AsyncSession = Depends(get_db),
) -> dict:
    device = device_ctx.device
    if device.monitoring_authorization != "authorized":
        raise HTTPException(status_code=403, detail="Monitoring not authorized")
    for event in events:
        db.add(
            ActivityEvent(
                organization_id=device.organization_id,
                device_id=device.id,
                event_type=event.event_type,
                payload=event.payload,
                occurred_at=event.occurred_at or datetime.now(UTC),
            )
        )
    await db.commit()
    return {"accepted": len(events)}


@router.get("/activity/stats", response_model=ActivityStatsOut)
async def activity_stats(
    device_id: UUID | None = None,
    admin: AdminContext = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> ActivityStatsOut:
    stmt = select(ActivityEvent).where(ActivityEvent.organization_id == admin.organization_id)
    if device_id:
        stmt = stmt.where(ActivityEvent.device_id == device_id)
    rows = (await db.execute(stmt)).scalars().all()
    active = idle = keys = 0
    times: list[datetime] = []
    for r in rows:
        times.append(r.occurred_at)
        payload = r.payload or {}
        active += int(payload.get("active_seconds", 0))
        idle += int(payload.get("idle_seconds", 0))
        keys += int(payload.get("keystroke_count", 0))
        if r.event_type == "keystroke_stats":
            keys += int(payload.get("count", 0))
    return ActivityStatsOut(
        device_id=str(device_id) if device_id else None,
        active_seconds=active,
        idle_seconds=idle,
        keystroke_count=keys,
        event_count=len(rows),
        from_ts=min(times) if times else None,
        to_ts=max(times) if times else None,
    )


async def _refresh_offline_alerts(db: AsyncSession, organization_id: UUID) -> None:
    """Open one alert when an authorized device stops heartbeating, and close it when it returns."""
    settings = get_settings()
    threshold = datetime.now(UTC) - timedelta(seconds=settings.online_threshold_seconds)
    devices = (
        await db.execute(
            select(Device).where(
                Device.organization_id == organization_id,
                Device.is_hidden.is_(False),
            )
        )
    ).scalars().all()
    open_rows = (
        await db.execute(
            select(Alert).where(
                Alert.organization_id == organization_id,
                Alert.is_resolved.is_(False),
                Alert.title == "Device offline",
            )
        )
    ).scalars().all()
    open_by_device = {row.device_id: row for row in open_rows}
    now = datetime.now(UTC)
    for device in devices:
        last = _aware(device.last_seen_at)
        offline = last is None or last < threshold
        existing = open_by_device.get(device.id)
        if offline and device.monitoring_authorization == "authorized" and last is not None and existing is None:
            db.add(
                Alert(
                    organization_id=organization_id,
                    device_id=device.id,
                    severity="warning",
                    title="Device offline",
                    message=f"{device.name} has not checked in since {last.isoformat()}.",
                )
            )
        elif not offline and existing is not None:
            existing.is_resolved = True
            existing.resolved_at = now
    await db.commit()


@router.get("/alerts", response_model=list[AlertOut])
async def list_alerts(
    admin: AdminContext = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> list[AlertOut]:
    await _refresh_offline_alerts(db, admin.organization_id)
    rows = (
        await db.execute(
            select(Alert, Device.name)
            .outerjoin(Device, Device.id == Alert.device_id)
            .where(Alert.organization_id == admin.organization_id)
            .order_by(Alert.created_at.desc())
            .limit(200)
        )
    ).all()
    return [
        AlertOut(
            id=str(alert.id),
            device_id=str(alert.device_id) if alert.device_id else None,
            device_name=device_name,
            severity=alert.severity,
            title=alert.title,
            message=alert.message,
            is_resolved=alert.is_resolved,
            created_at=alert.created_at,
        )
        for alert, device_name in rows
    ]


@router.post("/alerts/{alert_id}/resolve", response_model=AlertOut)
async def resolve_alert(
    alert_id: UUID,
    admin: AdminContext = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> AlertOut:
    row = (
        await db.execute(
            select(Alert).where(
                Alert.id == alert_id,
                Alert.organization_id == admin.organization_id,
            )
        )
    ).scalar_one_or_none()
    if row is None:
        raise HTTPException(status_code=404, detail="Alert not found")
    row.is_resolved = True
    row.resolved_at = datetime.now(UTC)
    await db.commit()
    await db.refresh(row)
    device_name = None
    if row.device_id is not None:
        device_name = (
            await db.execute(select(Device.name).where(Device.id == row.device_id))
        ).scalar_one_or_none()
    return AlertOut(
        id=str(row.id),
        device_id=str(row.device_id) if row.device_id else None,
        device_name=device_name,
        severity=row.severity,
        title=row.title,
        message=row.message,
        is_resolved=row.is_resolved,
        created_at=row.created_at,
    )
