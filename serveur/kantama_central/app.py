"""Application FastAPI du serveur central.

uvicorn kantama_central.app:app --host 127.0.0.1 --port 8180
"""

from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.routing import Route

from . import (
    acces,
    assistants,
    documentation_avis,
    domaines,
    exterieur,
    journal,
    operateur_commerce,  # noqa: F401  (V2 : ses routes s'ajoutent au routeur du back-office avant son inclusion)
    operateur_v3,  # noqa: F401  (V3 : comptes, espaces, ordres, sessions, intégrations, sécurité, alertes, journal)
    surveillance,
)
from .alertes_sms import r as alertes_sms_routes
from .analyses_securite import r as analyses_securite_routes
from .auth import Courant, courant
from .bases import r as bases_routes
from .budgets import r as budgets_routes
from .canaux import r as canaux_routes
from .conformite import r as conformite_routes
from .db import fermer, session
from .derive import r as derive_routes
from .diagnostics import r as diagnostics_routes
from .dns import r as dns_routes
from .entretiens import r as entretiens_routes
from .fichiers import r as fichiers_routes
from .fumee import r as fumee_routes
from .hors_ligne import r as hors_ligne_routes
from .hote import r as hote_routes
from .interrupteurs import r as interrupteurs_routes
from .operateur import publique as plateforme_routes
from .operateur import r as operateur_routes
from .planifies import r as planifies_routes
from .politiques import r as politiques_routes
from .procedures import r as procedures_routes
from .propositions_git import r as propositions_git_routes
from .revue_acces import r as revue_acces_routes
from .routes_agents import r as agents
from .routes_assistants import r as assistants_routes
from .routes_comptes import r as comptes
from .routes_confiance import r as confiance_routes
from .routes_couts import r as couts_routes
from .routes_domaine import r as domaine_routes
from .routes_domaine_principal import r as domaine_principal_routes
from .routes_equipe import r as equipe_routes
from .routes_erreurs import r as erreurs_routes
from .routes_espace import r as espace_routes
from .routes_facturation import r as facturation_routes
from .routes_formule import r as formule_routes
from .routes_mobile import r as mobile_routes
from .routes_observation import r as observation_routes
from .routes_ordres import r as ordres
from .routes_sauvegardes import r as sauvegardes_routes
from .routes_sso import r as sso_routes
from .routes_surveillance import r as surveillance_routes
from .routes_variables import r as variables
from .routes_vue import r as vue_routes
from .runbooks import r as runbooks_routes
from .scim import r as scim_routes
from .securite import r as securite_routes
from .suivi import r as suivi_routes
from .tableaux import r as tableaux_routes
from .urgence import r as urgence_routes
from .ws import r as ws

# httpx journalise chaque requête en INFO avec son adresse complète ; celle de l'API Telegram contient le jeton du bot
# (https://api.telegram.org/bot<jeton>/sendMessage). Ces journaux ne sortent donc jamais, quel que soit le niveau global.
for _nom in ("httpx", "httpcore"):
    logging.getLogger(_nom).setLevel(logging.WARNING)


@asynccontextmanager
async def _vie(_: FastAPI):
    # Lot 5 : règles évaluées par le central lui-même (agents muets, fins de sommeil, purge).
    tache = asyncio.create_task(surveillance.boucle())
    # §67 : sondes extérieures, dans leur propre tâche (une adresse lente ne retarde pas les autres règles).
    tache_ext = asyncio.create_task(exterieur.boucle())
    async with assistants.vie():  # lot 6 : serveur MCP (gestionnaire du SDK)
        yield
    await surveillance.arreter(tache_ext)
    await surveillance.arreter(tache)
    await fermer()


