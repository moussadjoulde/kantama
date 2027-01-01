"""Réglages du serveur central, lus dans l'environnement (préfixe KANTAMA_)."""

from __future__ import annotations

import re
from functools import lru_cache

from pydantic import field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Reglages(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="KANTAMA_", env_file=".env", extra="ignore")

    base_url: str = "postgresql+asyncpg://kantama:kantama@127.0.0.1:5510/kantama"
    # Premier démarrage : l'adresse publique de Kantama (« https://kantama.maison.fr »)
    # suffit. Le RP ID des passkeys, les origines, les cookies sécurisés et les adresses de la console, du central et de
    # la réception en découlent ; un réglage posé explicitement garde la main. Vide : chaque réglage se pose à part.
    adresse: str = ""
    # Dossier des données (volume persistant, ex. /data) : les secrets internes absents de l'environnement (clés de
    # chiffrement des canaux et du SSO) y sont créés au premier démarrage puis relus (fichier secrets.json, 0600).
    # Vide : rien n'est créé, ces clés se posent dans l'environnement comme avant.
    donnees: str = ""
    # Offre (2027-01-01, remplace D411 pour kantama.app) : « libre » (défaut, tout central auto-hébergé) = une seule
    # formule sans limite, ni essai ni paiement ; « payante » (kantama.app) = formules Solo, Équipe, Entreprise,
    # essai, facturation Stripe et Djomy, commerce du back-office.
    offre: str = "libre"

    @model_validator(mode="after")
    def _premier_demarrage(self) -> Reglages:
        if self.adresse:
            _depuis_adresse(self)
        if self.donnees:
            _secrets_du_dossier(self)
        return self

    # Relying party WebAuthn : l'agent épingle les mêmes valeurs (policy remise à l'enrôlement).
    rp_id: str = "localhost"
    rp_nom: str = "Kantama"
    origines: list[str] = ["http://localhost:3000"]
    # Changement de domaine principal (kantama.kaloumshop.example → kantama.app) : domaines principaux PRÉCÉDENTS encore
    # servis pendant la transition, [{"rp_id": "…", "origines": ["https://…"]}]. Sur leur hôte, les passkeys de CE
    # domaine ouvrent une session et signent ; les nouvelles passkeys se créent sur le principal (rp_id). Retiré de
    # la liste, l'ancien hôte répond 421 (voir domaines.py et production/LISEZMOI.md).
    rp_anciens: list[dict] = []
    # Adresse du central telle que l'AGENT la joint (HTTP + WebSocket sortants), reprise dans la commande d'enrôlement.
    url_publique: str = "http://127.0.0.1:8180"
    session_duree_s: int = 12 * 3600
    # Back-office opérateur (/operateur) : adresses e-mail des exploitants de la plateforme. Vide : back-office désactivé
    # (toutes ses routes répondent 404). Un opérateur gère la PLATEFORME (espaces, comptes, réglages), jamais les serveurs
    # des clients : il ne lit aucun secret, ne signe aucun ordre au nom d'un espace.
    operateurs: list[str] = []
    cookie_securise: bool = False  # True en production (HTTPS)
    code_duree_s: int = 15 * 60
    code_tentatives_max: int = 5
    defi_duree_s: int = 5 * 60
    battement_s: int = 15
    horloge_tolerance_s: int = 60
    # Lot 5 : surveillance (docs/protocole-central-agent.md §9).
    sonde_echecs: int = 3  # échecs consécutifs avant d'ouvrir une alerte
    muet_s: int = 45  # sans battement depuis plus longtemps : alerte « agent muet » (3 battements)
    surveillance_s: int = 15  # période des règles évaluées par le central (agents muets, réveils, purge)
    # Lot M (§51) : période de la passe des budgets (changement de mois, anomalies d'un jour à l'autre) ; 0 : jamais par la
    # boucle (essais : l'horloge est injectée). Un coût relevé ou saisi réévalue aussitôt les budgets de son espace.
    budgets_s: int = 600
    cert_alerte_j: int = 14  # certificat : alerte (ambre) à 14 jours de l'échéance…
    cert_panne_j: int = 3  # … panne (rouge) à 3 jours, ou expiré
    webhook_delai_s: float = 5.0
    webhook_essais: list[float] = [2.0, 10.0]  # attentes avant la 2e et la 3e tentative
    # Adresses privées ou locales et http:// refusés pour un webhook (le central ne doit pas servir de
    # relais vers son propre réseau). Activé seulement pour les essais et un central auto-hébergé.
    webhook_reseau_local: bool = False
    # §67 : sondes extérieures (le central interroge les adresses publiques des projets) : période de la boucle ;
    # adresses locales permises seulement pour les essais.
    sondes_ext_s: int = 15
    sondes_ext_reseau_local: bool = False
    # Lot 5 : adresse publique par laquelle les APPLICATIONS joignent le central (URL des signaux des tâches
    # planifiées, DSN des erreurs). Vide : url_publique.
    url_reception: str = ""
    # Erreurs au format Sentry (docs/protocole-central-agent.md §13).
    erreur_corps_max: int = 1024 * 1024  # octets d'une requête, avant ET après décompression
    erreur_evenement_max: int = 256 * 1024  # octets d'un événement (au-delà : refusé, 413)
    erreur_debit_min: int = 300  # événements par minute et par projet (au-delà : 429)
    erreur_recrudescence: int = 100  # occurrences d'une même erreur en une heure → alerte aggravée (panne)
    erreur_retention_j: int = 30  # occurrences gardées (échantillon)
    erreur_groupe_retention_j: int = 90  # erreur sans occurrence depuis : oubliée
    # Lot 6 : serveur MCP pour les assistants (docs/protocole-central-agent.md §20).
    url_console: str = ""  # adresse de la console (liens « relire et signer ») ; vide : première origine
    url_mcp: str = ""  # adresse du point MCP telle que la joignent les assistants ; vide : url_publique + /mcp
    mcp_origines: list[str] = []  # en-tête Origin accepté (navigateurs) ; absent : accepté, présent et inconnu : 403
    mcp_appels_min: int = 240  # requêtes MCP par minute et par jeton (au-delà : 429)
    mcp_preparations_min: int = 10  # ordres préparés par minute et par jeton
    mcp_brouillons_max: int = 5  # ordres préparés par un même jeton qui attendent encore une signature
    # App mobile (docs/protocole-central-agent.md §32-§35). Adresse du central telle que le TÉLÉPHONE la
    # joint (mise dans le QR de liaison) ; vide : la console (qui relaie /v1 au central).
    url_mobile: str = ""
    liaison_duree_s: int = 300  # ticket de liaison : 5 minutes, usage unique
    liaison_essais_min: int = 20  # tickets présentés par adresse IP et par quart d'heure (au-delà : 429)
    # Notifications par l'API Expo Push (jamais le contenu d'un ordre). Adresse configurable : les essais
    # la pointent vers un serveur factice local, jamais vers le vrai service.
    push_url: str = "https://exp.host/--/api/v2/push/send"
    push_jeton: str = ""  # jeton d'accès Expo (facultatif : « Enhanced Security for Push Notifications »)
    push_delai_s: float = 5.0
    push_actif: bool = True
    # Formules (§36) : durée de l'essai Équipe (une fois par espace, sans moyen de paiement).
    essai_duree_s: int = 14 * 86400
    # Équipe (lot B, §37) : invitation d'un membre, code à usage unique valable 48 h.
    invitation_duree_s: int = 48 * 3600
    # Facturation (lot C, §41). Prix publiés (page Tarifs), en centimes d'euro, par membre actif.
    prix_eur_membre_mois: int = 1900
    prix_eur_membre_an: int = 19000
    # Prix en francs guinéens : un RÉGLAGE, jamais une conversion. 0 (défaut) : paiement en GNF indisponible
    # pour ce rythme. KANTAMA_PRIX_GNF_MEMBRE_MOIS, KANTAMA_PRIX_GNF_MEMBRE_AN.
    prix_gnf_membre_mois: int = 0
    prix_gnf_membre_an: int = 0
    # Jours de grâce après une échéance impayée : l'espace garde sa formule, puis revient à Solo (programmé).
    facture_grace_j: int = 7
    # Cycle de vie (lot D, §42) : après la résiliation, lecture seule (consultation, export) pendant ces jours,
    # puis suppression définitive des données de l'espace (les factures restent : obligation légale).
    lecture_seule_j: int = 30
    # Mentions de l'émetteur des factures : VIDES par défaut (rien d'inventé) ; vides, la facture le dit.
    facture_emetteur_nom: str = ""
    facture_emetteur_adresse: str = ""
    facture_emetteur_numero_fiscal: str = ""
    facture_emetteur_contact: str = ""
    # Carte : Stripe (Checkout). Secrets lus dans l'environnement, jamais en base ni dans les journaux.
    # Sans clé secrète ET secret de webhook : carte indisponible. L'adresse se règle pour les essais (factice).
    stripe_cle_secrete: str = ""
    stripe_secret_webhook: str = ""
    stripe_url: str = "https://api.stripe.com"
    # Mobile money en GNF : Djomy (passerelle de paiement). Sans identifiants : indisponible.
    djomy_client_id: str = ""
    djomy_client_secret: str = ""
    djomy_url: str = "https://api.djomy.africa"
    djomy_pays: str = "GN"
    prestataire_delai_s: float = 10.0
    # Tolérance d'horodatage d'un webhook Stripe (rejeu).
    webhook_tolerance_s: int = 300
    # Domaine et marque personnalisés (lot E, §43). Hôtes servis comme la console PRINCIPALE, en plus de ceux
    # de KANTAMA_ORIGINES, KANTAMA_URL_CONSOLE et KANTAMA_URL_MOBILE ; tout autre hôte doit être le domaine
    # vérifié et activé d'un espace, sinon 421 (pas d'injection d'en-tête Host).
    hotes_principaux: list[str] = []
    # Origine WebAuthn d'un domaine personnalisé ({domaine} remplacé). Production : https. Essais : http sur un
    # sous-domaine de localhost (KANTAMA_DOMAINE_ORIGINE_MODELE=http://{domaine}:3360).
    domaine_origine_modele: str = "https://{domaine}"
    # Cible du CNAME à donner au client (l'hôte que l'opérateur sert) ; vide : l'hôte de la console principale.
    domaine_cible: str = ""
    # Résolveur DNS de la vérification (enregistrement TXT _kantama.<domaine>). Vide : celui du système. Les
    # essais le pointent vers un faux serveur DNS local (outils/faux_dns.py), jamais vers un DNS public.
    dns_serveurs: list[str] = []
    dns_port: int = 53
    dns_delai_s: float = 5.0
    # Domaines en *.localhost acceptés (essais seulement : ils résolvent vers la machine elle-même).
    domaines_localhost: bool = False
    # Ticket d'arrivée sur le domaine personnalisé (usage unique, haché) ; logo de la marque (octets).
    arrivee_duree_s: int = 300
    marque_logo_max: int = 100 * 1024
    # Authentification unique (lot F, §44) : OIDC, pour ENTRER dans la console, jamais pour signer.
    # Clé de chiffrement des secrets clients des fournisseurs (32 octets en base64url, AES-256-GCM). Vide : un
    # secret client ne peut pas être enregistré (503) ; un fournisseur sans secret (client public + PKCE) reste
    # possible. Jamais en base, jamais dans les journaux.
    sso_cle: str = ""
    # Lot N4 (§56) : clé de chiffrement des adresses des canaux de notification (Telegram, Slack, Discord, webhook), 32 octets
    # en base64url (AES-256-GCM). Vide : aucun canal ne peut être créé (503). Jamais en base, jamais dans les journaux.
    canaux_cle: str = ""
    # Essais seulement : base locale remplaçant l'adresse fixe d'un service ({"telegram": "http://127.0.0.1:18…"}).
    canaux_essais: dict[str, str] = {}
    sso_tentative_duree_s: int = 600  # aller-retour chez le fournisseur (state, nonce, PKCE), usage unique
    sso_session_duree_s: int = 8 * 3600  # durée d'une session ouverte par SSO (réglable par espace, 15 min à 24 h)
    sso_delai_s: float = 10.0  # découverte, JWKS, échange du code
    sso_tolerance_s: int = 60  # horloges (exp, iat)
    sso_jwks_min_s: int = 10  # JWKS relu au plus une fois par cet intervalle quand un « kid » est inconnu
    # Fournisseur sur une adresse privée (Keycloak interne d'un central auto-hébergé) : refusé par défaut (le
    # central ne sert pas de relais vers son propre réseau). Essais : http:// sur la boucle locale.
    sso_reseau_prive: bool = False
    sso_http_local: bool = False
    # Lot H (§46) : SCIM 2.0 (Entreprise). Journal des appels gardé par espace (les plus récents).
    scim_appels_gardes: int = 200
    scim_page_max: int = 100  # « count » au plus par page (ListResponse)
    # Lot H (§46) : SMS d'alerte. Fournisseur générique ; « nimba » est le premier. Sans clés : SMS indisponible
    # (la console le dit), rien ne part. Jamais de contenu sensible ni de lien dans un SMS : textes fixes.
    sms_fournisseur: str = "nimba"
    nimba_url: str = "https://api.nimbasms.com"
    nimba_service_id: str = ""
    nimba_secret: str = ""
    nimba_expediteur: str = ""  # nom d'expéditeur validé chez Nimba : 11 caractères au plus (lettres, chiffres, espace)
    sms_delai_s: float = 10.0
    sms_code_duree_s: int = 600  # code de vérification du numéro
    sms_code_essais: int = 5  # essais par code
    sms_code_renvoi_s: int = 60  # entre deux codes pour un même membre
    sms_codes_heure: int = 3  # codes par membre et par heure…
    sms_codes_jour: int = 6  # … et par jour
    sms_membre_heure: int = 3  # SMS d'alerte par membre et par heure…
    sms_membre_jour: int = 10  # … et par jour
    sms_espace_jour: int = 40  # SMS (alertes et codes) par espace et par jour
    sms_environnements: list[str] = ["production", "prod"]  # une panne d'un autre environnement ne part pas par SMS

    @field_validator("origines")
    @classmethod
    def _origines(cls, v: list[str]) -> list[str]:
        for o in v:
            erreur = controler_origine(o)
            if erreur:
                raise ValueError(f"KANTAMA_ORIGINES : {erreur}")
        return v


