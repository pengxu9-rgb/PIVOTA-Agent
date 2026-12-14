"""Offline contract tests for the frontend-agent card-display handoff."""
import asyncio
import base64
import hashlib
import html
import json
import re
import secrets
import time
from datetime import datetime, timedelta
from html.parser import HTMLParser
from http.cookies import SimpleCookie
from types import SimpleNamespace

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import ec

from agenpaz.card_pilot import app as pilot

URL = 'https://pay.agenpaz.com/agenpas/card-setup'
ORIGIN = 'https://pay.agenpaz.com'
EMAIL = 'invited.buyer@example.test'
SUBJECT = 'gptqa_' + 'b' * 32
NONCE = '__Host-agenpaz-card-nonce'
PROVIDER = 'https://agent.agenzo.com/fixture?session=one-time-dummy'
TERMS = 'https://pivota.cc/agenpaz/terms/pilot-2026-11-29'
PRIVACY = 'https://pivota.cc/agenpaz/privacy/pilot-2026-11-29'
FORM_HEADERS = {'Origin': ORIGIN, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'navigate',
                'Sec-Fetch-Dest': 'document'}


def base64url(value):
    return base64.urlsafe_b64encode(value).rstrip(b'=').decode('ascii')


@pytest.fixture
def env(monkeypatch):
    private = ec.generate_private_key(ec.SECP256R1())
    point = private.public_key().public_numbers()
    jwk = {'kty': 'EC', 'crv': 'P-256', 'x': base64url(point.x.to_bytes(32, 'big')),
           'y': base64url(point.y.to_bytes(32, 'big'))}
    settings = {
        'PIVOTA_ENV': 'production',
        'BUYER_CARD_ENROLLMENT_ENABLED': 'true',
        'BUYER_CARD_ENROLLMENT_UNTIL': str(int(time.time()) + 1800),
        'BUYER_CARD_ENROLLMENT_BUCKET': 'test-enrollment',
        'BUYER_CARD_ENROLLMENT_OFFER_KEY': 'offline-only-encryption-key-for-this-fixture-' + '7' * 32,
        'AGENPAZ_PILOT_SUB': SUBJECT, 'AGENPAZ_PILOT_CONNECTOR_PUBLIC_JWK': json.dumps(jwk),
        'AGENPAS_TERMS_URL': TERMS, 'AGENPAS_TERMS_VERSION': 'terms-pilot-2026-11-29',
        'AGENPAS_PRIVACY_URL': PRIVACY, 'AGENPAS_PRIVACY_VERSION': 'privacy-pilot-2026-11-29',
        'A2A_RAIL_BASE_URL': 'https://agent.agenzo.com', 'A2A_RAIL_API_KEY': 'offline-only-key',
    }
    for key, value in settings.items():
        monkeypatch.setenv(key, value)
    state = SimpleNamespace(key=private, objects={}, reads=0, calls=[], provider=PROVIDER, registration_name=None)

    async def read_registration():
        state.reads += 1
        return state.objects.get(state.registration_name)

    async def create_object(name, contents):
        if name in state.objects:
            return False
        if state.registration_name is None:
            state.registration_name = name
        state.objects[name] = contents
        return True

    class Client:
        def context_for(self, member, ref):
            return 'test-context-' + member

        async def send_action(self, **kwargs):
            state.calls.append(kwargs)
            card = SimpleNamespace(data={'paymentMethodId': 'dummy-method', 'linkUrl': state.provider})
            return SimpleNamespace(ok=True, context_id=kwargs['context_id'],
                                   card=lambda name: card if name == 'payment.method-add-required-card' else None)

    monkeypatch.setattr(pilot, '_read_registration', read_registration)
    monkeypatch.setattr(pilot, '_create_object', create_object)
    monkeypatch.setattr(pilot, '_client', Client)
    return state


def browser():
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=pilot.app), base_url=ORIGIN,
                             follow_redirects=False)


