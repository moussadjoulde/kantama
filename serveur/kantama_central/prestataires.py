"""Prestataires de paiement (facturation, lot C, docs/protocole-central-agent.md §41).

Une interface générique, deux implémentations :
  - Stripe (carte, euros) : page de paiement hébergée (Checkout), aucun numéro de carte ne passe par Kantama ;
    le moyen de paiement reste chez Stripe, qui ne nous rend qu'un identifiant pour le prélèvement suivant ;
  - Djomy (mobile money, francs guinéens) : passerelle hébergée (Orange Money, MTN MoMo…).

Règles communes, sans exception :
  - un paiement n'est JAMAIS validé sur la foi d'un webhook ou d'un retour de navigateur : `verifier()` relit
    la transaction chez le prestataire, avec nos identifiants, et c'est cette réponse seule qui compte ;
  - Djomy : seul `SUCCESS` vaut paiement (`CAPTURED` n'est pas un succès) ; le montant net de frais
    (`receivedAmount`) est gardé à part, le montant payé (`paidAmount`) est comparé à la facture ;
  - un webhook sans signature valide est refusé (Stripe : `Stripe-Signature`, HMAC-SHA256 de « t.corps »,
    horodatage tenu dans une fenêtre ; Djomy : `X-Webhook-Signature: v1:<HMAC-SHA256 du corps>`) ;
  - les secrets viennent de l'environnement (KANTAMA_STRIPE_*, KANTAMA_DJOMY_*) et ne sortent jamais d'ici :
    ni en base, ni au journal, ni dans un message d'erreur, ni dans les traces ;
  - l'adresse de chaque prestataire est réglable : les essais la pointent vers des serveurs factices locaux
    (serveur/outils/faux_prestataires.py), jamais vers les vrais services.
"""

from __future__ import annotations

import contextlib
import hashlib
import hmac
import json
import logging
import time
from dataclasses import dataclass, field

import httpx

from .config import reglages

log = logging.getLogger("kantama.facturation")


class ErreurPrestataire(Exception):
    """Le prestataire n'a pas répondu comme attendu. Le message est en français et ne contient aucun secret."""


class SignatureInvalide(Exception):
    pass


@dataclass
class Session:
    reference: str  # session Checkout (cs_…) ou transaction Djomy
    url: str  # page hébergée du prestataire, où le navigateur est redirigé
    intention: str | None = None


@dataclass
class Verification:
    """Ce que le prestataire dit de la transaction, relu par nous. `etat` : paye, en_attente ou echoue."""

    etat: str
    montant: int | None = None
    devise: str | None = None
    recu: int | None = None
    paiement: str | None = None  # notre identifiant de paiement, tel que le prestataire nous le rend
    statut: str = ""
    intention: str | None = None
    client: str | None = None
    moyen_enregistre: str | None = None
    detail: str = ""


@dataclass
class Evenement:
    id: str
    type: str
    paiement: str | None = None  # notre identifiant (métadonnées)
    reference: str | None = None  # identifiant du prestataire
    brut: dict = field(default_factory=dict)


def _hmac(secret: str, message: bytes) -> str:
    return hmac.new(secret.encode(), message, hashlib.sha256).hexdigest()


def _erreur(nom: str, r: httpx.Response) -> ErreurPrestataire:
    # Jamais le corps ni les en-têtes de la requête (ils portent nos identifiants) : le statut et le message
    # que le prestataire renvoie, tronqué.
    message = ""
    try:
        d = r.json()
        message = str((d.get("error") or {}).get("message") or d.get("message") or "")[:160]
    except ValueError:
        pass
    log.warning("%s : réponse %s", nom, r.status_code)
    return ErreurPrestataire(f"{nom} a refusé la demande (HTTP {r.status_code}){' : ' + message if message else ''}.")