PREFIXE_ANDROID = "android:apk-key-hash:"
_B64URL = re.compile(r"^[A-Za-z0-9_-]{43}$")
_HOTE = re.compile(r"^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$")


def controler_origine(o: str) -> str | None:
    """Forme d'une origine WebAuthn acceptable (même règle que l'agent, agent/internal/webauthn) :
    « https://hôte[:port] » (console, app iOS native : https://<rp_id>), « http://localhost[:port] » ou
    « http://127.0.0.1[:port] » (essais), « android:apk-key-hash:<SHA-256 du certificat en base64url> »
    (app Android native). Renvoie la raison du refus, ou None."""
    if o.startswith(PREFIXE_ANDROID):
        reste = o[len(PREFIXE_ANDROID) :]
        return None if _B64URL.match(reste) else f"{o!r} : SHA-256 du certificat attendu (43 caractères base64url, sans « = »)"
    schema, sep, hote = o.partition("://")
    if not sep or not _HOTE.match(hote):
        return f"{o!r} : origine attendue « https://hôte[:port] », sans chemin"
    if schema == "https":
        return None
    if schema == "http" and hote.split(":")[0] in ("localhost", "127.0.0.1"):
        return None
    return f"{o!r} : https obligatoire (http seulement sur la boucle locale)"