def claims_for(challenge, **changes):
    now = int(time.time())
    return {'iss': 'urn:agenpaz:private-chatgpt-pilot', 'aud': URL, 'purpose': 'card_enrollment_display',
            'sub': SUBJECT, 'customer_email': EMAIL, 'browser_challenge': challenge,
            'iat': now, 'exp': now + 240, 'jti': base64url(secrets.token_bytes(16)), **changes}


def sign(key, claims):
    return jwt.encode(claims, key, algorithm='ES256', headers={'typ': 'JWT'})


async def register(client, key, challenge, **changes):
    token = sign(key, claims_for(challenge, **changes))
    return await client.post(URL, content=token, headers={'Content-Type': 'application/jwt'})


async def pair(client):
    result = await client.get(URL)
    assert result.status_code == 200 and EMAIL not in result.text
    nonce = client.cookies.get(NONCE)
    assert nonce and re.fullmatch(r'[a-f0-9]{64}', nonce)
    challenge = hashlib.sha256(nonce.encode('ascii')).hexdigest()
    assert re.search(r'<code[^>]*id=["\']browser-challenge["\'][^>]*>\s*' + challenge + r'\s*</code>', result.text)
    assert nonce not in result.text and 'no-store' in result.headers['cache-control']
    return challenge


class Page(HTMLParser):
    def __init__(self, response):
        super().__init__()
        self.fields, self.links = {}, []
        self.feed(response.text)

    def handle_starttag(self, tag, attrs):
        item = dict(attrs)
        if tag == 'input' and 'name' in item:
            self.fields[item['name']] = item.get('value', '')
        if tag == 'a':
            self.links.append(item['href'])


async def consent_form(client):
    response = await client.get(URL)
    assert response.status_code == 200 and EMAIL in html.unescape(response.text) and SUBJECT not in response.text
    assert 'no-store' in response.headers['cache-control']
    page = Page(response)
    assert TERMS in page.links and PRIVACY in page.links
    assert set(page.fields) == {'agree', 'offer'} and page.fields['offer']
    return {**page.fields, 'agree': 'yes'}


@pytest.mark.asyncio
async def test_agent_buyer_email_appears_on_pay_and_one_consent_opens_page(env, caplog):
    async with browser() as buyer, browser() as agent, browser() as stranger:
        challenge = await pair(buyer)
        stranger_challenge = await pair(stranger)
        assert challenge != stranger_challenge
        claim = claims_for(challenge)
        token = sign(env.key, claim)
        reply = await agent.post(URL, content=token, headers={'Content-Type': 'application/jwt'})
        assert reply.status_code == 201 and EMAIL not in reply.text and token not in reply.text
        assert not reply.headers.get('location') and not reply.headers.get('set-cookie')
        assert (await register(agent, env.key, challenge)).status_code == 200
        assert (await register(agent, env.key, stranger_challenge)).status_code == 409
        assert (await register(agent, env.key, challenge, customer_email='someone.else@example.test')).status_code == 409
        assert EMAIL not in (await stranger.get(URL)).text
        form = await consent_form(buyer)
        assert not env.calls and len(env.objects) == 1
        assert (await stranger.post(URL, data=form, headers=FORM_HEADERS)).status_code == 403
        opened = await buyer.post(URL, data=form, headers=FORM_HEADERS)
        assert opened.status_code == 303 and opened.headers['location'] == PROVIDER
        assert opened.headers['referrer-policy'] == 'no-referrer' and not opened.content
        replay = await buyer.post(URL, data=form, headers=FORM_HEADERS)
        assert replay.status_code in (403, 409)
    assert len(env.calls) == 1 and len(env.objects) == 2
    hit = env.calls[0]
    assert (hit['component'], hit['action'], hit['payload']) == ('payment.method-add', 'submit', {'user_email': EMAIL})
    for value in env.objects.values():
        stored = value if isinstance(value, bytes) else str(value).encode()
        assert all(text.encode() not in stored for text in (EMAIL, token, PROVIDER, SUBJECT))
    assert all(s not in caplog.text for s in (EMAIL, token, form['offer'], PROVIDER))