# ── Stripe ──────────────────────────────────────────────────────────────────
class Stripe:
    nom = "stripe"
    libelle = "Stripe"
    moyen = "carte"
    devise = "EUR"

    def disponible(self) -> bool:
        r = reglages()
        return bool(r.stripe_cle_secrete and r.stripe_secret_webhook)

    def _client(self) -> httpx.AsyncClient:
        r = reglages()
        return httpx.AsyncClient(
            base_url=r.stripe_url.rstrip("/"),
            timeout=r.prestataire_delai_s,
            follow_redirects=False,
            headers={"Authorization": f"Bearer {r.stripe_cle_secrete}", "User-Agent": "Kantama-Central/1", "Stripe-Version": "2024-06-20"},
        )

    async def _post(self, chemin: str, donnees: dict, cle: str | None = None) -> dict:
        async with self._client() as c:
            try:
                r = await c.post(chemin, data=donnees, headers={"Idempotency-Key": cle} if cle else None)
            except httpx.HTTPError as e:
                raise ErreurPrestataire(f"Stripe injoignable ({type(e).__name__}).") from None
        if r.status_code >= 400:
            # Un refus de carte (402) rend l'intention de paiement : on la garde pour la revérifier.
            try:
                pi = ((r.json().get("error") or {}).get("payment_intent") or {}).get("id")
            except ValueError:
                pi = None
            e = _erreur("Stripe", r)
            e.intention = pi  # type: ignore[attr-defined]
            raise e
        return r.json()

    async def _get(self, chemin: str, params: dict | None = None) -> dict:
        async with self._client() as c:
            try:
                r = await c.get(chemin, params=params)
            except httpx.HTTPError as e:
                raise ErreurPrestataire(f"Stripe injoignable ({type(e).__name__}).") from None
        if r.status_code >= 400:
            raise _erreur("Stripe", r)
        return r.json()

    async def client(self, espace_id: str, nom: str) -> str:
        d = await self._post("/v1/customers", {"name": nom, "metadata[espace]": espace_id}, cle=f"client-{espace_id}")
        return d["id"]

    async def creer(self, *, paiement_id: str, facture_id: str, espace_id: str, montant: int, libelle: str, retour_ok: str, retour_abandon: str, client: str) -> Session:
        donnees = {
            "mode": "payment",
            "customer": client,
            "client_reference_id": paiement_id,
            "payment_method_types[0]": "card",
            "line_items[0][quantity]": "1",
            "line_items[0][price_data][currency]": "eur",
            "line_items[0][price_data][unit_amount]": str(montant),
            "line_items[0][price_data][product_data][name]": libelle,
            "success_url": retour_ok,
            "cancel_url": retour_abandon,
            "metadata[paiement]": paiement_id,
            "metadata[facture]": facture_id,
            "metadata[espace]": espace_id,
            # Carte gardée CHEZ STRIPE pour l'échéance suivante (nous n'en recevons qu'un identifiant).
            "payment_intent_data[setup_future_usage]": "off_session",
            "payment_intent_data[metadata][paiement]": paiement_id,
            "payment_intent_data[metadata][facture]": facture_id,
        }
        d = await self._post("/v1/checkout/sessions", donnees, cle=f"checkout-{paiement_id}")
        if not d.get("id") or not str(d.get("url", "")).startswith(("https://", "http://")):
            raise ErreurPrestataire("Stripe n'a pas rendu de page de paiement.")
        return Session(reference=d["id"], url=d["url"])

    async def prelever(self, *, paiement_id: str, facture_id: str, montant: int, client: str, moyen: str) -> str | None:
        """Échéance : prélèvement hors session sur la carte gardée chez Stripe. Renvoie l'intention à revérifier
        (y compris après un refus) ; lève ErreurPrestataire si rien n'a été créé."""
        donnees = {
            "amount": str(montant),
            "currency": "eur",
            "customer": client,
            "payment_method": moyen,
            "off_session": "true",
            "confirm": "true",
            "metadata[paiement]": paiement_id,
            "metadata[facture]": facture_id,
        }
        try:
            d = await self._post("/v1/payment_intents", donnees, cle=f"prelevement-{paiement_id}")
        except ErreurPrestataire as e:
            if getattr(e, "intention", None):
                return e.intention  # type: ignore[attr-defined]
            raise
        return d.get("id")

    def _lire_intention(self, pi: dict, v: Verification) -> Verification:
        v.intention = pi.get("id")
        statut = pi.get("status", "")
        v.statut = v.statut or statut
        v.montant = pi.get("amount_received") if statut == "succeeded" else pi.get("amount")
        v.devise = str(pi.get("currency", "")).upper() or v.devise
        v.paiement = v.paiement or (pi.get("metadata") or {}).get("paiement")
        pm = pi.get("payment_method")
        v.moyen_enregistre = pm.get("id") if isinstance(pm, dict) else pm
        cl = pi.get("customer")
        v.client = cl.get("id") if isinstance(cl, dict) else cl
        erreur = (pi.get("last_payment_error") or {}).get("message")
        if statut == "succeeded":
            v.etat = "paye"
        elif statut in ("requires_payment_method", "canceled"):
            v.etat, v.detail = "echoue", str(erreur or "paiement refusé par la banque")[:200]
        elif statut == "requires_action":
            v.etat, v.detail = "echoue", "la banque demande une authentification : réglez la facture depuis la console"
        else:
            v.etat = "en_attente"
        return v

    async def verifier(self, *, reference: str | None, intention: str | None) -> Verification:
        if intention and not reference:  # prélèvement hors session
            return self._lire_intention(await self._get(f"/v1/payment_intents/{intention}"), Verification(etat="en_attente"))
        s = await self._get(f"/v1/checkout/sessions/{reference}")
        v = Verification(etat="en_attente", statut=f"{s.get('status')}/{s.get('payment_status')}", paiement=(s.get("metadata") or {}).get("paiement"))
        v.montant, v.devise = s.get("amount_total"), str(s.get("currency", "")).upper()
        pi = s.get("payment_intent")
        if s.get("status") == "expired":
            v.etat, v.detail = "echoue", "page de paiement expirée sans paiement"
            return v
        if s.get("status") == "complete" and s.get("payment_status") == "paid" and pi:
            # La session dit « payé » : on relit encore l'intention de paiement elle-même.
            pid = pi.get("id") if isinstance(pi, dict) else pi
            w = self._lire_intention(await self._get(f"/v1/payment_intents/{pid}"), Verification(etat="en_attente", statut=v.statut, paiement=v.paiement))
            if w.paiement != v.paiement:
                w.etat, w.detail = "en_attente", "intention de paiement d'une autre facture"
            return w
        if pi:
            pid = pi.get("id") if isinstance(pi, dict) else pi
            w = self._lire_intention(await self._get(f"/v1/payment_intents/{pid}"), Verification(etat="en_attente", statut=v.statut, paiement=v.paiement))
            if w.etat == "echoue":
                return w
            v.intention = w.intention
        return v

    async def expirer(self, reference: str) -> None:
        # Déjà payée, déjà expirée : sans importance (un paiement tardif est rattrapé à la revérification).
        with contextlib.suppress(ErreurPrestataire):
            await self._post(f"/v1/checkout/sessions/{reference}/expire", {})

    def lire_webhook(self, corps: bytes, entetes: dict[str, str]) -> Evenement:
        """Vérifie `Stripe-Signature` (t=…,v1=…) : HMAC-SHA256 de « t.corps » avec le secret du webhook ;
        horodatage à ±KANTAMA_WEBHOOK_TOLERANCE_S. Lève SignatureInvalide sinon."""
        r = reglages()
        sig = entetes.get("stripe-signature", "")
        parts: dict[str, list[str]] = {}
        for morceau in sig.split(","):
            k, _, val = morceau.strip().partition("=")
            parts.setdefault(k, []).append(val)
        try:
            t = int((parts.get("t") or [""])[0])
        except ValueError:
            raise SignatureInvalide("horodatage absent") from None
        if abs(time.time() - t) > r.webhook_tolerance_s:
            raise SignatureInvalide("horodatage hors de la fenêtre")
        attendue = _hmac(r.stripe_secret_webhook, f"{t}.".encode() + corps)
        if not any(hmac.compare_digest(attendue, v) for v in parts.get("v1", [])):
            raise SignatureInvalide("signature invalide")
        try:
            d = json.loads(corps)
        except ValueError:
            raise SignatureInvalide("corps illisible") from None
        o = ((d.get("data") or {}).get("object")) or {}
        return Evenement(id=str(d.get("id", "")), type=str(d.get("type", "")), paiement=(o.get("metadata") or {}).get("paiement"), reference=o.get("id"), brut=d)