def origine_android(empreinte: str) -> str:
    """Empreinte SHA-256 du certificat de signature (« AB:CD:… », telle que l'affichent EAS ou keytool)
    → origine d'une assertion faite par l'app Android native."""
    import base64

    brut = bytes.fromhex(empreinte.replace(":", "").strip())
    if len(brut) != 32:
        raise ValueError("empreinte SHA-256 attendue (32 octets)")
    return PREFIXE_ANDROID + base64.urlsafe_b64encode(brut).rstrip(b"=").decode()


def hote_de(url: str) -> str:
    """Nom d'hôte d'une URL ou d'un en-tête Host, en minuscules, sans port ni point final."""
    h = url.split("://", 1)[-1].split("/", 1)[0].split("@")[-1].strip().lower()
    if h.startswith("["):
        return h
    return h.rsplit(":", 1)[0].rstrip(".") if ":" in h else h.rstrip(".")


def hotes_principaux() -> set[str]:
    """Hôtes de la console principale (lot E) : ceux des origines web, de la console, du mobile, et la liste
    KANTAMA_HOTES_PRINCIPAUX. Aucun autre hôte n'est servi sans être un domaine vérifié et activé."""
    r = reglages()
    hotes = {hote_de(o) for o in r.origines if not o.startswith(PREFIXE_ANDROID)}
    hotes |= {hote_de(x) for x in (r.url_console, r.url_mobile) if x}
    hotes |= {hote_de(x) for x in r.hotes_principaux if x}
    return {h for h in hotes if h}


