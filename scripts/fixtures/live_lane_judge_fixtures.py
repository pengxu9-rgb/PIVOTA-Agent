"""tests/fixtures/liveLane/judge_requests.json and judge_answers.json, from the real routes/identity_request_judge.py
(see live_lane_fixture_lib.py for how to run it).

REAL: the route, its switch, its body schema, the error middleware, the runner, every rule and veto, and the request
builder that says what a model vendor would be sent. STUBBED: the two model calls (a given answer) and the platform
lookup (no record). Each result's elapsed_ms is written as 0: it differs on every run.
"""

from __future__ import annotations

import os
from typing import Any, Dict, List, Optional

import live_lane_fixture_lib as lib

ROOT = lib.worktree()
os.environ["IDENTITY_REQUEST_JUDGE"] = "shadow"
os.environ["IDENTITY_LANE_INTAKE"] = "on"

from routes import identity_request_judge as route  # noqa: E402
from services import identity_judge_gemini as jg  # noqa: E402
from services import identity_request_judge as rj  # noqa: E402

FILES = ["routes/identity_request_judge.py", "services/identity_request_judge.py", "services/identity_live_judge.py",
         "services/identity_judge_gemini.py", "services/identity_truth_set.py", "services/identity_rules_first.py"]
RULES_FIRST_ENV = "IDENTITY_REQUEST_JUDGE_RULES_FIRST"
PATH = route.PATH


async def no_records(_ids: Any, **_kw: Any) -> Dict[str, str]:
    return {}


rj.lookup_stored_platforms = no_records
app = lib.client_app(route.router)

ANCHOR = {"source": "pivota_catalog", "host": "zq-anchor.invalid", "url": "https://zq-anchor.invalid/products/hydra-serum",
          "title": "Zqbrand Hydra Serum 30 ml", "variant_title": "30 ml", "brand": "Zqbrand", "price": 25, "currency": "USD",
          "image_url": "https://zq-anchor.invalid/cdn/shop/files/a.jpg", "gtin": None, "product_id": "7000", "variant_id": "111"}


def listed(host: str, product: str, variant: str, size: str, price: int) -> Dict[str, Any]:
    return {"source": "shopify_door", "host": host, "url": f"https://{host}/products/hydra-serum?variant={variant}",
            "title": f"Zqbrand Hydra Serum {size}", "variant_title": size, "brand": "Zqbrand", "price": price, "currency": "USD",
            "image_url": f"https://{host}/cdn/shop/files/a.jpg", "gtin": None, "product_id": product, "variant_id": variant}


# A partner's own line, as the gateway's five-stage shadow sends it: its brand, title and variant title, no link
# (owner 2026-12-02: "Partner's three fields"). The brand is the doors' own; the title and the variant are the partner's.
PARTNER = {"source": "partner_input", "title": "Zqpartnerline Glow Serum", "brand": "Zqbrand", "variant_title": "Zqpartnershade"}

A1 = listed("zq-alpha.invalid", "7001", "1001", "30 ml", 24)
A2 = listed("zq-alpha.invalid", "7001", "1002", "50 ml", 39)
B1 = listed("zq-beta.invalid", "7002", "2001", "30 ml", 26)
# A Shopify store's UCP product names no brand (staging read, 2026-12-08): the gateway sends it with brand null, never
# the anchor's (owner 2026-12-08: "(d) Judge decides").
A1_NO_BRAND = {**A1, "brand": None}
# A conflict word in one title only ("refill") ends the pair before any model call: veto:conflict:refill, a reason
# with two colons (staging pass 3, 2026-12-08: 64 such reasons were counted as "other").
A1_REFILL = {**A1, "title": "Zqbrand Hydra Serum Refill 30 ml"}
# A partner title past the backend's 300-character cap: the model reads it cut, so the pair carries
# partner_text_truncated.
PARTNER_LONG = {**PARTNER, "title": ("Zqpartnerline Glow Serum " + "with zqextract " * 24).strip()}
# RULES FIRST (services/identity_rules_first.py): a door candidate on the brand's OWN domain (its label is the brand),
# naming no brand field but the brand in its title, with the anchor's every field: the rules settle it with no model
# call. A1_NO_BRAND (zq-alpha.invalid, not the brand's domain) stays unclear.
OWN_NO_BRAND = {**listed("zqbrand.invalid", "7003", "3001", "30 ml", 25), "brand": None}


def body(candidates: Optional[List[Dict[str, Any]]] = None, **over: Any) -> Dict[str, Any]:
    return {"request_id": "req-1", "market": "US", "deadline_ms": 2500, "anchor": ANCHOR,
            "candidates": [A1, A2, B1] if candidates is None else candidates, **over}


REQUESTS = [
    ("one run (two stores)", body()),
    ("eight candidates", body([A1] * 8)),
    ("refused: an empty body (the preflight)", {}),
    ("refused: nine candidates", body([A1] * 9)),
    ("refused: a candidate with no url", body([{**A1, "url": None}])),
    ("refused: a candidate with no title", body([{**A1, "title": None}])),
    ("refused: an anchor with no url", body(anchor={**ANCHOR, "url": None})),
    ("refused: an anchor with no host", body(anchor={**ANCHOR, "host": None})),
    ("refused: an unknown member", body([{**A1, "in_stock": True}])),
    ("a partner line (its three fields, no link)", body(anchor=PARTNER)),
    ("refused: a partner line with an unknown member", body(anchor={**PARTNER, "in_stock": True})),
    ("refused: a stored anchor with no url, even beside a partner line", body(anchor={**ANCHOR, "url": None, "source": "pivota_catalog"})),
    ("a door candidate that names no brand (brand null)", body([A1_NO_BRAND, B1])),
    ("a door candidate that names no brand, beside a partner line", body([A1_NO_BRAND], anchor=PARTNER)),
]


