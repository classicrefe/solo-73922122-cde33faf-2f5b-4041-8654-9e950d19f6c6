"""Check-in ("点收") tests: idempotent reports, pending review, resolutions."""
import pytest
from httpx import ASGITransport, AsyncClient

from app import db
from app.main import app


@pytest.fixture()
async def client(tmp_path, monkeypatch):
    path = str(tmp_path / "kiln.db")
    monkeypatch.setattr(db, "DB_PATH", path)
    db.init_db(path)
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as c:
        yield c


PIECE = {
    "name": "青瓷茶碗",
    "kiln_slots": 1,
    "weight_g": 300,
    "curve": "还原 9h",
    "glaze_group": "青釉组",
    "due_date": "2026-12-10",
}
FIRING = {
    "unload_date": "2026-12-05",
    "lower_slots": 2,
    "lower_load_g": 1000,
    "upper_slots": 2,
    "upper_load_g": 1000,
}


async def seed_confirmed_plan(c, pieces=("甲", "乙"), layers=None):
    """Create pieces + one firing, plan, and confirm it. Returns (plan_id, ids)."""
    rev = 0
    for name in pieces:
        r = await c.post("/api/pieces", json={**PIECE, "name": name, "expected_revision": rev})
        assert r.status_code == 200, r.text
        rev = r.json()["revision"]
    r = await c.post("/api/firings", json={**FIRING, "expected_revision": rev})
    assert r.status_code == 200, r.text
    rev = r.json()["revision"]
    draft = (await c.post("/api/plans", json={"expected_revision": rev})).json()
    plan_id = draft["plan_id"]
    confirm = await c.post(f"/api/plans/{plan_id}/confirm", json={"expected_revision": rev})
    assert confirm.status_code == 200, confirm.text
    payload = draft["plan"]
    ids = {
        "plan_id": plan_id,
        "firing_id": payload["firings"][0]["firing_id"],
        "firing_ids": [f["firing_id"] for f in payload["firings"]],
        "scheduled": {s["piece_name"]: {"piece_id": s["piece_id"], "layer": s["layer"],
                                       "firing_id": s["firing_id"]}
                      for s in payload["scheduled"]},
    }
    return ids


async def report(c, plan_id, firing_id, piece_id, layer, report_id=None, operator=None):
    report_id = report_id or f"rep-{firing_id}-{piece_id}-{layer}"
    return await c.post(
        f"/api/checkin/{plan_id}/reports",
        json={"reports": [{
            "report_id": report_id,
            "firing_id": firing_id,
            "piece_id": piece_id,
            "layer": layer,
            "operator": operator,
            "reported_at": "2026-12-05T09:00:00Z",
        }]},
    )


def piece_view(checkin, piece_id):
    for f in checkin["firings"]:
        for p in f["pieces"]:
            if p["piece_id"] == piece_id:
                return p
    raise AssertionError(piece_id)


async def test_reports_persist_and_survive_refresh(client):
    c = client
    ids = await seed_confirmed_plan(c)
    pid = ids["plan_id"]
    piece = ids["scheduled"]["甲"]
    r = await report(c, pid, piece["firing_id"], piece["piece_id"], piece["layer"])
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["inserted"]
    view = piece_view(body["checkin"], piece["piece_id"])
    assert view["accounted"] and view["effective_layer"] == piece["layer"]
    # A fresh GET (e.g. after page refresh) shows the same accounted result.
    fetched = (await c.get(f"/api/checkin/{pid}")).json()
    assert piece_view(fetched, piece["piece_id"])["accounted"] is True
    assert fetched["summary"]["pieces_accounted"] == 1
    assert fetched["summary"]["complete"] is False


async def test_duplicate_report_accounted_once(client):
    c = client
    ids = await seed_confirmed_plan(c)
    pid = ids["plan_id"]
    piece = ids["scheduled"]["甲"]
    first = await report(c, pid, piece["firing_id"], piece["piece_id"], piece["layer"], "same-id")
    again = await report(c, pid, piece["firing_id"], piece["piece_id"], piece["layer"], "same-id")
    assert first.json()["inserted"] == ["same-id"]
    assert again.json()["inserted"] == []
    assert again.json()["duplicates"] == ["same-id"]
    view = piece_view(again.json()["checkin"], piece["piece_id"])
    assert len(view["reports"]) == 1