def url_mobile() -> str:
    r = reglages()
    return (r.url_mobile or url_console()).rstrip("/")


def url_console() -> str:
    r = reglages()
    return (r.url_console or (r.origines[0] if r.origines else "http://localhost:3000")).rstrip("/")


def url_mcp() -> str:
    r = reglages()
    return r.url_mcp or f"{r.url_publique.rstrip('/')}/mcp"


SECRETS_GENERES = ("canaux_cle", "sso_cle")  # 32 octets en base64url (AES-256-GCM)


def _depuis_adresse(r: Reglages) -> None:
    """Remplit, depuis KANTAMA_ADRESSE, les réglages que l'environnement n'a pas posés."""
    from urllib.parse import urlsplit

    u = urlsplit(r.adresse.strip())
    if u.scheme not in ("http", "https") or not u.hostname or u.path not in ("", "/") or u.query or u.fragment:
        raise ValueError("KANTAMA_ADRESSE : une origine attendue, par exemple https://kantama.exemple.fr")
    origine = f"{u.scheme}://{u.netloc.lower()}"
    poses = r.model_fields_set
    deduits = {
        "rp_id": u.hostname.lower(),
        "origines": [origine],
        "cookie_securise": u.scheme == "https",
        "url_console": origine,
        "url_publique": origine,
        "url_reception": origine,
    }
    for champ, valeur in deduits.items():
        if champ not in poses:
            object.__setattr__(r, champ, valeur)


def _secrets_du_dossier(r: Reglages) -> None:
    """Crée au premier démarrage, puis relit, les secrets internes absents de l'environnement."""
    import base64
    import json
    import os
    import secrets

    manquants = [c for c in SECRETS_GENERES if not getattr(r, c)]
    if not manquants:
        return
    os.makedirs(r.donnees, exist_ok=True)
    chemin = os.path.join(r.donnees, "secrets.json")
    gardes: dict = {}
    if os.path.exists(chemin):
        with open(chemin, encoding="utf-8") as f:
            gardes = json.load(f)
    ajout = False
    for c in manquants:
        if not gardes.get(c):
            gardes[c] = base64.urlsafe_b64encode(secrets.token_bytes(32)).decode().rstrip("=")
            ajout = True
        object.__setattr__(r, c, gardes[c])
    if ajout:
        provisoire = chemin + ".nouveau"
        fd = os.open(provisoire, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(gardes, f, indent=2)
        os.replace(provisoire, chemin)


@lru_cache
def reglages() -> Reglages:
    return Reglages()
