"""Validate Cloudflare Access at the origin before serving Market Graph."""
import re

import jwt
from jwt import PyJWKClient
from jwt.exceptions import PyJWKClientConnectionError, PyJWTError
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse


class AccessVerifier:
    def __init__(self, team_domain: str, audience: str):
        if not re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com', team_domain):
            raise ValueError('CF_ACCESS_TEAM_DOMAIN must be a team.cloudflareaccess.com hostname')
        if not audience or len(audience) > 256 or any(char.isspace() for char in audience):
            raise ValueError('CF_ACCESS_AUD must identify the Cloudflare Access application')
        self.issuer = f'https://{team_domain}'
        self.audience = audience
        # The endpoint is configuration-owned, never taken from unverified JWT claims.
        self.keys = PyJWKClient(f'{self.issuer}/cdn-cgi/access/certs',
                                cache_jwk_set=True, cache_keys=False, lifespan=300,
                                timeout=5, cooldown_duration=30)

    def verify(self, token: str):
        header = jwt.get_unverified_header(token)
        if header.get('alg') != 'RS256' or not isinstance(header.get('kid'), str) or not header['kid']:
            raise jwt.InvalidTokenError('Invalid signing header')
        key = self.keys.get_signing_key_from_jwt(token)
        return jwt.decode(token, key.key, algorithms=['RS256'], issuer=self.issuer,
                          audience=self.audience,
                          options={'require': ['exp', 'iat', 'iss', 'aud', 'sub']})


class AccessMiddleware:
    def __init__(self, app, mode: str, team_domain: str = '', audience: str = ''):
        if mode not in ('local', 'cloudflare'):
            raise ValueError('ACCESS_MODE must be local or cloudflare')
        self.app = app
        self.verifier = AccessVerifier(team_domain, audience) if mode == 'cloudflare' else None

    async def __call__(self, scope, receive, send):
        if scope['type'] not in ('http', 'websocket') or self.verifier is None:
            await self.app(scope, receive, send)
            return
        if scope['type'] == 'websocket':
            # No WebSocket API exists; do not create an unauthenticated future bypass.
            await send({'type': 'websocket.close', 'code': 1008})
            return
        if scope['path'] == '/health' and scope['method'] in ('GET', 'HEAD'):
            await self.app(scope, receive, send)
            return

        tokens = [value for name, value in scope['headers'] if name.lower() == b'cf-access-jwt-assertion']
        status, detail = 401, 'Accesso non autorizzato: sessione Cloudflare Access assente o non valida.'
        try:
            if len(tokens) != 1 or not tokens[0] or len(tokens[0]) > 16_384:
                raise jwt.InvalidTokenError('Missing or ambiguous token')
            await run_in_threadpool(self.verifier.verify, tokens[0].decode('ascii'))
        except (PyJWKClientConnectionError, OSError):
            status, detail = 503, 'Verifica accesso temporaneamente non disponibile. Riprova tra poco.'
        except (PyJWTError, ValueError, TypeError):
            pass
        else:
            async def no_store(message):
                if message['type'] == 'http.response.start':
                    headers = [(name, value) for name, value in message.get('headers', [])
                               if name.lower() != b'cache-control']
                    message = {**message, 'headers': headers + [(b'cache-control', b'no-store')]}
                await send(message)
            await self.app(scope, receive, no_store)
            return
        # Do not return or log tokens, claims, signing keys or upstream error details.
        response = JSONResponse({'detail': detail}, status_code=status,
                                headers={'Cache-Control': 'no-store'})
        await response(scope, receive, send)
