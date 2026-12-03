"""One isolated AgenPaz frontend-agent card display. The connector registers a contact; only the paired browser can consent."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import html
import json
import os
import re
import secrets
import time
from dataclasses import dataclass
from urllib.parse import parse_qs, quote, urlsplit

import google.auth
import httpx
import jwt
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse, RedirectResponse, Response
from google.auth.transport.requests import Request as AuthRequest

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False)
HOST = 'pay.agenpaz.com'
ORIGIN = 'https://' + HOST
PATH = '/agenpas/card-setup'
URL = ORIGIN + PATH
ISSUER = 'urn:agenpaz:private-chatgpt-pilot'
PURPOSE = 'card_enrollment_display'
PROVIDER = 'https://agent.agenzo.com'
COOKIE = '__Host-agenpaz-card-nonce'
REGISTRATION = 'evonet-card-display/v1/registration.enc'
CLAIM = 'evonet-card-display/v1/claim.json'
HEADERS = {
    'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
}


def _json(value) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), sort_keys=True).encode()


def _unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('Duplicate JSON member')
    return result


def _b64(value: str, length=None) -> bytes:
    if not isinstance(value, str) or not re.fullmatch('[A-Za-z0-9_-]+', value):
        raise ValueError('Malformed encoding')
    raw = base64.urlsafe_b64decode(value + '=' * (-len(value) % 4))
    if base64.urlsafe_b64encode(raw).rstrip(b'=').decode() != value or (length is not None and len(raw) != length):
        raise ValueError('Malformed encoding')
    return raw


@dataclass(frozen=True)
class Pilot:
    subject: str
    deadline: int
    secret: bytes
    public_key: object
    terms_url: str
    terms_version: str
    privacy_url: str
    privacy_version: str

    @property
    def policies(self):
        return dict(terms_url=self.terms_url, terms_version=self.terms_version,
                    privacy_url=self.privacy_url, privacy_version=self.privacy_version)


def _config():
    env = os.environ
    if (env.get('PIVOTA_ENV') != 'production'
            or env.get('BUYER_CARD_ENROLLMENT_ENABLED', '').lower() != 'true'):
        return None
    raw_deadline = env.get('BUYER_CARD_ENROLLMENT_UNTIL', '')
    subject = env.get('AGENPAZ_PILOT_SUB', '')
    if not re.fullmatch('[0-9]{10}', raw_deadline) or not re.fullmatch('gptqa_[0-9a-f]{32}', subject):
        return None
    deadline = int(raw_deadline)
    if not 0 < deadline - time.time() <= 86400:
        return None
    secret = env.get('BUYER_CARD_ENROLLMENT_OFFER_KEY', '').encode()
    if len(secret) < 32:
        raise ValueError('Offer secret unavailable')
    jwk = json.loads(env['AGENPAZ_PILOT_CONNECTOR_PUBLIC_JWK'], object_pairs_hook=_unique)
    if set(jwk) != {'kty', 'crv', 'x', 'y'} or jwk['kty'] != 'EC' or jwk['crv'] != 'P-256':
        raise ValueError('Invalid connector public key')
    _b64(jwk['x'], 32)
    _b64(jwk['y'], 32)
    public_key = jwt.PyJWK.from_dict(jwk, algorithm='ES256').key
    policies = {}
    for kind in ('terms', 'privacy'):
        link = env.get(f'AGENPAS_{kind.upper()}_URL', '')
        version = env.get(f'AGENPAS_{kind.upper()}_VERSION', '')
        if (not re.fullmatch(r'https://pivota\.cc/agenpaz/' + kind + r'/[a-zA-Z0-9_-]{1,96}', link)
                or not re.fullmatch(r'[a-zA-Z0-9_.-]{1,96}', version)):
            raise ValueError('Invalid published policy')
        policies[kind + '_url'] = link
        policies[kind + '_version'] = version
    return Pilot(subject, deadline, secret, public_key, **policies)


def _page(status: int, body: str, *, consent: bool = False):
    headers = dict(HEADERS)
    if consent:
        # Preserve this origin for native form POST; the 303 itself disables provider referrers.
        headers['Referrer-Policy'] = 'strict-origin'
        headers['Content-Security-Policy'] = (
            f"default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' {PROVIDER}"
        )
    return HTMLResponse('<!doctype html><html lang="en"><meta charset="utf-8">'
                        '<meta name="viewport" content="width=device-width,initial-scale=1">'
                        '<title>AgenPaz · Add a card</title><main>' + body + '</main></html>',
                        status_code=status, headers=headers)


def _encryption(cfg):
    key = hmac.digest(cfg.secret, b'agenpaz-card-registration-aes-gcm-v1', 'sha256')
    aad = _json([ISSUER, URL, PURPOSE, cfg.subject, REGISTRATION])
    return AESGCM(key), aad


async def _registration(cfg):
    data = await _read_registration()
    if data is None:
        return None
    if not 28 <= len(data) <= 4096:
        raise ValueError('Invalid registration')
    cipher, aad = _encryption(cfg)
    return json.loads(cipher.decrypt(data[:12], data[12:], aad))


def _verified_launch(cfg, token: bytes):
    text = token.decode('ascii')
    header, payload, signature = text.split('.')
    if json.loads(_b64(header), object_pairs_hook=_unique) != {'alg': 'ES256', 'typ': 'JWT'}:
        raise ValueError('Invalid launch header')
    _b64(signature, 64)
    supplied = json.loads(_b64(payload), object_pairs_hook=_unique)
    fields = {'iss', 'aud', 'sub', 'purpose', 'customer_email', 'browser_challenge', 'iat', 'exp', 'jti'}
    if not isinstance(supplied, dict) or set(supplied) != fields:
        raise ValueError('Invalid launch fields')
    claims = jwt.decode(text, cfg.public_key, algorithms=['ES256'], audience=URL, issuer=ISSUER,
                        options={'require': sorted(fields), 'strict_aud': True})
    email = claims['customer_email']
    if (claims['aud'] != URL or claims['purpose'] != PURPOSE or claims['sub'] != cfg.subject
            or type(claims['iat']) is not int or type(claims['exp']) is not int
            or not claims['iat'] <= time.time() < claims['exp'] <= claims['iat'] + 300
            or not isinstance(claims['browser_challenge'], str)
            or not re.fullmatch('[0-9a-f]{64}', claims['browser_challenge'])
            or not isinstance(email, str) or len(email) > 254
            or not re.fullmatch(r"[^\s@<>\x00-\x1f\x7f]+@[^\s@<>\x00-\x1f\x7f]+\.[^\s@<>\x00-\x1f\x7f]+", email)):
        raise ValueError('Invalid launch claims')
    _b64(claims['jti'], 16)
    return claims


async def _limited_body(request, maximum):
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > maximum:
            raise ValueError('Request too large')
        data.extend(chunk)
    return bytes(data)


async def _register(cfg, request):
    # Node's native fetch adds Sec-Fetch-Mode: cors to server-to-server requests, without
    # Origin, cookies or browser navigation metadata. Authentication is the signed launch.
    if (request.headers.getlist('sec-fetch-mode') not in ([], ['cors']) or any(
            name in request.headers for name in ('origin', 'cookie', 'sec-fetch-site', 'sec-fetch-dest', 'sec-fetch-user'))):
        return Response(status_code=403, headers=HEADERS)
    try:
        claims = _verified_launch(cfg, await _limited_body(request, 4096))
    except (ValueError, TypeError, jwt.PyJWTError):
        return Response(status_code=403, headers=HEADERS)
    record = {k: claims[k] for k in ('sub', 'customer_email', 'browser_challenge', 'jti')}
    record['expires'] = min(int(time.time()) + 1200, cfg.deadline)
    # Check an existing registration before an overwrite attempt. The runtime never needs
    # object-delete permission and concurrent first callers still race on ifGenerationMatch=0.
    previous = await _registration(cfg)
    if previous is None:
        iv = secrets.token_bytes(12)
        cipher, aad = _encryption(cfg)
        if await _create_object(REGISTRATION, iv + cipher.encrypt(iv, _json(record), aad)):
            return Response(status_code=201, headers=HEADERS)
        previous = await _registration(cfg)
    same_run = previous and previous['expires'] > time.time() and all(
        previous[k] == record[k] for k in ('sub', 'browser_challenge', 'customer_email'))
    return Response(status_code=200 if same_run else 409, headers=HEADERS)


def _challenge(nonce):
    return hashlib.sha256(nonce.encode('ascii')).hexdigest()


def _offer(cfg, record, nonce):
    key = hmac.digest(cfg.secret, b'agenpaz-card-personal-consent-v1', 'sha256')
    return hmac.digest(key, _json([URL, PURPOSE, nonce, record, cfg.policies]), 'sha256').hex()


def _matches(cfg, record, nonce):
    return (record is not None and record['sub'] == cfg.subject and record['expires'] > time.time()
            and hmac.compare_digest(record['browser_challenge'], _challenge(nonce)))


def _review(cfg, record, nonce):
    return _page(200, '<h1>Add a card</h1><p>ChatGPT provided this buyer contact email: '
                 f'<strong>{html.escape(record["customer_email"])}</strong>.</p>'
                 '<p>Evonet will receive this email to create one card setup session. '
                 'For this test, leave the card fields empty and close the page.</p>'
                 f'<form method="post" action="{PATH}"><input type="hidden" name="offer" value="{_offer(cfg, record, nonce)}">'
                 '<label><input required type="checkbox" name="agree" value="yes"> '
                 'I agree to the '
                 f'<a href="{cfg.terms_url}" target="_blank" rel="noreferrer noopener">Terms of Service</a> and '
                 f'<a href="{cfg.privacy_url}" target="_blank" rel="noreferrer noopener">Privacy Policy</a> '
                 'and authorize AgenPaz to share this email with Evonet for this session.</label>'
                 '<p><button type="submit">Open Evonet card page</button></p></form>', consent=True)


def _cookie(request):
    nonce = request.cookies.get(COOKIE, '')
    return nonce if re.fullmatch(r'[0-9a-f]{64}', nonce) else None


async def _show(cfg, request):
    nonce = _cookie(request)
    if nonce:
        record = await _registration(cfg)
        if _matches(cfg, record, nonce):
            return _review(cfg, record, nonce)
    new = not nonce
    nonce = nonce or secrets.token_hex(32)
    page = _page(200, '<h1>Add a card</h1><p>Connect this browser to your private ChatGPT test. '
                 'After you give ChatGPT your buyer contact email, open its AgenPaz link in this browser.</p>'
                 f'<p>Browser pairing code</p><code id="browser-challenge">{_challenge(nonce)}</code>')
    if new:
        page.set_cookie(COOKIE, nonce, max_age=min(5400, cfg.deadline - int(time.time())), path='/',
                        httponly=True, secure=True, samesite='lax')
    return page


def _access_token():
    credentials, _ = google.auth.default(scopes=['https://www.googleapis.com/auth/devstorage.read_write'])
    credentials.refresh(AuthRequest())
    return credentials.token


def _bucket():
    name = os.environ['BUYER_CARD_ENROLLMENT_BUCKET']
    if not re.fullmatch(r'[a-z0-9][a-z0-9-]{1,61}[a-z0-9]', name):
        raise ValueError('Private bucket unavailable')
    return name


async def _read_registration():
    bucket = _bucket()
    auth = {'Authorization': 'Bearer ' + await asyncio.to_thread(_access_token)}
    path = f'https://storage.googleapis.com/storage/v1/b/{bucket}/o/{quote(REGISTRATION, safe="")}'
    async with httpx.AsyncClient(timeout=8, follow_redirects=False, trust_env=False) as client:
        response = await client.get(path, params={'alt': 'media'}, headers=auth)
    if response.status_code == 404:
        return None
    if response.status_code != 200:
        raise RuntimeError('Registration lookup unavailable')
    return response.content


async def _create_object(name, contents):
    if name not in (REGISTRATION, CLAIM):
        raise ValueError('Invalid pilot object')
    bucket = _bucket()
    auth = {'Authorization': 'Bearer ' + await asyncio.to_thread(_access_token),
            'Content-Type': 'application/octet-stream'}
    params = {'uploadType': 'media', 'name': name, 'ifGenerationMatch': '0', 'fields': 'name,bucket,generation'}
    async with httpx.AsyncClient(timeout=8, follow_redirects=False, trust_env=False) as client:
        response = await client.post(f'https://storage.googleapis.com/upload/storage/v1/b/{bucket}/o',
                                    params=params, headers=auth, content=contents)
    if response.status_code == 412:
        return False
    if response.status_code != 200:
        raise RuntimeError('Pilot write unconfirmed')
    ack = response.json()
    if (ack.get('name') != name or ack.get('bucket') != bucket
            or not re.fullmatch(r'[1-9][0-9]*', str(ack.get('generation', '')))):
        raise RuntimeError('Pilot write unconfirmed')
    return True


def _client():
    # The protected production base owns the rail client and token exchange.
    from services.payment_orchestration.a2a_rail import A2ARailClient
    if os.getenv('A2A_RAIL_BASE_URL', '').rstrip('/') != PROVIDER:
        raise ValueError('Production provider unavailable')
    return A2ARailClient(PROVIDER, os.getenv('A2A_RAIL_API_KEY', ''), timeout_s=8, total_timeout_s=15)


def _provider_page(result, context):
    if not result.ok or result.context_id != context:
        return None
    card = result.card('payment.method-add-required-card') or result.card('payment.method-add-required')
    if not card or not isinstance(card.data.get('paymentMethodId'), str) or not card.data['paymentMethodId']:
        return None
    url = card.data.get('linkUrl')
    if not isinstance(url, str) or not re.fullmatch('[!-~]{1,4096}', url) or '\\' in url:
        return None
    parts = urlsplit(url)
    if parts.scheme == 'https' and parts.netloc == 'agent.agenzo.com' and parts.path.startswith('/'):
        return url
    return None


async def _confirm(cfg, request):
    denied = _page(403, 'Reopen the AgenPaz link in the paired browser to review and confirm the current terms.')
    nonce = _cookie(request)
    if (not nonce or request.headers.getlist('origin') != [ORIGIN]
            or request.headers.getlist('sec-fetch-site') not in ([], ['same-origin'])
            or request.headers.getlist('sec-fetch-mode') not in ([], ['navigate'])
            or request.headers.getlist('sec-fetch-dest') not in ([], ['document'])):
        return denied
    try:
        fields = parse_qs((await _limited_body(request, 256)).decode('ascii'), keep_blank_values=True,
                          max_num_fields=2, strict_parsing=True)
    except ValueError:
        return denied
    if (fields.get('agree') != ['yes'] or len(fields.get('offer', [])) != 1
            or not re.fullmatch('[0-9a-f]{64}', fields['offer'][0])):
        return denied
    record = await _registration(cfg)
    if not _matches(cfg, record, nonce) or not hmac.compare_digest(fields['offer'][0], _offer(cfg, record, nonce)):
        return denied
    client = _client()
    member = 'pvm_' + secrets.token_hex(16)
    context = client.context_for(member, 'buyer_card_page')
    evidence = dict(action=PURPOSE, accepted_at=int(time.time()), disclosure='agent_contact_email_to_evonet',
                    run_sha256=hashlib.sha256(cfg.subject.encode()).hexdigest(), **cfg.policies)
    if not await _create_object(CLAIM, _json(evidence)):
        return _page(409, 'The one-time card setup request has already been used.')
    if time.time() >= min(cfg.deadline, record['expires']):
        return _page(410, 'The card setup test has ended.')
    try:
        answer = await client.send_action(member_id=member, context_id=context, component='payment.method-add',
                                          action='submit', payload={'user_email': record['customer_email']})
        url = _provider_page(answer, context)
    except Exception:
        url = None
    if not url:
        return _page(502, 'Evonet did not return a verified card page. The one-time request is closed.')
    return RedirectResponse(url, status_code=303, headers=HEADERS)


@app.api_route(PATH, methods=['GET', 'POST'])
async def card_setup(request: Request):
    try:
        if request.headers.getlist('host') != [HOST] or request.scope.get('raw_path') != PATH.encode():
            return _page(404, 'Page unavailable.')
        query = request.scope.get('query_string')
        if query and (request.method != 'GET' or query != b'utm_source=chatgpt.com'
                      or request.headers.getlist('sec-fetch-mode') != ['navigate']
                      or request.headers.getlist('sec-fetch-dest') != ['document']):
            return _page(404, 'Page unavailable.')
        cfg = _config()
        if not cfg:
            return _page(404, 'Page unavailable.')
        if query:
            # ChatGPT adds a source tag when a buyer follows the review link.
            return RedirectResponse(URL, status_code=303, headers=HEADERS)
        if request.method == 'GET':
            return await _show(cfg, request)
        media = request.headers.getlist('content-type')
        media = media[0].split(';')[0].strip().lower() if len(media) == 1 else ''
        if media == 'application/jwt':
            return await _register(cfg, request)
        if media == 'application/x-www-form-urlencoded':
            return await _confirm(cfg, request)
        return Response(status_code=415, headers=HEADERS)
    except Exception:
        # Framework and HTTP exceptions can contain sensitive request/response material.
        return _page(503, 'Card setup is temporarily unavailable.')
