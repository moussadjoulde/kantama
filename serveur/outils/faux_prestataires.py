"""Faux prestataires de paiement, locaux : Stripe (carte) et Djomy (mobile money). JAMAIS de vrai compte, de
vraie clé ni d'appel aux vrais services dans un essai.

Ils imitent ce que le central utilise, réponses ET webhooks signés, cas d'échec compris :
  Stripe  POST /v1/customers, POST /v1/checkout/sessions, GET /v1/checkout/sessions/{id},
          POST /v1/checkout/sessions/{id}/expire, POST /v1/payment_intents (prélèvement hors session),
          GET /v1/payment_intents/{id} ; clé « Bearer » exigée ; Idempotency-Key respectée ;
          page hébergée /payer/stripe/{id} (Payer, Carte refusée, Abandonner) ;
          webhooks signés `Stripe-Signature: t=…,v1=HMAC-SHA256(secret, "t.corps")`.
  Djomy   POST /v1/auth (X-API-KEY = clientId:HMAC-SHA256(clientId, clientSecret)), POST /v1/payments/gateway,
          GET /v1/payments/{id}/status ; page hébergée /payer/djomy/{id} (Payer, CAPTURED seulement, Échec,
          Annuler) ; webhooks signés `X-Webhook-Signature: v1:HMAC-SHA256(corps, clientSecret)`.
  Commandes d'essai (HTTP, sur le port de Stripe) : POST /controle/prelevement?issue=ok|refus,
          GET /controle/etat.

En processus (pytest) : FauxPrestataires(...) ; en ligne de commande (harnais navigateur) :
    python outils/faux_prestataires.py --port-stripe 18431 --port-djomy 18432 \\
        --webhook-stripe URL --webhook-djomy URL
Les secrets d'essai viennent de l'environnement (KANTAMA_STRIPE_CLE_SECRETE, KANTAMA_STRIPE_SECRET_WEBHOOK,
KANTAMA_DJOMY_CLIENT_ID, KANTAMA_DJOMY_CLIENT_SECRET), les mêmes que ceux du central d'essai.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import html
import json
import os
import secrets
import threading
import time
import urllib.parse
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def _hmac(secret: str, message: bytes) -> str:
    return hmac.new(secret.encode(), message, hashlib.sha256).hexdigest()


def _poster(url: str, corps: bytes, entetes: dict) -> int:
    req = urllib.request.Request(url, data=corps, method="POST", headers={"Content-Type": "application/json", **entetes})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code
    except OSError:
        return 0


def _page(titre: str, corps: str) -> bytes:
    return (
        f"<!doctype html><html lang=fr><head><meta charset=utf-8><title>{html.escape(titre)}</title>"
        "<style>body{font:15px system-ui;margin:40px auto;max-width:460px;color:#111}button{display:block;width:100%;margin:8px 0;"
        "padding:10px;font:inherit;cursor:pointer}.f{padding:8px 12px;background:#FFF3CD;border:1px solid #E5C76B;border-radius:6px}</style>"
        f"</head><body><p class=f>Prestataire FACTICE (essai local) : aucun paiement réel.</p>{corps}</body></html>"
    ).encode()


class _Base(BaseHTTPRequestHandler):
    faux: FauxPrestataires

    def log_message(self, *a):  # silencieux
        pass

    def _lire(self) -> bytes:
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def _json(self, code: int, d: dict) -> None:
        b = json.dumps(d).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def _html(self, b: bytes) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def _rediriger(self, url: str) -> None:
        self.send_response(303)
        self.send_header("Location", url)
        self.send_header("Content-Length", "0")
        self.end_headers()


# ── Stripe ──────────────────────────────────────────────────────────────────
class _Stripe(_Base):
    def _auth(self) -> bool:
        if self.headers.get("Authorization") != f"Bearer {self.faux.cle_stripe}":
            self.faux.refus_auth += 1
            self._json(401, {"error": {"type": "invalid_request_error", "message": "Invalid API Key provided."}})
            return False
        return True

    def do_GET(self):  # noqa: N802
        f = self.faux
        u = urllib.parse.urlparse(self.path)
        if u.path.startswith("/payer/stripe/"):
            sid = u.path.rsplit("/", 1)[-1]
            s = f.sessions.get(sid)
            if not s:
                return self._json(404, {})
            montant = f"{s['amount_total'] / 100:.2f} €".replace(".", ",")
            return self._html(
                _page(
                    "Stripe (factice)",
                    f"<h1>Payer {montant}</h1><p>{html.escape(s['name'])}</p><form method=post>"
                    "<button name=issue value=ok>Payer</button><button name=issue value=refus>Carte refusée</button>"
                    "<button name=issue value=abandon>Abandonner</button></form>",
                )
            )
        if u.path == "/controle/etat":
            return self._json(200, {"sessions": f.sessions, "intentions": f.intentions, "webhooks": f.webhooks_envoyes, "refus_auth": f.refus_auth})
        if not self._auth():
            return None
        if u.path.startswith("/v1/checkout/sessions/"):
            s = f.sessions.get(u.path.rsplit("/", 1)[-1])
            return self._json(200, s) if s else self._json(404, {"error": {"message": "No such checkout.session"}})
        if u.path.startswith("/v1/payment_intents/"):
            pi = f.intentions.get(u.path.rsplit("/", 1)[-1])
            return self._json(200, pi) if pi else self._json(404, {"error": {"message": "No such payment_intent"}})
        return self._json(404, {})

    def do_POST(self):  # noqa: N802
        f = self.faux
        u = urllib.parse.urlparse(self.path)
        brut = self._lire()
        form = {k: v[-1] for k, v in urllib.parse.parse_qs(brut.decode(), keep_blank_values=True).items()}
        if u.path.startswith("/payer/stripe/"):
            sid = u.path.rsplit("/", 1)[-1]
            s = f.sessions.get(sid)
            if not s:
                return self._json(404, {})
            issue = form.get("issue", "ok")
            if issue == "abandon":
                return self._rediriger(s["cancel_url"])
            f.stripe_payer(sid, issue)
            return self._rediriger(s["success_url"] if issue == "ok" else s["cancel_url"])
        if u.path == "/controle/prelevement":
            f.prelevement = urllib.parse.parse_qs(u.query).get("issue", ["ok"])[0]
            return self._json(200, {"prelevement": f.prelevement})
        if not self._auth():
            return None
        cle = self.headers.get("Idempotency-Key")
        if cle and cle in f.idempotence:
            code, d = f.idempotence[cle]
            return self._json(code, d)
        code, d = self._traiter(u.path, form)
        if cle:
            f.idempotence[cle] = (code, d)
        return self._json(code, d)

    def _traiter(self, chemin: str, form: dict) -> tuple[int, dict]:
        f = self.faux
        meta = {k[9:-1]: v for k, v in form.items() if k.startswith("metadata[")}
        if chemin == "/v1/customers":
            cid = "cus_" + secrets.token_hex(6)
            return 200, {"id": cid, "object": "customer", "name": form.get("name"), "metadata": meta}
        if chemin == "/v1/checkout/sessions":
            sid = "cs_test_" + secrets.token_hex(8)
            s = {
                "id": sid,
                "object": "checkout.session",
                "url": f"{f.url_stripe}/payer/stripe/{sid}",
                "status": "open",
                "payment_status": "unpaid",
                "amount_total": int(form["line_items[0][price_data][unit_amount]"]) * int(form.get("line_items[0][quantity]", "1")),
                "currency": form["line_items[0][price_data][currency]"],
                "customer": form.get("customer"),
                "client_reference_id": form.get("client_reference_id"),
                "metadata": meta,
                "pi_metadata": {k[32:-1]: v for k, v in form.items() if k.startswith("payment_intent_data[metadata][")},
                "payment_intent": None,
                "success_url": form["success_url"],
                "cancel_url": form["cancel_url"],
                "name": form.get("line_items[0][price_data][product_data][name]", ""),
                "setup_future_usage": form.get("payment_intent_data[setup_future_usage]"),
            }
            f.sessions[sid] = s
            return 200, {k: v for k, v in s.items() if k not in ("pi_metadata", "name")}
        if chemin.startswith("/v1/checkout/sessions/") and chemin.endswith("/expire"):
            s = f.sessions.get(chemin.split("/")[4])
            if not s or s["status"] != "open":
                return 400, {"error": {"message": "Only open sessions can be expired."}}
            s["status"] = "expired"
            return 200, s
        if chemin == "/v1/payment_intents":
            pid = "pi_" + secrets.token_hex(8)
            ok = f.prelevement == "ok" and form.get("payment_method") in f.moyens
            pi = {
                "id": pid,
                "object": "payment_intent",
                "amount": int(form["amount"]),
                "amount_received": int(form["amount"]) if ok else 0,
                "currency": form["currency"],
                "customer": form.get("customer"),
                "payment_method": form.get("payment_method"),
                "status": "succeeded" if ok else "requires_payment_method",
                "metadata": meta,
                "last_payment_error": None if ok else {"code": "card_declined", "message": "Your card was declined."},
            }
            f.intentions[pid] = pi
            f.envoyer_stripe("payment_intent.succeeded" if ok else "payment_intent.payment_failed", pi)
            if not ok:
                return 402, {"error": {"type": "card_error", "code": "card_declined", "message": "Your card was declined.", "payment_intent": pi}}
            return 200, pi
        return 404, {"error": {"message": "Unrecognized request URL"}}


# ── Djomy ───────────────────────────────────────────────────────────────────
class _Djomy(_Base):
    def _cle_ok(self) -> bool:
        return self.headers.get("X-API-KEY") == f"{self.faux.djomy_id}:{_hmac(self.faux.djomy_secret, self.faux.djomy_id.encode())}"

    def _auth(self) -> bool:
        if not self._cle_ok() or self.headers.get("Authorization") not in {f"Bearer {j}" for j in self.faux.jetons_djomy}:
            self.faux.refus_auth += 1
            self._json(401, {"success": False, "message": "Unauthorized"})
            return False
        return True

    def do_GET(self):  # noqa: N802
        f = self.faux
        u = urllib.parse.urlparse(self.path)
        if u.path.startswith("/payer/djomy/"):
            t = f.transactions.get(u.path.rsplit("/", 1)[-1])
            if not t:
                return self._json(404, {})
            return self._html(
                _page(
                    "Djomy (factice)",
                    f"<h1>Payer {t['amount']:,} GNF</h1><p>{html.escape(t['description'])}</p><form method=post>".replace(",", " ")
                    + "<button name=statut value=SUCCESS>Payer (Orange Money)</button><button name=statut value=CAPTURED>CAPTURED seulement</button>"
                    "<button name=statut value=FAILED>Échec</button><button name=statut value=annuler>Annuler</button></form>",
                )
            )
        if not self._auth():
            return None
        if u.path.startswith("/v1/payments/") and u.path.endswith("/status"):
            t = f.transactions.get(u.path.split("/")[3])
            if not t:
                return self._json(404, {"success": False, "message": "Transaction introuvable"})
            return self._json(200, {"success": True, "data": f.statut_djomy(t)})
        return self._json(404, {})

    def do_POST(self):  # noqa: N802
        f = self.faux
        u = urllib.parse.urlparse(self.path)
        brut = self._lire()
        if u.path.startswith("/payer/djomy/"):
            tx = u.path.rsplit("/", 1)[-1]
            t = f.transactions.get(tx)
            if not t:
                return self._json(404, {})
            statut = urllib.parse.parse_qs(brut.decode()).get("statut", ["SUCCESS"])[0]
            if statut == "annuler":
                return self._rediriger(t["cancelUrl"])
            f.djomy_payer(tx, statut)
            return self._rediriger(t["returnUrl"])
        if u.path == "/v1/auth":
            if not self._cle_ok():
                f.refus_auth += 1
                return self._json(401, {"success": False, "message": "Invalid API key"})
            j = secrets.token_urlsafe(24)
            f.jetons_djomy.add(j)
            return self._json(200, {"success": True, "data": {"accessToken": j, "expiresIn": 3600}})
        if not self._auth():
            return None
        if u.path == "/v1/payments/gateway":
            d = json.loads(brut or b"{}")
            tx = str(uuid.uuid4())
            f.transactions[tx] = {
                "transactionId": tx,
                "status": "CREATED",
                "amount": int(d["amount"]),
                "currency": "GNF",
                "merchantPaymentReference": d.get("merchantPaymentReference"),
                "returnUrl": d["returnUrl"],
                "cancelUrl": d["cancelUrl"],
                "description": d.get("description", ""),
                "countryCode": d.get("countryCode"),
            }
            return self._json(201, {"success": True, "data": {"transactionId": tx, "status": "CREATED", "redirectUrl": f"{f.url_djomy}/payer/djomy/{tx}"}})
        return self._json(404, {})


class FauxPrestataires:
    """Les deux faux prestataires, sur deux ports locaux, et leurs commandes d'essai."""

    def __init__(
        self,
        cle_stripe: str,
        secret_webhook_stripe: str,
        djomy_id: str,
        djomy_secret: str,
        webhook_stripe: str = "",
        webhook_djomy: str = "",
        port_stripe: int = 0,
        port_djomy: int = 0,
    ):
        self.cle_stripe, self.secret_webhook_stripe = cle_stripe, secret_webhook_stripe
        self.djomy_id, self.djomy_secret = djomy_id, djomy_secret
        self.webhook_stripe, self.webhook_djomy = webhook_stripe, webhook_djomy
        self.sessions: dict[str, dict] = {}
        self.intentions: dict[str, dict] = {}
        self.moyens: set[str] = set()  # cartes « gardées » (payment_method) utilisables hors session
        self.transactions: dict[str, dict] = {}
        self.jetons_djomy: set[str] = set()
        self.idempotence: dict[str, tuple[int, dict]] = {}
        self.webhooks_envoyes: list[dict] = []
        self.prelevement = "ok"
        self.refus_auth = 0
        self.webhooks_actifs = True
        self._verrou = threading.Lock()
        s = type("S", (_Stripe,), {"faux": self})
        d = type("D", (_Djomy,), {"faux": self})
        self.srv_stripe = ThreadingHTTPServer(("127.0.0.1", port_stripe), s)
        self.srv_djomy = ThreadingHTTPServer(("127.0.0.1", port_djomy), d)
        self.url_stripe = f"http://127.0.0.1:{self.srv_stripe.server_address[1]}"
        self.url_djomy = f"http://127.0.0.1:{self.srv_djomy.server_address[1]}"
        for srv in (self.srv_stripe, self.srv_djomy):
            threading.Thread(target=srv.serve_forever, daemon=True).start()

    def arreter(self) -> None:
        self.srv_stripe.shutdown()
        self.srv_djomy.shutdown()

    # ── Stripe ──
    def signer_stripe(self, corps: bytes, t: int | None = None, secret: str | None = None) -> str:
        t = int(time.time()) if t is None else t
        return f"t={t},v1={_hmac(secret or self.secret_webhook_stripe, f'{t}.'.encode() + corps)}"

    def evenement_stripe(self, type_: str, objet: dict) -> bytes:
        return json.dumps({"id": "evt_" + secrets.token_hex(8), "object": "event", "type": type_, "created": int(time.time()), "data": {"object": objet}}).encode()

    def envoyer_stripe(self, type_: str, objet: dict, attendre: bool = False) -> None:
        if not (self.webhook_stripe and self.webhooks_actifs):
            return
        corps = self.evenement_stripe(type_, objet)

        def go():
            code = _poster(self.webhook_stripe, corps, {"Stripe-Signature": self.signer_stripe(corps)})
            with self._verrou:
                self.webhooks_envoyes.append({"prestataire": "stripe", "type": type_, "statut": code})

        threading.Thread(target=go, daemon=True).start() if not attendre else go()

    def stripe_payer(self, sid: str, issue: str = "ok") -> dict:
        """Ce que fait la page hébergée : paiement accepté (carte gardée chez « Stripe ») ou refusé."""
        s = self.sessions[sid]
        pid = "pi_" + secrets.token_hex(8)
        pm = "pm_" + secrets.token_hex(6)
        ok = issue == "ok"
        pi = {
            "id": pid,
            "object": "payment_intent",
            "amount": s["amount_total"],
            "amount_received": s["amount_total"] if ok else 0,
            "currency": s["currency"],
            "customer": s["customer"],
            "payment_method": pm,
            "status": "succeeded" if ok else "requires_payment_method",
            "metadata": s["pi_metadata"],
            "last_payment_error": None if ok else {"code": "card_declined", "message": "Your card was declined."},
        }
        self.intentions[pid] = pi
        s["payment_intent"] = pid
        if ok:
            self.moyens.add(pm)
            s["status"], s["payment_status"] = "complete", "paid"
            self.envoyer_stripe("checkout.session.completed", {k: v for k, v in s.items() if k not in ("pi_metadata", "name")})
        else:
            self.envoyer_stripe("payment_intent.payment_failed", pi)
        return pi

    # ── Djomy ──
    def statut_djomy(self, t: dict) -> dict:
        d = {k: t[k] for k in ("transactionId", "status", "currency", "merchantPaymentReference")}
        if t["status"] in ("SUCCESS", "CAPTURED"):
            frais = t["amount"] * 2 // 100
            d.update(paidAmount=t["amount"], receivedAmount=t["amount"] - frais, fees=frais)
        return d

    def signer_djomy(self, corps: bytes, secret: str | None = None) -> str:
        return f"v1:{_hmac(secret or self.djomy_secret, corps)}"

    def evenement_djomy(self, type_: str, t: dict) -> bytes:
        return json.dumps({"eventId": str(uuid.uuid4()), "eventType": type_, "message": type_, "data": self.statut_djomy(t), "timestamp": int(time.time())}).encode()

    def envoyer_djomy(self, type_: str, t: dict, attendre: bool = False) -> None:
        if not (self.webhook_djomy and self.webhooks_actifs):
            return
        corps = self.evenement_djomy(type_, t)

        def go():
            code = _poster(self.webhook_djomy, corps, {"X-Webhook-Signature": self.signer_djomy(corps)})
            with self._verrou:
                self.webhooks_envoyes.append({"prestataire": "djomy", "type": type_, "statut": code})

        threading.Thread(target=go, daemon=True).start() if not attendre else go()

    def djomy_payer(self, tx: str, statut: str = "SUCCESS") -> None:
        """Ce que fait la passerelle : SUCCESS, FAILED, ou CAPTURED (qui n'est PAS un succès : le webhook
        annonce pourtant « payment.success », pour éprouver la règle « jamais sur la foi du webhook »)."""
        t = self.transactions[tx]
        t["status"] = statut
        self.envoyer_djomy("payment.failed" if statut == "FAILED" else "payment.success", t)


def main() -> None:
    p = argparse.ArgumentParser(description="Faux Stripe et faux Djomy locaux, pour les essais.")
    p.add_argument("--port-stripe", type=int, required=True)
    p.add_argument("--port-djomy", type=int, required=True)
    p.add_argument("--webhook-stripe", default="")
    p.add_argument("--webhook-djomy", default="")
    a = p.parse_args()
    e = os.environ
    f = FauxPrestataires(
        e["KANTAMA_STRIPE_CLE_SECRETE"],
        e["KANTAMA_STRIPE_SECRET_WEBHOOK"],
        e["KANTAMA_DJOMY_CLIENT_ID"],
        e["KANTAMA_DJOMY_CLIENT_SECRET"],
        a.webhook_stripe,
        a.webhook_djomy,
        a.port_stripe,
        a.port_djomy,
    )
    print(json.dumps({"stripe": f.url_stripe, "djomy": f.url_djomy}), flush=True)
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        f.arreter()


if __name__ == "__main__":
    main()