async def test_same_piece_on_both_layers_goes_to_pending_review(client):
    c = client
    ids = await seed_confirmed_plan(c)
    pid = ids["plan_id"]
    piece = ids["scheduled"]["甲"]
    await report(c, pid, piece["firing_id"], piece["piece_id"], "lower", "r1")
    r = await report(c, pid, piece["firing_id"], piece["piece_id"], "upper", "r2")
    view = piece_view(r.json()["checkin"], piece["piece_id"])
    assert view["pending_review"] is True
    assert view["effective_layer"] is None
    status = r.json()["checkin"]
    assert piece["piece_id"] in status["summary"]["pending_review"]
    # Pending review always blocks "点收齐全", even when everything is accounted.
    assert status["summary"]["complete"] is False
    pending = (await c.get(f"/api/checkin/{pid}/pending")).json()
    assert piece["piece_id"] in pending["pending_review"]


async def test_resolution_clears_pending_and_resend_cannot_reopen_it(client):
    c = client
    ids = await seed_confirmed_plan(c)
    pid = ids["plan_id"]
    piece = ids["scheduled"]["甲"]
    await report(c, pid, piece["firing_id"], piece["piece_id"], "lower", "r1")
    await report(c, pid, piece["firing_id"], piece["piece_id"], "upper", "r2")
    resolve = await c.post(
        f"/api/checkin/{pid}/resolve",
        json={"firing_id": piece["firing_id"], "piece_id": piece["piece_id"],
              "layer": "lower", "resolution_id": "res-1", "operator": "窑工"},
    )
    assert resolve.status_code == 200, resolve.text
    view = piece_view(resolve.json()["checkin"], piece["piece_id"])
    assert view["pending_review"] is False
    assert view["effective_layer"] == "lower"
    assert view["review_required"] is True  # the upper report disagrees

    # Re-sending the already accounted upper report must not reopen review.
    re = await report(c, pid, piece["firing_id"], piece["piece_id"], "upper", "r2")
    assert re.status_code == 200
    view2 = piece_view(re.json()["checkin"], piece["piece_id"])
    assert view2["pending_review"] is False
    assert view2["effective_layer"] == "lower"


async def test_first_reports_that_disagree_with_resolution_stay_for_review(client):
    """Reports received before the resolution but on the other layer are kept
    flagged; the piece is not silently accepted."""
    c = client
    ids = await seed_confirmed_plan(c)
    pid = ids["plan_id"]
    piece = ids["scheduled"]["甲"]
    # Someone already reported "upper" (the planned layer) before the worker
    # confirms the real layer as "lower".
    await report(c, pid, piece["firing_id"], piece["piece_id"], "upper", "r1")
    resolve = await c.post(
        f"/api/checkin/{pid}/resolve",
        json={"firing_id": piece["firing_id"], "piece_id": piece["piece_id"],
              "layer": "lower", "resolution_id": "res-1"},
    )
    view = piece_view(resolve.json()["checkin"], piece["piece_id"])
    assert view["effective_layer"] == "lower"
    assert view["review_required"] is True
    assert view["layer_mismatch"] is True
    assert piece["piece_id"] in resolve.json()["checkin"]["summary"]["review_required"]


async def test_layer_mismatch_is_reported_but_complete_when_all_accounted(client):
    c = client
    ids = await seed_confirmed_plan(c)
    pid = ids["plan_id"]
    a = ids["scheduled"]["甲"]
    b = ids["scheduled"]["乙"]
    # 甲 is planned lower but reported upper (no resolution needed: single layer).
    for name, piece in (("甲", a), ("乙", b)):
        layer = "upper" if name == "甲" else piece["layer"]
        await report(c, pid, piece["firing_id"], piece["piece_id"], layer, f"r-{name}")
    status = (await c.get(f"/api/checkin/{pid}")).json()
    assert status["summary"]["pieces_accounted"] == 2
    assert a["piece_id"] in status["summary"]["layer_mismatch"]
    assert b["piece_id"] not in status["summary"]["layer_mismatch"]
    # Mismatch alone does not block completeness.
    assert status["summary"]["complete"] is True