class Agent:
    def __init__(self, answer: Optional[Dict[str, Any]], error: Optional[Exception] = None):
        self.answer, self.error, self.views = answer, error, []

    async def __call__(self, view, *, deadline, on_post=lambda: None):
        self.views.append(view)
        on_post()
        if self.error:
            raise self.error
        return self.answer


def same(**fields: str) -> Dict[str, Any]:
    return {"same": True, "fields": {"brand": "agree", "line": "agree", "size": "agree", "shade": "not_applicable",
                                     "form": "agree", **fields}, "cites": ["a.title", "b.title"]}


def run(sent: Dict[str, Any], matcher: Agent, sceptic: Agent) -> Dict[str, Any]:
    route._make_judge = lambda: rj.RequestJudge(matcher, sceptic, matcher_model="gemini-test-m", sceptic_model="gemini-test-s")
    rj._reset_call_budget()
    answer = lib.post(app, PATH, sent)
    for r in answer["body"].get("results") or []:
        r["elapsed_ms"] = 0
    return answer


def request_cases() -> List[Dict[str, Any]]:
    out = []
    for name, sent in REQUESTS:
        answer = run(sent, Agent(same()), Agent(same()))
        assert (answer["status"] == 400) == name.startswith("refused"), (name, answer)
        out.append({"name": name, "request": sent, "status": answer["status"]})
    return out


def answer_cases() -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []

    def add(name: str, *, mode: str = "shadow", matcher: Optional[Agent] = None, sceptic: Optional[Agent] = None,
            sent: Optional[Dict[str, Any]] = None, rules_first: Optional[str] = None) -> None:
        os.environ["IDENTITY_REQUEST_JUDGE"] = mode
        if rules_first is None:
            os.environ.pop(RULES_FIRST_ENV, None)
        else:
            os.environ[RULES_FIRST_ENV] = rules_first
        sent = body() if sent is None else sent
        out.append({"name": name, "request": sent, **run(sent, matcher or Agent(same()), sceptic or Agent(same()))})

    add("both agents say same; one pair vetoed on its size")
    add("the sceptic says different", sceptic=Agent({**same(), "same": False}))
    add("the matcher reads the line as different", matcher=Agent(same(line="differ")))
    add("an agent error", matcher=Agent(None, RuntimeError("x")))
    add("no time left", sent=body(deadline_ms=1))
    add("on is held as shadow", mode="on")
    add("the preflight in shadow", sent={})
    add("the preflight, off", mode="off", sent={})
    add("off", mode="off")
    add("a partner line: its three fields, no link", sent=body(anchor=PARTNER))
    add("a door candidate that names no brand: both agents say same", sent=body([A1_NO_BRAND]))
    add("a door candidate that names no brand, a partner line: both agents say same", sent=body([A1_NO_BRAND], anchor=PARTNER))
    add("a door candidate whose title says refill: vetoed on the conflict word", sent=body([A1_REFILL, B1]))
    add("a partner line whose title passes the cap: both agents say same", sent=body([B1], anchor=PARTNER_LONG))
    add("rules first only: the brand's own domain settles, the other is unclear, no model call",
        sent=body([OWN_NO_BRAND, A1_NO_BRAND]), rules_first="only", matcher=Agent(None, AssertionError("no model call")),
        sceptic=Agent(None, AssertionError("no model call")))
    add("rules first shadow: every pair still goes to the agents, the sceptic says different",
        sent=body([OWN_NO_BRAND, A1_NO_BRAND]), rules_first="shadow", sceptic=Agent({**same(), "same": False}))
    os.environ.pop(RULES_FIRST_ENV, None)

    # WHAT A MODEL VENDOR IS SENT, by the real builder: each side's members and the link and image as they go.
    os.environ["IDENTITY_REQUEST_JUDGE"] = "shadow"
    matcher = Agent(same())
    run(body(), matcher, Agent(same()))
    views = [{side: {k: view[side][k] for k in sorted(view[side])} for side in ("a", "b")} for view in matcher.views]
    out.append({"name": "what the model vendor is sent", "views": views,
                "vendor_sides": [jg.vendor_sides(rj.model_view(v)) for v in matcher.views]})
    # ...and for a partner line: the model's anchor side is the three fields, nothing else.
    matcher = Agent(same())
    run(body(anchor=PARTNER), matcher, Agent(same()))
    views = [{side: {k: view[side][k] for k in sorted(view[side])} for side in ("a", "b")} for view in matcher.views]
    out.append({"name": "what the model vendor is sent for a partner line", "views": views,
                "vendor_sides": [jg.vendor_sides(rj.model_view(v)) for v in matcher.views]})
    return out


if __name__ == "__main__":
    source = lib.source_of(ROOT, FILES)
    lib.write("judge_requests.json", about="What the real judge accepts (200) and refuses (400).",
              script="live_lane_judge_fixtures.py", source=source, cases=request_cases())
    lib.write("judge_answers.json", about="What the real judge answers, its two model calls given.",
              script="live_lane_judge_fixtures.py", source=source, cases=answer_cases())