@pytest.mark.parametrize('change', [
    {'sub': 'gptqa_' + 'f' * 32}, {'iss': 'unexpected'}, {'aud': 'https://wrong.invalid'},
    {'purpose': 'payment'}, {'browser_challenge': 'invalid'}, {'customer_email': 'not an email'},
    {'jti': 'invalid'}, {'iat': 0, 'exp': 1}, {'exp': 9999999999}, {'unrecognized': 'x'},
])
@pytest.mark.asyncio
async def test_refuses_invalid_signed_claims_before_registration(env, change):
    async with browser() as buyer, browser() as agent:
        challenge = await pair(buyer)
        rejected = await register(agent, env.key, challenge, **change)
        assert 400 <= rejected.status_code < 500 and EMAIL not in rejected.text
    assert not env.objects and not env.calls


@pytest.mark.asyncio
async def test_requires_trusted_connector_and_non_browser_registration(env):
    async with browser() as buyer, browser() as agent:
        challenge = await pair(buyer)
        other = ec.generate_private_key(ec.SECP256R1())
        assert 400 <= (await register(agent, other, challenge)).status_code < 500
        token = sign(env.key, claims_for(challenge))
        assert 400 <= (await agent.post(URL, content=token, headers={'Content-Type': 'application/jwt',
                                                                    'Origin': ORIGIN})).status_code < 500
        assert 400 <= (await agent.post(URL, json={'token': token})).status_code < 500
    assert not env.objects and not env.calls


@pytest.mark.asyncio
async def test_node_frontend_fetch_can_register_without_browser_credentials(env):
    async with browser() as buyer, browser() as agent:
        token = sign(env.key, claims_for(await pair(buyer)))
        # Undici global fetch emits this mode for Node service-to-service HTTPS calls.
        response = await agent.post(URL, content=token,
                                    headers={'Content-Type': 'application/jwt', 'Sec-Fetch-Mode': 'cors'})
        assert response.status_code == 201
    assert len(env.objects) == 1 and not env.calls


