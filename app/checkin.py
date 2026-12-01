"""Unload check-in ("点收") domain logic.

After a plan is confirmed, the two people unloading the kiln split up: one
takes the lower layer, one the upper layer.  Each piece actually taken is
registered per firing, and the reports are persisted so a page refresh still
shows the accounted result.

Rules implemented here:

* A report is identified by a client-generated ``report_id``; re-sending the
  same report (offline retry) is stored exactly once.
* If one piece is reported on *both* layers and no layer has been confirmed
  yet, it is ``pending_review`` (待核对) until a kiln worker confirms the
  actual layer.
* After a resolution, re-sending already-accounted reports never moves the
  piece back to ``pending_review``.  Reports that were already recorded and
  disagree with the confirmed layer are kept as a review item
  (``review_required``); they are also listed as "与排单层位不符".
* A firing is "点收齐全" only when every scheduled piece has an accounted
  record (a report or a confirmed layer) and there is no pending review.
"""
from __future__ import annotations

import json
import sqlite3
from typing import Any

LAYERS = ("lower", "upper")
LAYER_LABELS = {"lower": "下层", "upper": "上层"}


def is_layer(value: str | None) -> bool:
    return value in LAYERS


def _load_manual(conn: sqlite3.Connection, plan_id: int):
    reports: dict[tuple[int, int], list[dict[str, Any]]] = {}
    for row in conn.execute(
        "SELECT * FROM checkin_reports WHERE plan_id = ? ORDER BY id",
        (plan_id,),
    ):
        key = (row["firing_id"], row["piece_id"])
        reports.setdefault(key, []).append(
            {
                "report_id": row["report_id"],
                "layer": row["layer"],
                "operator": row["operator"],
                "reported_at": row["reported_at"],
                "received_at": row["created_at"],
            }
        )
    resolutions: dict[tuple[int, int], dict[str, Any]] = {}
    for row in conn.execute(
        "SELECT * FROM checkin_resolutions WHERE plan_id = ? ORDER BY id",
        (plan_id,),
    ):
        resolutions[(row["firing_id"], row["piece_id"])] = {
            "resolution_id": row["resolution_id"],
            "confirmed_layer": row["confirmed_layer"],
            "operator": row["operator"],
            "note": row["note"],
            "created_at": row["created_at"],
        }
    return reports, resolutions


def _derive_piece(
    piece: dict[str, Any],
    planned_layer: str,
    reports: list[dict[str, Any]],
    resolution: dict[str, Any] | None,
) -> dict[str, Any]:
    layers_reported = {r["layer"] for r in reports}
    if resolution is not None:
        effective = resolution["confirmed_layer"]
        pending_review = False
        review_required = any(r["layer"] != effective for r in reports)
    else:
        effective = next(iter(layers_reported)) if len(layers_reported) == 1 else None
        pending_review = len(layers_reported) > 1
        review_required = False
    accounted = bool(reports) or resolution is not None
    layer_mismatch = (
        (effective is not None and effective != planned_layer)
        or any(r["layer"] != planned_layer for r in reports)
    )
    return {
        "piece_id": piece["piece_id"],
        "piece_name": piece.get("piece_name") or piece.get("name"),
        "planned_layer": planned_layer,
        "accounted": accounted,
        "effective_layer": effective,
        "pending_review": pending_review,
        "review_required": review_required,
        "layer_mismatch": layer_mismatch,
        "layers_reported": sorted(layers_reported),
        "reports": reports,
        "resolution": resolution,
    }


def plan_checkin_status(conn: sqlite3.Connection, plan_row: sqlite3.Row) -> dict[str, Any]:
    """Derive the whole check-in view for one confirmed plan."""
    payload = json.loads(plan_row["payload"])
    reports_by_key, resolutions_by_key = _load_manual(conn, plan_row["id"])

    # Group scheduled pieces by the firing they were planned for.
    placed: dict[int, list[dict[str, Any]]] = {}
    for item in payload.get("scheduled", []):
        placed.setdefault(item["firing_id"], []).append(item)

    firing_views: list[dict[str, Any]] = []
    plan_unchecked: list[int] = []
    plan_mismatch: list[int] = []
    plan_pending: list[int] = []
    plan_review: list[int] = []
    all_pieces = 0
    all_accounted = 0
    all_complete = True

    for firing in payload.get("firings", []):
        firing_id = firing["firing_id"]
        pieces_view: list[dict[str, Any]] = []
        unchecked: list[int] = []
        mismatch: list[int] = []
        pending: list[int] = []
        review: list[int] = []
        for item in placed.get(firing_id, []):
            planned_layer = item["layer"]
            key = (firing_id, item["piece_id"])
            derived = _derive_piece(
                item,
                planned_layer,
                reports_by_key.get(key, []),
                resolutions_by_key.get(key),
            )
            pieces_view.append(derived)
            if not derived["accounted"]:
                unchecked.append(derived["piece_id"])
            if derived["layer_mismatch"]:
                mismatch.append(derived["piece_id"])
            if derived["pending_review"]:
                pending.append(derived["piece_id"])
            if derived["review_required"]:
                review.append(derived["piece_id"])

        total = len(pieces_view)
        accounted = sum(1 for p in pieces_view if p["accounted"])
        complete = total > 0 and accounted == total and not pending
        all_complete = all_complete and complete
        all_pieces += total
        all_accounted += accounted
        plan_unchecked += unchecked
        plan_mismatch += mismatch
        plan_pending += pending
        plan_review += review
        firing_views.append(
            {
                "firing_id": firing_id,
                "firing_seq": firing.get("firing_seq"),
                "unload_date": firing.get("unload_date"),
                "curve": firing.get("curve"),
                "glaze_group": firing.get("glaze_group"),
                "pieces": pieces_view,
                "summary": {
                    "pieces_total": total,
                    "pieces_accounted": accounted,
                    "unchecked": unchecked,
                    "layer_mismatch": mismatch,
                    "pending_review": pending,
                    "review_required": review,
                    "complete": complete,
                },
            }
        )

    return {
        "plan_id": plan_row["id"],
        "confirmed_at": plan_row["confirmed_at"],
        "firings": firing_views,
        "summary": {
            "pieces_total": all_pieces,
            "pieces_accounted": all_accounted,
            "unchecked": plan_unchecked,
            "layer_mismatch": plan_mismatch,
            "pending_review": plan_pending,
            "review_required": plan_review,
            "complete": all_complete and all_pieces > 0,
        },
    }


def confirmed_plan(conn: sqlite3.Connection, plan_id: int) -> sqlite3.Row | None:
    return conn.execute(
        "SELECT * FROM plans WHERE id = ? AND status = 'confirmed'", (plan_id,)
    ).fetchone()


def scheduled_entry(
    plan_row: sqlite3.Row, firing_id: int, piece_id: int
) -> dict[str, Any] | None:
    payload = json.loads(plan_row["payload"])
    for item in payload.get("scheduled", []):
        if item["firing_id"] == firing_id and item["piece_id"] == piece_id:
            return item
    return None


def all_confirmed_status(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT * FROM plans WHERE status = 'confirmed' ORDER BY id DESC"
    ).fetchall()
    return [plan_checkin_status(conn, row) for row in rows]
