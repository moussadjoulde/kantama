"""Faux fournisseur d'identité OIDC, local, pour les essais du SSO (lot F) : JAMAIS de vrai fournisseur.

Il imite ce que le central utilise d'un fournisseur (Okta, Entra ID, Google Workspace, Keycloak…), avec des clés
générées à la volée :
  GET  /.well-known/openid-configuration   découverte (émetteur = http://127.0.0.1:PORT)
  GET  /jwks                               clés publiques (RS256 et ES256), rotation possible
  GET  /authorize                          contrôle client_id, redirect_uri (exacte), PKCE S256, nonce, state ;
                                           compte suspendu → error=access_denied ; mode interactif : une page
                                           « Se connecter en tant que … » (harnais du navigateur)
  POST /token                              client_secret_basic ou client_secret_post (comparés en temps constant),
                                           code à usage unique et lié au redirect_uri, PKCE vérifié
  POST /_controle                          commandes d'essai (JSON) : identité suivante, utilisateurs, suspension,
                                           attaque à produire, rotation des clés, client enregistré
  GET  /_controle                          état (requêtes vues, sans aucun secret)

Attaques (`attaque`, appliquée aux jetons suivants jusqu'à `{"attaque": null}`) : `signature` (signature altérée),
`aud`, `iss`, `nonce_rejoue` (nonce d'une connexion précédente), `sans_nonce`, `expire`, `alg_none`, `hs256`
(confusion de clé : HMAC avec la clé publique), `cle_inconnue` (clé absente du JWKS), `ancienne_cle` (clé retirée
du JWKS par une rotation), `aud_multiple` (plusieurs audiences sans azp), `email_non_verifie`, `futur` (iat à +1 h),
`decouverte_iss` (la découverte annonce un autre émetteur).

En processus (pytest) : FauxOIDC().demarrer() ; en ligne de commande (harnais du navigateur) :
    python outils/faux_oidc.py --port 18471
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import html
import json
import secrets
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import jwt
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec, rsa


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


class Cle:
    def __init__(self, alg: str = "RS256"):
        self.alg = alg
        self.kid = f"{alg.lower()}-{secrets.token_hex(4)}"
        self.privee = rsa.generate_private_key(public_exponent=65537, key_size=2048) if alg == "RS256" else ec.generate_private_key(ec.SECP256R1())

    def jwk(self) -> dict:
        pub = self.privee.public_key()
        if self.alg == "RS256":
            n = pub.public_numbers()
            return {
                "kty": "RSA",
                "kid": self.kid,
                "use": "sig",
                "alg": "RS256",
                "n": _b64(n.n.to_bytes((n.n.bit_length() + 7) // 8, "big")),
                "e": _b64(n.e.to_bytes(3, "big")),
            }
        n = pub.public_numbers()
        return {"kty": "EC", "kid": self.kid, "use": "sig", "alg": "ES256", "crv": "P-256", "x": _b64(n.x.to_bytes(32, "big")), "y": _b64(n.y.to_bytes(32, "big"))}

    def pem_publique(self) -> bytes:
        return self.privee.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)


class FauxOIDC:
    def __init__(self, port: int = 0, hote: str = "127.0.0.1"):
        self.serveur = ThreadingHTTPServer((hote, port), _Gestion)
        self.serveur.faux = self  # type: ignore[attr-defined]
        self.port = self.serveur.server_address[1]
        self.emetteur = f"http://{hote}:{self.port}"
        self.verrou = threading.Lock()
        self.cles = [Cle("RS256"), Cle("ES256")]
        self.signature = self.cles[0]  # clé qui signe les jetons
        self.retirees: list[Cle] = []
        self.clients: dict[str, dict] = {}
        self.utilisateurs: dict[str, dict] = {}
        self.identite: str | None = None
        self.attaque: str | None = None
        self.interactif = False
        self.codes: dict[str, dict] = {}
        self.nonces: list[str] = []
        self.requetes: list[dict] = []
        self._fil: threading.Thread | None = None

    # ── Réglages (aussi par POST /_controle) ──
    def client(self, client_id: str, secret: str | None, redirect_uris: list[str]) -> None:
        self.clients[client_id] = {"secret": secret, "redirect_uris": set(redirect_uris)}

    def utilisateur(self, email: str, sub: str | None = None, nom: str | None = None, verifie: bool = True) -> dict:
        u = {"sub": sub or f"sub-{secrets.token_hex(6)}", "email": email, "email_verified": verifie, "name": nom or email.split("@")[0], "suspendu": False}
        self.utilisateurs[email] = u
        return u

    def rotation(self) -> Cle:
        """Nouvelle clé de signature ; l'ancienne disparaît du JWKS (elle ne signe plus que l'attaque « ancienne_cle »)."""
        neuve = Cle(self.signature.alg)
        self.retirees.append(self.signature)
        self.cles = [c for c in self.cles if c is not self.signature] + [neuve]
        self.signature = neuve
        return neuve

    def commander(self, d: dict) -> dict:
        with self.verrou:
            if "client" in d:
                c = d["client"]
                self.client(c["client_id"], c.get("secret"), c.get("redirect_uris") or [])
            if "utilisateur" in d:
                u = d["utilisateur"]
                self.utilisateur(u["email"], u.get("sub"), u.get("nom"), u.get("verifie", True))
            if "identite" in d:
                self.identite = d["identite"]
            if "suspendre" in d:
                self.utilisateurs[d["suspendre"]]["suspendu"] = True
            if "reactiver" in d:
                self.utilisateurs[d["reactiver"]]["suspendu"] = False
            if "attaque" in d:
                self.attaque = d["attaque"]
            if "interactif" in d:
                self.interactif = bool(d["interactif"])
            if d.get("rotation"):
                self.rotation()
            if "alg" in d:
                self.signature = next(c for c in self.cles if c.alg == d["alg"])
        return self.etat()

    def etat(self) -> dict:
        return {"emetteur": self.emetteur, "requetes": self.requetes[-50:], "kids": [c.kid for c in self.cles], "attaque": self.attaque}

    # ── Jetons ──
    def jeton(self, code: dict) -> str:
        a, t = self.attaque, int(time.time())
        u = self.utilisateurs[code["email"]]
        claims = {
            "iss": self.emetteur + ("/autre" if a == "iss" else ""),
            "sub": u["sub"],
            "aud": "un-autre-client" if a == "aud" else [code["client_id"], "autre-api"] if a == "aud_multiple" else code["client_id"],
            "exp": t - 600 if a == "expire" else t + 300,
            "iat": t - 900 if a == "expire" else t + 3600 if a == "futur" else t,
            "email": u["email"],
            "email_verified": False if a == "email_non_verifie" else u["email_verified"],
            "name": u["name"],
            "auth_time": t,
        }
        if a != "sans_nonce":
            precedent = [n for n in self.nonces if n != code["nonce"]]
            claims["nonce"] = precedent[-1] if a == "nonce_rejoue" and precedent else code["nonce"]
        if a == "alg_none":
            tete = _b64(json.dumps({"alg": "none", "typ": "JWT", "kid": self.signature.kid}).encode())
            return f"{tete}.{_b64(json.dumps(claims).encode())}."
        if a == "hs256":
            tete = _b64(json.dumps({"alg": "HS256", "typ": "JWT", "kid": self.signature.kid}).encode())
            corps = _b64(json.dumps(claims).encode())
            mac = hmac.new(self.signature.pem_publique(), f"{tete}.{corps}".encode(), hashlib.sha256).digest()
            return f"{tete}.{corps}.{_b64(mac)}"
        cle = self.signature
        if a == "cle_inconnue":
            cle = Cle(self.signature.alg)
        elif a == "ancienne_cle" and self.retirees:
            cle = self.retirees[-1]
        j = jwt.encode(claims, cle.privee, algorithm=cle.alg, headers={"kid": cle.kid})
        if a == "signature":
            tete, corps, sig = j.split(".")
            brut = bytearray(base64.urlsafe_b64decode(sig + "=" * (-len(sig) % 4)))
            brut[len(brut) // 2] ^= 0x01
            j = f"{tete}.{corps}.{_b64(bytes(brut))}"
        return j

    def demarrer(self) -> FauxOIDC:
        self._fil = threading.Thread(target=self.serveur.serve_forever, daemon=True)
        self._fil.start()
        return self

    def arreter(self) -> None:
        self.serveur.shutdown()


class _Gestion(BaseHTTPRequestHandler):
    def log_message(self, *a):  # silencieux (et rien de secret n'est jamais écrit)
        pass

    @property
    def faux(self) -> FauxOIDC:
        return self.server.faux  # type: ignore[attr-defined]

    def _json(self, code: int, d: dict) -> None:
        b = json.dumps(d).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def _rediriger(self, url: str) -> None:
        self.send_response(302)
        self.send_header("Location", url)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _page(self, corps: str) -> None:
        b = (
            "<!doctype html><html lang=fr><head><meta charset=utf-8><title>Faux fournisseur</title>"
            "<style>body{font:15px system-ui;margin:40px auto;max-width:460px;color:#111}button{display:block;width:100%;margin:8px 0;"
            "padding:10px;font:inherit;cursor:pointer}.f{padding:8px 12px;background:#FFF3CD;border:1px solid #E5C76B;border-radius:6px}</style>"
            f"</head><body><p class=f>Fournisseur d'identité FACTICE (essai local).</p>{corps}</body></html>"
        ).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):  # noqa: N802
        u = urllib.parse.urlsplit(self.path)
        q = dict(urllib.parse.parse_qsl(u.query))
        f = self.faux
        if u.path == "/.well-known/openid-configuration":
            f.requetes.append({"chemin": u.path})
            e = f.emetteur
            return self._json(
                200,
                {
                    "issuer": e + "/autre" if f.attaque == "decouverte_iss" else e,
                    "authorization_endpoint": e + "/authorize",
                    "token_endpoint": e + "/token",
                    "jwks_uri": e + "/jwks",
                    "response_types_supported": ["code"],
                    "subject_types_supported": ["public"],
                    "id_token_signing_alg_values_supported": ["RS256", "ES256"],
                    "code_challenge_methods_supported": ["S256"],
                    "token_endpoint_auth_methods_supported": ["client_secret_basic", "client_secret_post"],
                    "scopes_supported": ["openid", "email", "profile"],
                },
            )
        if u.path == "/jwks":
            f.requetes.append({"chemin": u.path})
            return self._json(200, {"keys": [c.jwk() for c in f.cles]})
        if u.path == "/_controle":
            return self._json(200, f.etat())
        if u.path in ("/authorize", "/authorize/valider"):
            return self._autoriser(q, u.path.endswith("/valider"))
        self._json(404, {"error": "not_found"})

    def _autoriser(self, q: dict, valide: bool) -> None:
        f = self.faux
        f.requetes.append({"chemin": "/authorize", "params": {k: v for k, v in q.items() if k != "code_verifier"}})
        c = f.clients.get(q.get("client_id", ""))
        if c is None or q.get("redirect_uri") not in c["redirect_uris"]:
            # Jamais de redirection vers une adresse non enregistrée (RFC 6749 §4.1.2.1).
            return self._json(400, {"error": "invalid_request", "error_description": "client ou redirect_uri inconnu"})
        retour = q["redirect_uri"]
        sep = "&" if "?" in retour else "?"
        if q.get("response_type") != "code" or q.get("code_challenge_method") != "S256" or not q.get("code_challenge") or not q.get("nonce"):
            return self._rediriger(retour + sep + urllib.parse.urlencode({"error": "invalid_request", "state": q.get("state", "")}))
        email = q.get("_email") or f.identite
        u = f.utilisateurs.get(email or "")
        if u is None or u["suspendu"]:
            return self._rediriger(retour + sep + urllib.parse.urlencode({"error": "access_denied", "state": q.get("state", ""), "iss": f.emetteur}))
        if f.interactif and not valide:
            return self._page(
                f"<h1>Connexion</h1><p>Application : <b>{html.escape(q['client_id'])}</b></p>"
                f'<p>Compte : <b data-compte>{html.escape(email)}</b></p><form method=get action="/authorize/valider">'
                + "".join(f'<input type=hidden name="{html.escape(k)}" value="{html.escape(v)}">' for k, v in {**q, "_email": email}.items())
                + f"<button type=submit data-continuer>Se connecter en tant que {html.escape(email)}</button></form>"
            )
        code = secrets.token_urlsafe(24)
        with f.verrou:
            f.nonces.append(q["nonce"])
            f.codes[code] = {
                "client_id": q["client_id"],
                "redirect_uri": retour,
                "challenge": q["code_challenge"],
                "nonce": q["nonce"],
                "email": email,
                "expire": time.time() + 120,
            }
        self._rediriger(retour + sep + urllib.parse.urlencode({"code": code, "state": q.get("state", ""), "iss": f.emetteur}))

    def do_POST(self):  # noqa: N802
        f = self.faux
        n = int(self.headers.get("Content-Length") or 0)
        brut = self.rfile.read(n) if n else b""
        if self.path == "/_controle":
            return self._json(200, f.commander(json.loads(brut or b"{}")))
        if self.path != "/token":
            return self._json(404, {"error": "not_found"})
        q = dict(urllib.parse.parse_qsl(brut.decode()))
        client_id, secret, methode = q.get("client_id"), q.get("client_secret"), "client_secret_post" if "client_secret" in q else "none"
        auth = self.headers.get("Authorization", "")
        if auth.startswith("Basic "):
            try:
                cid, _, sec = base64.b64decode(auth[6:]).decode().partition(":")
            except ValueError:
                return self._json(401, {"error": "invalid_client"})
            client_id, secret, methode = urllib.parse.unquote(cid), urllib.parse.unquote(sec), "client_secret_basic"
        f.requetes.append({"chemin": "/token", "methode": methode, "client_id": client_id, "verifier": bool(q.get("code_verifier"))})
        c = f.clients.get(client_id or "")
        if c is None or (c["secret"] is not None and not (secret and hmac.compare_digest(secret.encode(), c["secret"].encode()))):
            return self._json(401, {"error": "invalid_client"})
        with f.verrou:
            code = f.codes.pop(q.get("code", ""), None)
        if q.get("grant_type") != "authorization_code" or code is None or code["expire"] < time.time() or code["client_id"] != client_id:
            return self._json(400, {"error": "invalid_grant"})
        if q.get("redirect_uri") != code["redirect_uri"]:
            return self._json(400, {"error": "invalid_grant", "error_description": "redirect_uri différent"})
        v = q.get("code_verifier", "")
        if not v or _b64(hashlib.sha256(v.encode()).digest()) != code["challenge"]:
            return self._json(400, {"error": "invalid_grant", "error_description": "PKCE : code_verifier refusé"})
        self._json(200, {"access_token": secrets.token_urlsafe(24), "token_type": "Bearer", "expires_in": 300, "id_token": f.jeton(code)})


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--port", type=int, default=18471)
    a = p.parse_args()
    faux = FauxOIDC(a.port)
    print(f"faux fournisseur OIDC sur {faux.emetteur}", flush=True)
    faux.serveur.serve_forever()
