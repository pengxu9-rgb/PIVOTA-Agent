"""Offline only. Exercise the separate backend's actual A2A relay with its payment fixtures."""
import asyncio
import hashlib
import json
import logging
import os
import sys

logging.disable(logging.CRITICAL)
os.environ.update(PIVOTA_ENV="local", DATABASE_URL="sqlite+aiosqlite:///:memory:",
                  A2A_RAIL_CHECKOUT_STEP_ENABLED="1")
sys.path.insert(0, os.getcwd())
from tests import test_a2a_rail_checkout as fx  # noqa: E402

async def exercise():
    terms = json.load(sys.stdin)
    if terms != dict(merchant="www.sparkfun.com", currency="USD", item="Test LED",
                     quantity=1, shippingMethod="Ground", subtotal=50, shipping=932, tax=5, total=987):
        raise ValueError()
    # All merchant and network responses are fixtures. The production host is not admitted.
    fx.a2a_rail.ALLOWED_HOST_SHA256 = frozenset({hashlib.sha256(fx.HOST.encode()).hexdigest()})
    confirm = fx._task(fx._card("checkout.confirm", {
        "merchant": terms["merchant"], "total": "$9.87", "currency": "USD"
    }, ("confirm", "cancel"), kind="confirm"))
    provider = fx._Provider(fx._token_result(), confirm)
    setup = fx._setup(ceiling_minor=terms["total"], currency=terms["currency"],
                      checkout_url="https://www.sparkfun.com/fixture-only/recovered-cart")
    # _relay uses httpx.MockTransport and test-only member, token and context IDs.
    result = await fx._relay(provider, setup=setup)
    sent = provider.sent()
    if [(x["component"], x["action"]) for x in sent] != [
        ("payment.visa-action-required", "paid"), ("checkout.setup", "submit")
    ]:
        raise ValueError()
    body = sent[1]["payload"]
    if (body["card"]["number"] != fx.DPAN or body["card"]["cvv"] != fx.DAVV
            or body["idempotency_key"] != setup.idempotency_key or body["checkout_url"] != setup.checkout_url
            or not result.checkout.ok or not result.checkout.card("checkout.confirm")
            or fx.DPAN in repr(result)):
        raise ValueError()
    print("confirmation_required")

if __name__ == "__main__":
    try:
        asyncio.run(exercise())
    except Exception:
        raise SystemExit("offline relay fixture failed") from None
