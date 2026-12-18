"""Persisted OpenRouter / LLM API usage, per UTC day and feature."""

from __future__ import annotations

import sqlite3
import time
from datetime import datetime, timedelta, timezone

import httpx
from sqlalchemy import select

from app import runtime_config
from app.config import settings
from app.database import async_session
from app.models import AiUsageLedger

FEATURES = (
    "captions",
    "summaries",
    "ask",
    "comments",
    "tagging",
    "video_labels",
    "other",
)

# Short in-memory cache for OpenRouter `/key` credit info so visiting Settings
# repeatedly is instant without hammering OpenRouter.
_CREDIT_TTL = 300.0
_credit_cache: tuple[float, str, dict | None] | None = None


def usage_day(now: datetime | None = None) -> str:
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    return now.astimezone(timezone.utc).date().isoformat()


def _normalize_feature(feature: str | None) -> str:
    return feature if feature in FEATURES else "other"


def _extract_usage(u: dict | None) -> tuple[int, int, int, float]:
    u = u or {}
    prompt = max(0, int(u.get("prompt_tokens") or 0))
    completion = max(0, int(u.get("completion_tokens") or 0))
    total = max(0, int(u.get("total_tokens") or (prompt + completion)))
    raw_cost = u.get("cost")
    try:
        cost = max(0.0, float(raw_cost)) if raw_cost is not None else 0.0
    except (TypeError, ValueError):
        cost = 0.0
    return prompt, completion, total, cost


def record_sync(feature: str, usage: dict | None = None) -> None:
    """Persist one completed LLM call from a worker thread (best-effort)."""
    feat = _normalize_feature(feature)
    day = usage_day()
    prompt, completion, total, cost = _extract_usage(usage)
    now_iso = datetime.utcnow().isoformat(sep=" ")
    try:
        con = sqlite3.connect(settings.db_path, timeout=5)
        try:
            con.execute(
                """
                INSERT INTO ai_usage_ledger
                    (usage_day, feature, calls, prompt_tokens, completion_tokens, total_tokens, cost_usd, updated_at)
                VALUES (?, ?, 1, ?, ?, ?, ?, ?)
                ON CONFLICT(usage_day, feature) DO UPDATE SET
                    calls = calls + 1,
                    prompt_tokens = prompt_tokens + excluded.prompt_tokens,
                    completion_tokens = completion_tokens + excluded.completion_tokens,
                    total_tokens = total_tokens + excluded.total_tokens,
                    cost_usd = cost_usd + excluded.cost_usd,
                    updated_at = excluded.updated_at
                """,
                (day, feat, prompt, completion, total, cost, now_iso),
            )
            con.commit()
        finally:
            con.close()
    except Exception:
        pass


async def record(feature: str, usage: dict | None = None) -> None:
    """Persist one completed LLM call asynchronously (best-effort)."""
    feat = _normalize_feature(feature)
    day = usage_day()
    prompt, completion, total, cost = _extract_usage(usage)
    try:
        async with async_session() as session:
            row = (await session.execute(
                select(AiUsageLedger).where(
                    AiUsageLedger.usage_day == day,
                    AiUsageLedger.feature == feat,
                )
            )).scalar_one_or_none()
            if row is None:
                row = AiUsageLedger(
                    usage_day=day,
                    feature=feat,
                    calls=0,
                    prompt_tokens=0,
                    completion_tokens=0,
                    total_tokens=0,
                    cost_usd=0.0,
                )
                session.add(row)
            row.calls = (row.calls or 0) + 1
            row.prompt_tokens = (row.prompt_tokens or 0) + prompt
            row.completion_tokens = (row.completion_tokens or 0) + completion
            row.total_tokens = (row.total_tokens or 0) + total
            row.cost_usd = (row.cost_usd or 0.0) + cost
            await session.commit()
    except Exception:
        pass


def ai_source() -> str:
    """Where AI calls go: 'own', 'shared', or 'none'."""
    if runtime_config.openrouter_api_key():
        return "own"
    from app import sync
    cfg = sync.configured()
    standing = sync.status.ai
    if cfg and (standing is None or standing.get("allowed")):
        return "shared"
    return "none"