app = FastAPI(title="Kantama · serveur central", version="0.1.0", lifespan=_vie, description="Aveugle : il transporte et mémorise, il ne peut rien ordonner seul.")
app.include_router(comptes)
app.include_router(agents)
app.include_router(ordres)
app.include_router(variables)
app.include_router(ws)
app.include_router(surveillance_routes)
app.include_router(sauvegardes_routes)  # lot 5 : sauvegardes, tâches planifiées et leurs signaux
app.include_router(erreurs_routes)  # lot 5 : erreurs au format Sentry
app.include_router(assistants_routes)  # lot 6 : jetons des assistants (console)
# Lot 6 : point MCP (Streamable HTTP). Application ASGI brute : le SDK officiel lit et écrit lui-même la
# requête ; PointMcp contrôle d'abord l'Origin et le jeton d'accès (docs/protocole-central-agent.md §20).
app.router.routes.append(Route("/mcp", endpoint=assistants.point, methods=["GET", "POST", "DELETE"], include_in_schema=False))
app.include_router(couts_routes)  # lot 6 : coûts consolidés (lus par API ou saisis)
app.include_router(confiance_routes)  # confirmations fortes, retrait d'une passkey (planche v8)
app.include_router(vue_routes)  # vue d'ensemble de l'espace (planche v8 : C:accueil)
app.include_router(observation_routes)  # écrans fidèles : séries, journaux relayés, réglages du projet
app.include_router(mobile_routes)  # app mobile : liaison du téléphone, notifications, refus et signalement
app.include_router(formule_routes)  # formules et droits de l'espace (§36)
app.include_router(equipe_routes)  # équipe : membres, invitations, rôles par environnement (§37-§40)
app.include_router(facturation_routes)  # facturation : passage à Équipe payé, factures, webhooks (§41)
app.include_router(espace_routes)  # cycle de vie : rétention, export de l'Activité, résiliation (§42)
app.include_router(domaine_routes)  # domaine et marque personnalisés (§43)
app.include_router(domaine_principal_routes)  # changement de domaine principal (transition des passkeys)
app.include_router(sso_routes)  # authentification unique, OIDC : entrer, jamais signer (§44)
app.include_router(hors_ligne_routes)  # agent hors ligne : ordres en différé, fichier, rapports remontés (§45)
app.include_router(scim_routes)  # lot H : SCIM 2.0, membres poussés par le fournisseur d'identité (§46)
app.include_router(politiques_routes)  # lot I : politiques signées (gel, plages, règles), appliquées par l'agent (§47)
app.include_router(procedures_routes)  # lot J : procédures signées en un seul ordre (§48)
app.include_router(planifies_routes)  # lot J : ordres planifiés, attendus par l'agent ; annulation (§48)
app.include_router(derive_routes)  # lot K : dérive constatée et signée par l'agent, reprise et acceptation préparées (§49)
app.include_router(conformite_routes)  # lot K : rapport de conformité vérifiable hors ligne (§49)
app.include_router(urgence_routes)  # lot L : accès d'urgence vérifié par l'agent, alerte, revue après coup (§50)
app.include_router(revue_acces_routes)  # lot L : campagnes de revue des accès, jamais de retrait automatique (§50)
app.include_router(budgets_routes)  # lot M : budgets de coûts, seuils, projection, anomalies, rapport mensuel (§51)
app.include_router(alertes_sms_routes)  # lot H : préférences d'alerte, numéro vérifié, SMS des pannes (§46)
app.include_router(hote_routes)  # lot N1 : ressources de l'hôte, seuils, prévision « disque plein » (§53)
app.include_router(bases_routes)  # lot N6 : console de base de données en lecture seule, garantie par l'agent (§58)
app.include_router(canaux_routes)  # lot N4 : notifications sortantes (Telegram, Slack, Discord, webhook) (§56)
app.include_router(runbooks_routes)  # lot N12 : procédures proposées par les alertes (§64)
app.include_router(tableaux_routes)  # lot N11 : tableaux enregistrés, séries déjà gardées par le central (§63)
app.include_router(entretiens_routes)  # §68 : entretiens planifiés, alertes en sommeil pendant la plage
app.include_router(exterieur.r)  # §67 : sondes extérieures, interrogées par le central depuis Internet
app.include_router(dns_routes)  # lot N10 : enregistrements DNS attendus, résolus par l'agent depuis le serveur (§62)
app.include_router(analyses_securite_routes)  # SecureCode : analyses de sécurité des images et du code, faites par l'agent
app.include_router(propositions_git_routes)  # déploiement préparé à partir de Git : commits proposés par l'agent
app.include_router(fumee_routes)  # tests de fumée après déploiement : échec, retour arrière proposé, relance
app.include_router(diagnostics_routes)  # assistant de diagnostic : explications faites par l'agent (n'exécute rien)
app.include_router(securite_routes)  # lot N9 : sécurité de l'hôte (mises à jour, redémarrage, SSH, ufw), lue par l'agent (§61)
app.include_router(fichiers_routes)  # lot N8 : fichiers de configuration lus, modifiés par ordre signé, testés (§60)
app.include_router(interrupteurs_routes)  # lot N3 : interrupteurs signés (maintenance, bascules), état lu par l'agent (§55)
app.include_router(suivi_routes)  # lot N2 : Prometheus, Loki, GlitchTip, Uptime Kuma, Umami lus par l'agent (§54)
app.include_router(operateur_routes)  # back-office opérateur : la plateforme vue par son exploitant (404 pour les autres)
app.include_router(plateforme_routes)  # annonce de l'exploitant, lisible sans session
app.include_router(documentation_avis.publique)  # avis et signalements de la documentation publique, sans session
# Lot E (§43) : hôte de la requête (X-Kantama-Hote, posé par le relais de la console) → relying party ; hôte
# inconnu → 421 avant toute route. Sans cet en-tête (agents, app mobile, outils) : la console principale.
app.add_middleware(domaines.Hotes)
# Back-office V3 : origine de la requête (adresse, navigateur) et refus des adresses bloquées, avant toute route.
app.add_middleware(acces.Contexte)


@app.get("/v1/sante", tags=["exploitation"])
async def sante():
    return {"ok": True}


@app.get("/v1/journal", tags=["journal"])
async def lire_journal(
    apres: int = 0, limite: int = 100, derniers: int | None = None, c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")
):
    """Ordre croissant. `derniers=N` : les N événements les plus récents (ignore `apres`)."""
    from sqlalchemy import func, select

    from .modeles import Evenement

    if derniers:
        tete = (await s.execute(select(func.max(Evenement.seq)).where(Evenement.espace_id == c.espace_id))).scalar_one_or_none() or 0
        apres, limite = max(0, tete - min(derniers, 500)), min(derniers, 500)

    lignes = (
        (await s.execute(select(Evenement).where(Evenement.espace_id == c.espace_id, Evenement.seq > apres).order_by(Evenement.seq).limit(min(max(limite, 1), 500))))
        .scalars()
        .all()
    )
    return [{"seq": e.seq, "type": e.type, "at": e.at, "data": e.donnees, "precedente": e.precedente.hex(), "empreinte": e.empreinte.hex()} for e in lignes]


@app.get("/v1/journal/verification", tags=["journal"])
async def verifier_journal(c: Courant = Depends(courant), s: AsyncSession = Depends(session, scope="function")):
    """Lot D (§42) : la chaîne est recalculée depuis son point de reprise (`reprise`) quand la rétention en a
    effacé le début ; la réponse dit aussi la rétention en vigueur."""
    from . import retention
    from .modeles import Espace

    return {**await journal.verifier(s, c.espace_id), "retention": retention.vue(await s.get(Espace, c.espace_id))}
