"""tests/fixtures/liveLane/admission_requests.json and admission_answers.json, from the real
routes/internal_seller_admission.py live-admission (see live_lane_fixture_lib.py for how to run it).

REAL: the route, its switch, its body schema, the error middleware, services/seller_admission/agent_admission (the key
rules, the live checks, the decision, report and on). STUBBED: the Postgres store behind it. Its reads are given; every
WRITE raises, so an answer recorded here is one that wrote nothing.
"""

from __future__ import annotations

import os
from contextlib import asynccontextmanager
from typing import Any, Dict, List, Optional

import live_lane_fixture_lib as lib

ROOT = lib.worktree()
os.environ["SELLER_ADMISSION_AGENT"] = "report"

from routes import internal_seller_admission as route  # noqa: E402
from services.seller_admission import agent_admission as aa  # noqa: E402

FILES = ["routes/internal_seller_admission.py", "services/seller_admission/agent_admission.py",
         "services/seller_admission/brand_key.py", "services/seller_admission/domain.py"]
PATH = route.LIVE_PATH
READ_AT = "2027-01-15T08:00:00.000Z"


class Store:
    may = aa.MayShow(False, "unverified", "no_served_tier")
    standing_value = aa.Standing(quarantined=False, test_merchant=False)
    fail: Optional[str] = None

    async def attested(self) -> None:
        if self.fail:
            raise aa.NoDecision(self.fail)

    async def database_keys_disagree(self, _host, _brand, _key) -> bool:
        return False

    async def standing(self, _host, _key) -> Any:
        return self.standing_value

    async def admission_mode(self) -> str:
        return "report"  # migration 303's setting that PERMITS agent writes

    async def may_show(self, _key) -> Any:
        return self.may

    @asynccontextmanager
    async def agent_transaction(self):
        yield

    async def live_row_for_update(self, _key) -> None:
        return None

    async def _never(self, *_a, **_k):
        raise AssertionError("a write")

    insert_admitted = insert_held = expire = hold = set_full = withdraw = _never


store = Store()
aa.default_store = lambda: store
app = lib.client_app(route.router)


def facts(**over: Any) -> Dict[str, Any]:
    return {"store_answered": True, "currency": "USD", "brand_listed": None, "brand_in_stock": True, "read_at": READ_AT, **over}


def body(host: str = "zq-alpha.invalid", **over: Any) -> Dict[str, Any]:
    return {"request_id": "req-1", "market": "US", "seller_host": host, "brand": "Zqbrand", "door_facts": facts(), **over}


# The three store calls as part 1 sends them: each requires report (require_mode).
REQUESTS = [
    ("store alpha (one key)", body(require_mode="report")),
    ("store beta, the link's key", body("zq-beta.invalid", require_mode="report")),
    ("store beta, the seller.domain's key", body("zq-beta.myshopify.com", require_mode="report")),
    ("no currency", body(door_facts=facts(currency=None))),
    ("stock not said", body(door_facts=facts(brand_in_stock=None))),
    ("store alpha, no mode required", body()),
    ("refused: an empty body", {}),
    ("refused: no brand", body(brand="")),
    ("refused: a fact missing", body(door_facts={k: v for k, v in facts().items() if k != "brand_listed"})),
    ("refused: an extra fact", body(door_facts=facts(price=25))),
    ("refused: a read time with no zone", body(door_facts=facts(read_at="2027-01-15T08:00:00"))),
    ("refused: a required mode that is not report", body(require_mode="on")),
    ("refused: a required mode of null", body(require_mode=None)),
]


def request_cases() -> List[Dict[str, Any]]:
    out = []
    for name, sent in REQUESTS:
        answer = lib.post(app, PATH, sent)
        assert (answer["status"] == 400) == name.startswith("refused"), (name, answer)
        out.append({"name": name, "request": sent, "status": answer["status"]})
    return out


def answer_cases() -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    none_served = aa.MayShow(False, "unverified", "no_served_tier")
    served = aa.MayShow(True, "verified_retailer", "served_tier", 1, "person")

    def add(name: str, *, mode: str = "report", may: Any = none_served, sent: Optional[Dict[str, Any]] = None,
            fail: Optional[str] = None, standing: Any = Store.standing_value) -> None:
        os.environ["SELLER_ADMISSION_AGENT"] = mode
        store.may, store.fail, store.standing_value = may, fail, standing
        sent = sent if sent is not None else body()
        out.append({"name": name, "request": sent, **lib.post(app, PATH, sent)})

    add("report: nothing known of the seller")
    add("report: a served tier covers it", may=served)
    for reason in ("excluded", "held", "withdrawn"):
        add(f"report: {reason}", may=aa.MayShow(False, "excluded" if reason == "excluded" else "unverified", reason))
    add("report: another currency", sent=body(door_facts=facts(currency="SGD")))
    add("report: out of stock", sent=body(door_facts=facts(brand_in_stock=False)))
    add("report: quarantined", standing=aa.Standing(quarantined=True, test_merchant=False))
    add("report: an international domain", sent=body("xn--zq-shop.invalid"))
    add("report: nothing can be decided", fail="record_unattested:x")
    add("off", mode="off")
    add("a body it refuses", sent=body(brand=""))
    # `on`, the mode part 1 must never meet. The live checks of a read that made no brand search are never all passed,
    # so nothing is written even there (every write above raises).
    add("on: nothing known of the seller, brand_listed not read", mode="on")
    add("on: a served tier covers it, brand_listed not read", mode="on", may=served)
    # require_mode: what part 1 sends. Answered in report; refused 409 in any other mode, before the body is used.
    add("report: report required", sent=body(require_mode="report"))
    add("on: report required is refused", mode="on", sent=body(require_mode="report"))
    add("off: report required", mode="off", sent=body(require_mode="report"))
    os.environ["SELLER_ADMISSION_AGENT"] = "report"
    return out


def mode_cases() -> List[Dict[str, Any]]:
    """GET /internal/sellers/v1/mode: the mode and the live-check fail action, read before the admission stage."""
    out: List[Dict[str, Any]] = []
    for mode in ("report", "on", "off"):
        os.environ["SELLER_ADMISSION_AGENT"] = mode
        out.append({"name": f"mode {mode}", **lib.get(app, route.MODE_PATH)})
    os.environ["SELLER_ADMISSION_AGENT"] = "report"
    return out


if __name__ == "__main__":
    source = lib.source_of(ROOT, FILES)
    lib.write("admission_requests.json", about="What the real live-admission accepts (200) and refuses (400).",
              script="live_lane_admission_fixtures.py", source=source, cases=request_cases())
    lib.write("admission_answers.json", about="What the real live-admission answers, its store's reads given and every write refused.",
              script="live_lane_admission_fixtures.py", source=source, cases=answer_cases())
    lib.write("admission_mode_answers.json", about="What the real admission mode read answers, in each mode.",
              script="live_lane_admission_fixtures.py", source=source, cases=mode_cases())