@pytest.mark.asyncio
async def test_chatgpt_source_tag_returns_paired_buyer_to_canonical_consent_page(env):
    nav = {'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'cross-site'}
    async with browser() as buyer, browser() as agent:
        assert (await register(agent, env.key, await pair(buyer))).status_code == 201
        reads = env.reads
        redirect = await buyer.get(URL + '?utm_source=chatgpt.com', headers=nav)
        assert redirect.status_code == 303 and redirect.headers['location'] == URL
        assert 'no-store' in redirect.headers['cache-control'] and redirect.headers['referrer-policy'] == 'no-referrer'
        assert not redirect.content and 'set-cookie' not in redirect.headers and env.reads == reads
        assert EMAIL in html.unescape((await buyer.get(redirect.headers['location'])).text)
        assert not env.calls and len(env.objects) == 1


@pytest.mark.asyncio
async def test_chatgpt_tag_is_only_accepted_for_exact_active_top_level_get(env, monkeypatch):
    nav = {'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document'}
    tag = '?utm_source=chatgpt.com'
    async with browser() as client:
        for method, url, headers in (
                ('GET', URL + tag + '&utm_source=chatgpt.com', nav),
                ('GET', URL + tag + '&other=1', nav),
                ('GET', URL + '?utm_source=other', nav),
                ('POST', URL + tag, nav),
                ('GET', URL + tag, {}),
                ('GET', URL + tag, {**nav, 'Sec-Fetch-Dest': 'iframe'}),
                ('GET', URL + tag, {**nav, 'Sec-Fetch-Mode': 'cors'}),
                ('GET', URL + tag, {**nav, 'Host': 'other.invalid'}),
                ('GET', URL + '/extra' + tag, nav)):
            response = await client.request(method, url, headers=headers)
            assert response.status_code == 404 and 'location' not in response.headers
        monkeypatch.setenv('BUYER_CARD_ENROLLMENT_ENABLED', 'false')
        assert (await client.get(URL + tag, headers=nav)).status_code == 404
    assert not env.reads and not env.objects and not env.calls


@pytest.mark.asyncio
async def test_exact_url_cookie_and_environment(env, monkeypatch):
    async with browser() as client:
        seen = await client.get(URL)
        cookie = SimpleCookie(seen.headers['set-cookie'])[NONCE]
        assert cookie['httponly'] and cookie['secure'] and not cookie['domain'] and cookie['path'] == '/'
        assert cookie['samesite'].lower() == 'lax' and 0 < int(cookie['max-age']) <= 1800
        assert (await client.get(URL + '?x=1')).status_code == 404
        assert (await client.get('https://other.invalid/agenpas/card-setup')).status_code == 404
        for label, val in [('PIVOTA_ENV', 'sandbox'), ('BUYER_CARD_ENROLLMENT_ENABLED', 'false'),
                           ('BUYER_CARD_ENROLLMENT_UNTIL', str(int(time.time())-1))]:
            with monkeypatch.context() as ctx:
                ctx.setenv(label, val)
                assert (await client.get(URL)).status_code == 404
    assert not env.calls and not env.objects


@pytest.mark.asyncio
async def test_only_explicit_current_consent_from_the_paired_origin(env, monkeypatch):
    async with browser() as buyer, browser() as agent:
        challenge = await pair(buyer)
        assert (await register(agent, env.key, challenge)).status_code == 201
        form = await consent_form(buyer)
        for origin in ('null', '', 'https://elsewhere.invalid'):
            assert (await buyer.post(URL, data=form, headers={**FORM_HEADERS, 'Origin': origin})).status_code == 403
        assert (await buyer.post(URL, data={**form, 'agree': ''}, headers=FORM_HEADERS)).status_code == 403
        assert (await buyer.post(URL, data={**form, 'customer_email': EMAIL}, headers=FORM_HEADERS)).status_code == 403
        monkeypatch.setenv('AGENPAS_TERMS_VERSION', 'replacement')
        assert (await buyer.post(URL, data=form, headers=FORM_HEADERS)).status_code in (403, 503)
    assert len(env.objects) == 1 and not env.calls


@pytest.mark.asyncio
async def test_concurrent_submissions_and_provider_response_is_not_replayed(env):
    async with browser() as buyer, browser() as agent:
        challenge = await pair(buyer)
        assert (await register(agent, env.key, challenge)).status_code == 201
        form = await consent_form(buyer)
        env.provider = 'https://untrusted.invalid/page'
        submitted = await asyncio.gather(*[buyer.post(URL, data=form, headers=FORM_HEADERS) for _ in range(3)])
        assert sorted(r.status_code for r in submitted) == [409, 409, 502]
        assert all('location' not in r.headers and env.provider not in r.text for r in submitted)
    assert len(env.objects) == 2 and len(env.calls) == 1


@pytest.mark.asyncio
async def test_unknown_write_never_reaches_provider(env, monkeypatch):
    async with browser() as buyer, browser() as agent:
        assert (await register(agent, env.key, await pair(buyer))).status_code == 201
        form = await consent_form(buyer)
        async def uncertain(*args):
            raise httpx.ReadTimeout('fixture: missing storage acknowledgement')
        monkeypatch.setattr(pilot, '_create_object', uncertain)
        assert (await buyer.post(URL, data=form, headers=FORM_HEADERS)).status_code == 503
    assert not env.calls


@pytest.mark.asyncio
async def test_registration_expires_without_permitting_a_second_buyer(env, monkeypatch):
    async with browser() as buyer, browser() as agent:
        challenge = await pair(buyer)
        assert (await register(agent, env.key, challenge)).status_code == 201
        form = await consent_form(buyer)
        class Later(datetime):
            @classmethod
            def now(cls, tz=None):
                return super().now(tz=tz) + timedelta(seconds=1201)
        future = time.time() + 1201
        monkeypatch.setattr(time, 'time', lambda: future)
        monkeypatch.setattr(jwt.api_jwt, 'datetime', Later)
        assert EMAIL not in (await buyer.get(URL)).text
        assert (await buyer.post(URL, data=form, headers=FORM_HEADERS)).status_code in (403, 409, 410)
        assert (await register(agent, env.key, challenge)).status_code == 409
    assert len(env.objects) == 1 and not env.calls
