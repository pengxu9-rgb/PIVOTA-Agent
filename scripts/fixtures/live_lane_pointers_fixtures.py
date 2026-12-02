"""tests/fixtures/liveLane/pointers_requests.json and pointers_answers.json, from the real routes/identity_lane_intake.py
lane-pointers (see live_lane_fixture_lib.py for how to run it).

REAL: the route, its switch, its body schema, its domain and id rules, the error middleware, and read_lane's own
shaping. STUBBED: the two SELECT statements (rows are given), so no database is read.
"""

from __future__ import annotations

import os
from typing import Any, Dict, List

import live_lane_fixture_lib as lib

ROOT = lib.worktree()
os.environ["IDENTITY_LANE_INTAKE"] = "on"

from db import identity_lane_memberships as store  # noqa: E402
from routes import identity_lane_intake as route  # noqa: E402

FILES = ["routes/identity_lane_intake.py", "db/identity_lane_memberships.py", "services/seller_identity.py",
         "services/brand_claim_service.py", "jobs/merchant_protocol_profile_census.py"]
SIG = "sig_" + "ab" * 16
ANCHOR = {"product_key": SIG}
PATH = route.POINTERS_PATH


def key(domain: str, product: str, variant: str) -> Dict[str, str]:
    return {"seller_domain": domain, "store_product_id": product, "store_variant_id": variant}


A1, A2 = key("zq-alpha.invalid", "7001", "1001"), key("zq-alpha.invalid", "7001", "1002")
B1, B1P = key("zq-beta.invalid", "7002", "2001"), key("zq-beta.myshopify.com", "7002", "2001")


class Rows:
    """database.fetch_all, with the rows given: the blocked ones for the blocked statement, else the active ones."""

    def __init__(self) -> None:
        self.active: List[Dict[str, Any]] = []
        self.reverted: List[Dict[str, Any]] = []
        self.fail = False

    async def fetch_all(self, sql: str, _binds: Dict[str, Any]) -> List[Dict[str, Any]]:
        if self.fail:
            raise RuntimeError("unreadable")
        return self.reverted if sql == store._SELECT_BLOCKED_SQL else self.active


rows = Rows()
store.database = rows
app = lib.client_app(route.router)
POINTER_ROW = {**A1, "verdict": "likely", "grain": "variant", "input_fingerprint": "a" * 64,
               "last_judged_at": "2026-11-30T00:00:00Z"}


def body(candidates: List[Dict[str, str]], **over: Any) -> Dict[str, Any]:
    return {"market": "US", "anchor": ANCHOR, "candidates": candidates, **over}


REQUESTS = [
    ("preflight: no candidate", body([])),
    ("the four keys of one run (two stores, one proven pair)", body([A1, A2, B1, B1P])),
    ("one key", body([A1])),
    ("eight keys", body([key("zq-alpha.invalid", "7001", str(1000 + i)) for i in range(8)])),
    ("a prod:: anchor", body([A1], anchor={"product_key": "prod::merch_zq::shopify::1"})),
    ("an ext: anchor", body([A1], anchor={"product_key": "ext:zq:serum-30ml"})),
    ("refused: nine keys", body([key("zq-alpha.invalid", "7001", str(1000 + i)) for i in range(9)])),
    ("refused: an ext_ anchor", body([A1], anchor={"product_key": "ext_0123456789abcdef"})),
    ("refused: a raw store id as the anchor", body([A1], anchor={"product_key": "7001"})),
    ("refused: a UPID as the product id", body([key("zq-alpha.invalid", "gid://shopify/p/ZqUpid1", "1001")])),
    ("refused: a product id with a leading zero", body([key("zq-alpha.invalid", "07001", "1001")])),
    ("refused: a variant id with a query", body([key("zq-alpha.invalid", "7001", "gid://shopify/ProductVariant/1001?shcgid=a")])),
    ("refused: a www. domain", body([key("www.zq-alpha.invalid", "7001", "1001")])),
    ("refused: one odd domain refuses the whole chunk", body([A1, key("zq-tienda.com.ar", "7001", "1001")])),
    ("refused: an unknown member", body([{**A1, "title": "x"}])),
    ("refused: a lower-case market", body([A1], market="us")),
]


def request_cases() -> List[Dict[str, Any]]:
    out = []
    for name, sent in REQUESTS:
        answer = lib.post(app, PATH, sent)
        assert (answer["status"] == 400) == name.startswith("refused"), (name, answer)
        out.append({"name": name, "request": sent, "status": answer["status"]})
    return out


# Hosts a seller key could be made of: does lane-pointers accept the host as it is (registrable_seller_domain)?
DOMAINS = ["zq-alpha.invalid", "www.zq-alpha.invalid", "shop.zq-alpha.invalid", "zq-beta.myshopify.com", "a.zq-beta.myshopify.com",
           "myshopify.com", "zq-shop.co.uk", "co.uk", "zq-shop.com.sg", "zq-shop.com.au", "zq-shop.co.kr", "zq-shop.org.uk",
           "zq-tienda.com.ar", "zq-shop.com.vn", "zq-shop.vercel.app", "zq-shop.github.io", "zq-shop.netlify.app",
           "zq-shop.herokuapp.com", "zq-shop.square.site", "zq-shop.mybigcommerce.com", "zq-shop.shop.app", "vercel.app", "com.ar",
           "zq-shop.com.pe", "zq-shop.co.ke", "zq-shop.lan", "zq-shop.local", "zq-shop.internal", "zq-shop.home.arpa",
           "localhost", "192.0.2.10", "xn--zq-shop.invalid", "zq-shop.xn--p1ai", "zq-shop.squarespace.com", "zq-shop.wixsite.com",
           "zq-shop.bigcartel.com", "zq-shop.shopify.com", "zq_shop.invalid", "www.com", "zq-shop.shop", "zq-shop.com"]


def answer_cases() -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []

    def add(name: str, sent: Dict[str, Any], *, mode: str = "on", active=(), reverted=(), fail: bool = False) -> None:
        os.environ["IDENTITY_LANE_INTAKE"] = mode
        rows.active, rows.reverted, rows.fail = list(active), list(reverted), fail
        out.append({"name": name, "request": sent, **lib.post(app, PATH, sent)})

    four = body([A1, A2, B1, B1P])
    add("on, preflight", body([]))
    add("on, nothing kept", four)
    add("on, a pointer", four, active=[POINTER_ROW])
    add("on, one key blocked", four, reverted=[A2])
    add("on, the second key of a proven pair blocked", four, reverted=[B1P])
    add("shadow, one key would be blocked", four, mode="shadow", reverted=[A2])
    add("shadow, preflight", body([]), mode="shadow")
    add("off", body([]), mode="off")
    add("an unknown mode word", body([]), mode="serve")
    add("the store cannot be read", four, fail=True)
    add("a body it refuses", body([A1], market="us"))
    os.environ["IDENTITY_LANE_INTAKE"] = "on"
    out.append({"name": "domains lane-pointers takes as they are",
                "domains": {d: route.registrable_seller_domain(d) == d for d in DOMAINS}})
    return out


if __name__ == "__main__":
    source = lib.source_of(ROOT, FILES)
    lib.write("pointers_requests.json", about="What the real lane-pointers accepts (200) and refuses (400).",
              script="live_lane_pointers_fixtures.py", source=source, cases=request_cases())
    lib.write("pointers_answers.json", about="What the real lane-pointers answers, with its rows given.",
              script="live_lane_pointers_fixtures.py", source=source, cases=answer_cases())