async def _openrouter_credit(force: bool = False) -> dict | None:
    """Fetch OpenRouter key usage/limit (cached 5 min). Never leaks the key."""
    global _credit_cache
    key = runtime_config.openrouter_api_key()
    if not key:
        return None
    now = time.monotonic()
    if (
        not force
        and _credit_cache is not None
        and _credit_cache[1] == key
        and now - _credit_cache[0] < _CREDIT_TTL
    ):
        return _credit_cache[2]
    result = None
    try:
        async with httpx.AsyncClient(timeout=4.0) as client:
            r = await client.get(
                f"{settings.openrouter_base_url}/key",
                headers={"Authorization": f"Bearer {key}"},
            )
        if r.status_code == 200:
            data = (r.json() or {}).get("data") or {}
            usage_val = data.get("usage")
            limit_val = data.get("limit")
            result = {
                "usage_usd": round(float(usage_val), 4) if usage_val is not None else None,
                "limit_usd": round(float(limit_val), 4) if limit_val is not None else None,
                "usage_daily_usd": (
                    round(float(data["usage_daily"]), 4)
                    if data.get("usage_daily") is not None else None
                ),
            }
    except Exception:
        result = None
    _credit_cache = (now, key, result)
    return result


def _format_breakdown(rows: list[dict]) -> list[dict]:
    total_tokens = sum(r["total_tokens"] for r in rows)
    total_calls = sum(r["calls"] for r in rows)
    use_tokens = total_tokens > 0
    denom = total_tokens if use_tokens else total_calls
    if denom <= 0:
        return []
    out = [
        {
            "feature": r["feature"],
            "calls": r["calls"],
            "prompt_tokens": r["prompt_tokens"],
            "completion_tokens": r["completion_tokens"],
            "total_tokens": r["total_tokens"],
            "cost_usd": round(r["cost_usd"], 6),
            "percent": round(((r["total_tokens"] if use_tokens else r["calls"]) / denom) * 100, 1),
        }
        for r in rows
        if r["calls"] > 0 or r["total_tokens"] > 0
    ]
    out.sort(key=lambda x: (-(x["total_tokens"] if use_tokens else x["calls"]), -x["calls"], x["feature"]))
    return out


async def summary(days: int = 7, *, refresh_credit: bool = False) -> dict:
    """Today's and recent days' AI usage with per-feature breakdown."""
    from app import sync

    now = datetime.now(timezone.utc)
    today_date = now.date()
    day_keys = [
        (today_date - timedelta(days=offset)).isoformat()
        for offset in range(days - 1, -1, -1)
    ]
    today_key = day_keys[-1]

    async with async_session() as session:
        rows = (await session.execute(
            select(AiUsageLedger).where(AiUsageLedger.usage_day.in_(day_keys))
        )).scalars().all()

    today_by_feat: dict[str, dict] = {}
    agg_by_feat: dict[str, dict] = {}
    day_totals = {d: {"day": d, "calls": 0, "total_tokens": 0, "cost_usd": 0.0} for d in day_keys}

    for r in rows:
        bucket = day_totals.get(r.usage_day)
        if bucket is not None:
            bucket["calls"] += r.calls or 0
            bucket["total_tokens"] += r.total_tokens or 0
            bucket["cost_usd"] = round(bucket["cost_usd"] + float(r.cost_usd or 0.0), 6)

        for target in ((today_by_feat, agg_by_feat) if r.usage_day == today_key else (agg_by_feat,)):
            cur = target.setdefault(
                r.feature,
                {"feature": r.feature, "calls": 0, "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0, "cost_usd": 0.0},
            )
            cur["calls"] += r.calls or 0
            cur["prompt_tokens"] += r.prompt_tokens or 0
            cur["completion_tokens"] += r.completion_tokens or 0
            cur["total_tokens"] += r.total_tokens or 0
            cur["cost_usd"] += float(r.cost_usd or 0.0)

    def _totals(by_feat: dict[str, dict]) -> dict:
        vals = list(by_feat.values())
        return {
            "calls": sum(v["calls"] for v in vals),
            "prompt_tokens": sum(v["prompt_tokens"] for v in vals),
            "completion_tokens": sum(v["completion_tokens"] for v in vals),
            "total_tokens": sum(v["total_tokens"] for v in vals),
            "cost_usd": round(sum(v["cost_usd"] for v in vals), 6),
            "breakdown": _format_breakdown(vals),
        }

    src = ai_source()
    shared_info = None
    if src == "shared" and sync.status.ai:
        ai_st = sync.status.ai
        shared_info = {
            "spent_usd": round(float(ai_st.get("spent_usd") or 0.0), 4),
            "cap_usd": round(float(ai_st.get("cap_usd") or 0.0), 4),
            "allowed": bool(ai_st.get("allowed")),
        }

    credit = await _openrouter_credit(force=refresh_credit) if src == "own" else None

    return {
        "usage_day": today_key,
        "source": src,
        "shared": shared_info,
        "openrouter": credit,
        "today": _totals(today_by_feat),
        "last_7_days": {
            **_totals(agg_by_feat),
            "days": [day_totals[d] for d in day_keys],
        },
    }