# ── Djomy ───────────────────────────────────────────────────────────────────
class Djomy:
    nom = "djomy"
    libelle = "Djomy"
    moyen = "mobile_money"
    devise = "GNF"
    _jetons: dict[tuple[str, str], tuple[str, float]] = {}  # (adresse, client) → (jeton d'accès, échéance)

    def disponible(self) -> bool:
        r = reglages()
        return bool(r.djomy_client_id and r.djomy_client_secret)

    def _api_key(self) -> str:
        r = reglages()
        # X-API-KEY : « clientId:HMAC-SHA256(clientId, clé = clientSecret) » en hexadécimal.
        return f"{r.djomy_client_id}:{_hmac(r.djomy_client_secret, r.djomy_client_id.encode())}"

    def _http(self) -> httpx.AsyncClient:
        r = reglages()
        return httpx.AsyncClient(base_url=r.djomy_url.rstrip("/"), timeout=r.prestataire_delai_s, follow_redirects=False, headers={"User-Agent": "Kantama-Central/1"})

    async def _jeton_acces(self, c: httpx.AsyncClient) -> str:
        r0 = reglages()
        cle = (r0.djomy_url, r0.djomy_client_id)
        if (j := Djomy._jetons.get(cle)) and j[1] > time.time():
            return j[0]
        try:
            r = await c.post("/v1/auth", json={}, headers={"X-API-KEY": self._api_key()})
        except httpx.HTTPError as e:
            raise ErreurPrestataire(f"Djomy injoignable ({type(e).__name__}).") from None
        if r.status_code >= 400:
            raise _erreur("Djomy", r)
        d = r.json()
        d = d.get("data", d)
        jeton = d.get("accessToken")
        if not jeton:
            raise ErreurPrestataire("Djomy n'a pas rendu de jeton d'accès.")
        Djomy._jetons[cle] = (jeton, time.time() + max(30, int(d.get("expiresIn") or 300) - 30))
        return jeton

    async def _appel(self, methode: str, chemin: str, corps: dict | None = None) -> dict:
        async with self._http() as c:
            jeton = await self._jeton_acces(c)
            try:
                r = await c.request(methode, chemin, json=corps, headers={"X-API-KEY": self._api_key(), "Authorization": f"Bearer {jeton}"})
            except httpx.HTTPError as e:
                raise ErreurPrestataire(f"Djomy injoignable ({type(e).__name__}).") from None
        if r.status_code == 401:
            Djomy._jetons.clear()
        if r.status_code >= 400:
            raise _erreur("Djomy", r)
        d = r.json()
        return d.get("data", d) if isinstance(d, dict) else {}

    async def creer(
        self, *, paiement_id: str, facture_id: str, espace_id: str, montant: int, libelle: str, retour_ok: str, retour_abandon: str, client: str = ""
    ) -> Session:
        d = await self._appel(
            "POST",
            "/v1/payments/gateway",
            {
                "amount": montant,
                "countryCode": reglages().djomy_pays,
                "description": libelle[:120],
                "merchantPaymentReference": paiement_id,
                "returnUrl": retour_ok,
                "cancelUrl": retour_abandon,
                "metadata": {"facture": facture_id, "espace": espace_id},
            },
        )
        ref, url = d.get("transactionId"), d.get("redirectUrl") or d.get("paymentUrl")
        if not ref or not str(url or "").startswith(("https://", "http://")):
            raise ErreurPrestataire("Djomy n'a pas rendu de page de paiement.")
        return Session(reference=str(ref), url=str(url))

    async def verifier(self, *, reference: str | None, intention: str | None = None) -> Verification:
        d = await self._appel("GET", f"/v1/payments/{reference}/status")
        statut = str(d.get("status", "")).upper()
        v = Verification(etat="en_attente", statut=statut, paiement=d.get("merchantPaymentReference"), devise=str(d.get("currency") or "GNF").upper())
        v.montant = int(d["paidAmount"]) if d.get("paidAmount") is not None else None
        v.recu = int(d["receivedAmount"]) if d.get("receivedAmount") is not None else None
        if statut == "SUCCESS":  # SEUL succès : CAPTURED, PENDING, REDIRECTED… restent en attente
            v.etat = "paye"
        elif statut in ("FAILED", "CANCELLED", "CANCELED", "EXPIRED", "REJECTED"):
            v.etat, v.detail = "echoue", f"paiement mobile money {statut.lower()}"
        return v

    async def expirer(self, reference: str) -> None:
        return None  # pas d'annulation côté Djomy : un paiement tardif est rattrapé à la revérification

    def lire_webhook(self, corps: bytes, entetes: dict[str, str]) -> Evenement:
        """Vérifie `X-Webhook-Signature: v1:<HMAC-SHA256(corps, clé = clientSecret)>`."""
        sig = entetes.get("x-webhook-signature", "")
        version, _, valeur = sig.partition(":")
        attendue = _hmac(reglages().djomy_client_secret, corps)
        if version != "v1" or not hmac.compare_digest(attendue, valeur):
            raise SignatureInvalide("signature invalide")
        try:
            d = json.loads(corps)
        except ValueError:
            raise SignatureInvalide("corps illisible") from None
        o = d.get("data") or {}
        return Evenement(
            id=str(d.get("eventId", "")), type=str(d.get("eventType", "")), paiement=o.get("merchantPaymentReference"), reference=o.get("transactionId"), brut=d
        )


STRIPE = Stripe()
DJOMY = Djomy()
PAR_NOM: dict[str, Stripe | Djomy] = {"stripe": STRIPE, "djomy": DJOMY}
PAR_MOYEN: dict[str, Stripe | Djomy] = {"carte": STRIPE, "mobile_money": DJOMY}