async def test_unchecked_blocks_completion(client):
    c = client
    ids = await seed_confirmed_plan(c)
    pid = ids["plan_id"]
    a = ids["scheduled"]["甲"]
    await report(c, pid, a["firing_id"], a["piece_id"], a["layer"], "r-a")
    status = (await c.get(f"/api/checkin/{pid}")).json()
    assert ids["scheduled"]["乙"]["piece_id"] in status["summary"]["unchecked"]
    assert status["summary"]["complete"] is False


async def test_complete_only_when_all_accounted_without_pending(client):
    c = client
    ids = await seed_confirmed_plan(c)
    pid = ids["plan_id"]
    for name, piece in ids["scheduled"].items():
        await report(c, pid, piece["firing_id"], piece["piece_id"], piece["layer"], f"r-{name}")
    status = (await c.get(f"/api/checkin/{pid}")).json()
    assert status["summary"]["pieces_accounted"] == 2
    assert status["summary"]["complete"] is True
    for f in status["firings"]:
        assert f["summary"]["complete"] is True


async def test_bad_report_rejected_individually_rest_stored(client):
    c = client
    ids = await seed_confirmed_plan(c)
    pid = ids["plan_id"]
    a = ids["scheduled"]["甲"]
    r = await c.post(
        f"/api/checkin/{pid}/reports",
        json={"reports": [
            {"report_id": "ok", "firing_id": a["firing_id"], "piece_id": a["piece_id"],
             "layer": a["layer"]},
            {"report_id": "bad", "firing_id": a["firing_id"], "piece_id": 9999,
             "layer": "lower"},
        ]},
    )
    assert r.status_code == 200, r.text
    assert r.json()["inserted"] == ["ok"]
    assert r.json()["rejected"][0]["report_id"] == "bad"


async def test_reports_require_confirmed_plan(client):
    c = client
    r = await c.post("/api/checkin/999/reports", json={"reports": [
        {"report_id": "x", "firing_id": 1, "piece_id": 1, "layer": "lower"}]})
    assert r.status_code == 404
    assert r.json()["code"] == "plan_missing"


async def test_resolution_requires_existing_report(client):
    c = client
    ids = await seed_confirmed_plan(c)
    pid = ids["plan_id"]
    a = ids["scheduled"]["甲"]
    r = await c.post(
        f"/api/checkin/{pid}/resolve",
        json={"firing_id": a["firing_id"], "piece_id": a["piece_id"], "layer": "upper"},
    )
    assert r.status_code == 409
    assert r.json()["code"] == "no_reports"


async def test_resolution_retry_idempotent_and_cannot_flip(client):
    c = client
    ids = await seed_confirmed_plan(c)
    pid = ids["plan_id"]
    a = ids["scheduled"]["甲"]
    await report(c, pid, a["firing_id"], a["piece_id"], "lower", "r1")
    await report(c, pid, a["firing_id"], a["piece_id"], "upper", "r2")
    first = await c.post(
        f"/api/checkin/{pid}/resolve",
        json={"firing_id": a["firing_id"], "piece_id": a["piece_id"],
              "layer": "lower", "resolution_id": "res-1"},
    )
    assert first.status_code == 200
    retry = await c.post(
        f"/api/checkin/{pid}/resolve",
        json={"firing_id": a["firing_id"], "piece_id": a["piece_id"],
              "layer": "lower", "resolution_id": "res-1"},
    )
    assert retry.status_code == 200
    assert retry.json()["duplicate"] is True
    flip = await c.post(
        f"/api/checkin/{pid}/resolve",
        json={"firing_id": a["firing_id"], "piece_id": a["piece_id"], "layer": "upper"},
    )
    assert flip.status_code == 409
    assert flip.json()["code"] == "layer_already_resolved"


async def test_checkin_overview_lists_confirmed_plans(client):
    c = client
    ids = await seed_confirmed_plan(c)
    overview = (await c.get("/api/checkin")).json()
    assert len(overview["plans"]) == 1
    assert overview["plans"][0]["plan_id"] == ids["plan_id"]
    assert overview["summary"]["confirmed_plans"] == 1
    assert overview["summary"]["complete_plans"] == 0
