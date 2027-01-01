"""Modèles de données du serveur central.

Le central mémorise ; il ne détient aucune clé privée : ni celles des passkeys (sur les
appareils), ni celles des agents (sur les serveurs).
"""

from __future__ import annotations

from decimal import Decimal

from sqlalchemy import BigInteger, Boolean, ForeignKey, Identity, Index, Integer, LargeBinary, Numeric, String, Text, UniqueConstraint, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .db import Base


class Espace(Base):
    __tablename__ = "espaces"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    slug: Mapped[str] = mapped_column(String(48), unique=True)
    nom: Mapped[str] = mapped_column(String(120))
    cree_le: Mapped[int] = mapped_column(BigInteger)
    # Formules (docs/protocole-central-agent.md §36) : solo, equipe, entreprise. Les droits de chaque formule
    # sont dans formules.DROITS (source de vérité unique), jamais en base.
    formule: Mapped[str] = mapped_column(String(16), default="solo", server_default=text("'solo'"))
    # Pourquoi l'espace est dans cette formule : defaut (Solo), essai (14 jours), administration (commande du
    # serveur), paiement (lot C). Seule une formule d'origine « essai » expire à essai_fin_le.
    formule_origine: Mapped[str] = mapped_column(String(16), default="defaut", server_default=text("'defaut'"))
    formule_depuis: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # Essai Équipe : une fois par espace (essai_debut_le renseigné = essai déjà pris).
    essai_debut_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    essai_fin_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # Fin de la période payée (lot C ; la commande d'administration peut la poser). Un retour à Solo demandé
    # avant cette date est programmé pour elle (formule_suivante / formule_suivante_le).
    periode_payee_jusqua: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    formule_suivante: Mapped[str | None] = mapped_column(String(16), nullable=True)
    formule_suivante_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # Avis montré dans la console (fin d'essai…), jusqu'à ce qu'un membre l'ait lu : {genre, at, de, vers}.
    avis_formule: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    # Cycle de vie (lot D, §42) : résilié → lecture seule pendant KANTAMA_LECTURE_SEULE_J (30 jours), puis
    # suppression définitive par la boucle du central ; la ligne de l'espace reste, anonymisée, avec ses
    # factures (obligation légale), `supprime_le` posé.
    resilie_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    resilie_par: Mapped[str | None] = mapped_column(String(24), nullable=True)
    supprime_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # Lot G (§45) : validité maximale proposée aux ordres « en différé » de l'espace (secondes, sous le plafond de
    # 72 h que l'agent applique) ; vide : le plafond.
    differe_max_s: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Lot L (§50) : réglages de la revue des accès {periodicite_j, duree_j, inutilise_j, sans_connexion_j} ; vide : défauts.
    revue_acces: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    # Lot M (§51) : réglages des anomalies de coûts {anomalie_facteur, anomalie_jours} ; vide : défauts.
    budgets: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    # Back-office opérateur : espace suspendu par l'exploitant de la plateforme (impayé grave, abus…). Ses membres
    # n'ouvrent plus de session et toutes leurs requêtes sont refusées (sauf /v1/moi et /v1/session, pour lire
    # pourquoi) : plus aucun ordre ne se prépare. Ses agents restent connectés (surveillance et sauvegardes continuent).
    suspendu_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    suspendu_motif: Mapped[str | None] = mapped_column(String(200), nullable=True)
    # Back-office V2 : contrat sur mesure en cours (reflet du contrat actif, lu sans requête par formules.droits) et
    # dérogations ponctuelles [{id, droits, fin, motif, par, le}] appliquées par-dessus formule ou contrat.
    contrat: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    derogations: Mapped[list | None] = mapped_column(JSONB, nullable=True)


class Utilisateur(Base):
    __tablename__ = "utilisateurs"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    nom: Mapped[str] = mapped_column(String(120))
    email: Mapped[str] = mapped_column(String(254), unique=True)
    handle: Mapped[bytes] = mapped_column(LargeBinary(32), unique=True)  # user.id WebAuthn, opaque
    cree_le: Mapped[int] = mapped_column(BigInteger)
    espace: Mapped[Espace] = relationship(lazy="joined")
    # Équipe (lot B, §37) : le propriétaire a créé l'espace et a tous les droits ; un membre arrive par
    # invitation, « en_attente » tant qu'un gestionnaire ne l'a pas approuvé par passkey. Un membre retiré
    # est gardé (son nom reste lisible dans l'Activité et les reçus), sans passkey ni session.
    role_espace: Mapped[str] = mapped_column(String(16), default="proprietaire", server_default=text("'proprietaire'"))
    etat: Mapped[str] = mapped_column(String(16), default="actif", server_default=text("'actif'"))
    invite_par: Mapped[str | None] = mapped_column(String(24), nullable=True)
    code_approbation: Mapped[str | None] = mapped_column(String(8), nullable=True)  # comparé des deux côtés
    approuve_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    approuve_par: Mapped[str | None] = mapped_column(String(24), nullable=True)
    retire_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # SSO (lot F, §44) : identité chez le fournisseur de l'espace (émetteur + `sub`), rattachée à la première
    # connexion par SSO. Elle sert à ENTRER, jamais à signer.
    sso_emetteur: Mapped[str | None] = mapped_column(String(512), nullable=True)
    sso_sub: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # Lot H (§46) : SCIM. `scim_externe` : externalId du fournisseur ; `scim_le` : créé ou rattaché par SCIM ;
    # `suspendu_le` : désactivé par le fournisseur (active: false) — état « suspendu » : plus aucune session.
    scim_externe: Mapped[str | None] = mapped_column(String(255), nullable=True)
    scim_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    suspendu_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # Lot H (§46) : préférences d'alerte du membre {push: bool, sms: bool} et numéro VÉRIFIÉ (E.164) par un code
    # reçu par SMS ; un numéro non vérifié n'est jamais gardé ici.
    alertes: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    telephone: Mapped[str | None] = mapped_column(String(20), nullable=True)
    telephone_verifie_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # Back-office opérateur : compte verrouillé par l'exploitant (distinct de suspendu_le, posé par le SCIM du client).
    # Aucune session ne s'ouvre, les sessions en cours ne valent plus.
    verrouille_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # Back-office V3 : nouvel enrôlement exigé par l'exploitant. Jusqu'à ce que le compte enregistre une passkey créée
    # APRÈS cette date, ses sessions ne servent qu'à l'ajouter (auth.courant). L'exploitant ne reçoit aucun moyen d'entrer.
    reenrolement_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    __table_args__ = (Index("uq_utilisateurs_sso", "sso_emetteur", "sso_sub", unique=True, postgresql_where=text("sso_sub IS NOT NULL")),)


class Passkey(Base):
    __tablename__ = "passkeys"
    id: Mapped[str] = mapped_column(String(512), primary_key=True)  # credential id, base64url
    utilisateur_id: Mapped[str] = mapped_column(ForeignKey("utilisateurs.id", ondelete="CASCADE"), index=True)
    cle_cose: Mapped[bytes] = mapped_column(LargeBinary)  # pour vérifier les connexions
    cle_spki: Mapped[str] = mapped_column(String(1024))  # SPKI DER base64url, remise aux agents
    alg: Mapped[int] = mapped_column(Integer)  # -7 ES256, -257 RS256
    libelle: Mapped[str] = mapped_column(String(120))
    compteur: Mapped[int] = mapped_column(BigInteger, default=0)
    cree_le: Mapped[int] = mapped_column(BigInteger)
    # Ordre de création FIABLE (révision du 2026-11-17) : `cree_le` est à la seconde, et deux passkeys créées dans la même
    # seconde sortaient dans un ordre imprévisible. Les listes se trient par ce rang, attribué par la base à l'insertion.
    rang: Mapped[int] = mapped_column(BigInteger, Identity(), unique=True)
    utilise_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # App mobile (M:signaler) : suspendue quand un autre appareil signale un ordre qu'elle a signé. Elle
    # n'ouvre plus de session, ne confirme plus rien et ses signatures ne sont plus relayées, jusqu'à ce
    # que deux autres appareils de confiance la réactivent. Les agents, eux, ne l'oublient que sur
    # ordre signé core.trust.remove.
    suspendue_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # Domaine personnalisé (lot E, §43) : passkey créée sur le domaine d'un client (son RP ID). NULL : le RP ID
    # principal. Elle n'ouvre de session et ne signe que depuis CE domaine ; un agent ne la vérifie qu'après
    # l'ordre signé core.rp.add de ce domaine.
    rp_id: Mapped[str | None] = mapped_column(String(253), nullable=True)
    # SSO (lot F, §44) : passkey créée depuis une session ouverte par SSO (sans aucune passkey à l'appui). Elle
    # n'ouvre pas de session, ne confirme rien, ne signe rien et n'est remise à aucun agent tant qu'un
    # gestionnaire ne l'a pas approuvée (code comparé), ou que le membre ne l'a pas confirmée avec une de ses
    # passkeys déjà approuvées. Un compte SSO compromis ne fait ainsi entrer aucune clé dans la confiance.
    en_attente_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    code_approbation: Mapped[str | None] = mapped_column(String(8), nullable=True)
    # Back-office V3 : désactivée PAR L'EXPLOITANT pour le central (n'ouvre plus de session, ne confirme rien, ses
    # signatures ne passent plus par le central). La confiance des agents ne change pas : seul core.trust.remove l'y retire.
    desactivee_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    desactivee_motif: Mapped[str | None] = mapped_column(String(200), nullable=True)


class SessionOuverte(Base):
    __tablename__ = "sessions"
    jeton_sha256: Mapped[bytes] = mapped_column(LargeBinary(32), primary_key=True)
    utilisateur_id: Mapped[str] = mapped_column(ForeignKey("utilisateurs.id", ondelete="CASCADE"), index=True)
    passkey_id: Mapped[str] = mapped_column(String(512))
    cree_le: Mapped[int] = mapped_column(BigInteger)
    expire_le: Mapped[int] = mapped_column(BigInteger)
    # Lot E : domaine personnalisé où la session a été ouverte (NULL : console principale). Une session ne vaut
    # que sur son domaine (le cookie y est déjà limité ; le central le revérifie à chaque requête).
    hote: Mapped[str | None] = mapped_column(String(253), nullable=True)
    # Back-office V3 : d'où et avec quoi elle s'est ouverte, et sa dernière activité (mise à jour au plus chaque minute).
    ip: Mapped[str | None] = mapped_column(String(64), nullable=True)
    navigateur: Mapped[str | None] = mapped_column(String(200), nullable=True)
    vu_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)


class Defi(Base):
    """Défi WebAuthn en cours (inscription, connexion, ajout de passkey) ; à usage unique."""

    __tablename__ = "defis"
    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    but: Mapped[str] = mapped_column(String(16))
    defi: Mapped[bytes] = mapped_column(LargeBinary(32))
    donnees: Mapped[dict] = mapped_column(JSONB, default=dict)
    expire_le: Mapped[int] = mapped_column(BigInteger)


class CodeEnrolement(Base):
    __tablename__ = "codes_enrolement"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    code_sha256: Mapped[bytes] = mapped_column(LargeBinary(32), unique=True)
    cree_par: Mapped[str] = mapped_column(ForeignKey("utilisateurs.id", ondelete="CASCADE"))
    cree_le: Mapped[int] = mapped_column(BigInteger)
    expire_le: Mapped[int] = mapped_column(BigInteger)
    tentatives: Mapped[int] = mapped_column(Integer, default=0)
    utilise_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    agent_id: Mapped[str | None] = mapped_column(String(24), nullable=True)


class Agent(Base):
    __tablename__ = "agents"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    empreinte: Mapped[str] = mapped_column(String(16), unique=True)
    cle_publique: Mapped[bytes] = mapped_column(LargeBinary(32), unique=True)
    hote: Mapped[str] = mapped_column(String(253))
    version: Mapped[str] = mapped_column(String(32))
    systeme: Mapped[str] = mapped_column(String(32))
    statut: Mapped[str] = mapped_column(String(16))  # pending, approved, refused, revoked
    confiance_remise: Mapped[bool] = mapped_column(Boolean, default=False)
    # Domaine principal (RP ID) que l'agent a ÉPINGLÉ à son approbation (politique remise par /etat) : il vérifie les
    # passkeys sans rp_id contre lui. Après un changement de domaine principal, l'agent ne connaît le nouveau que par
    # core.rp.add signé (domaines.accepte). NULL : agent approuvé avant ce champ (rempli par domaines.synchroniser).
    rp_principal: Mapped[str | None] = mapped_column(String(253), nullable=True)
    cree_le: Mapped[int] = mapped_column(BigInteger)
    decide_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    decide_par: Mapped[str | None] = mapped_column(String(24), nullable=True)
    dernier_signe: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    inventaire: Mapped[dict] = mapped_column(JSONB, default=dict)
    inventaire_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # Lot 5 : annonce de la clé publique de chiffrement, gardée TELLE QUELLE (octets + signature Ed25519
    # de l'agent) pour que la console la vérifie elle-même : {octets, signature, key_id, at}.
    cle_chiffrement: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    # Lot H (§46) : file d'envoi persistante de l'agent. Dernier élément traité (époque de la file + rang) : un
    # élément rejoué après une coupure entre l'envoi et l'accusé est reconnu et ignoré. `file_etat` : état annoncé
    # au dernier battement {pending, signed, bytes, oldest, dropped, persistent, at}.
    file_epoque: Mapped[str | None] = mapped_column(String(32), nullable=True)
    file_dernier: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    file_etat: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    # Lot N1 (§53) : dernier relevé des ressources du serveur (champ « host » du message metrics, nettoyé).
    ressources: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    ressources_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # Lot N2 (§54) : dernière lecture de la pile de suivi par l'agent (message « observability », nettoyé).
    suivi: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    suivi_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # Lot N9 (§61) : dernier relevé de la sécurité de l'hôte (message « host_security », nettoyé).
    securite: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    securite_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # Lot N10 (§62) : dernier relevé des enregistrements DNS attendus (message « dns_report », nettoyé).
    dns: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    dns_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)


class Projet(Base):
    """Projet connu par le manifeste qu'un agent garde (rempli par l'inventaire)."""

    __tablename__ = "projets"
    __table_args__ = (UniqueConstraint("espace_id", "nom"),)
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    nom: Mapped[str] = mapped_column(String(64))
    libelle: Mapped[str | None] = mapped_column(String(120), nullable=True)
    environnements: Mapped[list] = mapped_column(JSONB, default=list)
    agent_id: Mapped[str | None] = mapped_column(ForeignKey("agents.id", ondelete="SET NULL"), nullable=True)
    manifeste_sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    actions: Mapped[list] = mapped_column(JSONB, default=list)
    maj_le: Mapped[int] = mapped_column(BigInteger)
    # Lot 5 : le projet figure sur la page de statut publique de l'espace (choix explicite, faux par défaut).
    statut_public: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    # Écrans fidèles (D84) : état annoncé par l'agent (inventaire « project_state ») ; un projet retiré
    # n'apparaît plus dans la console, mais rien n'est effacé (journal, ordres, sauvegardes).
    en_pause: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    retire_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # Formules (§36) : projet annoncé par un agent alors que la formule de l'espace était pleine. Il est gardé
    # (inventaire, manifeste) mais ne compte pas et ne prend pas d'ordre préparé tant qu'il n'est pas admis
    # (place libérée ou formule supérieure) ; jamais effacé.
    en_attente_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # Lot N1 (§53) : seuils d'alerte des ressources du serveur, réglés par un gestionnaire (None : défauts).
    seuils_hote: Mapped[dict | None] = mapped_column(JSONB, nullable=True)


class Ordre(Base):
    """Ordre signé relayé tel quel : le central ne peut ni le modifier ni en fabriquer."""

    __tablename__ = "ordres"
    id: Mapped[str] = mapped_column(String(64), primary_key=True)  # id de l'ordre (choisi par la console)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    agent_id: Mapped[str] = mapped_column(ForeignKey("agents.id", ondelete="CASCADE"), index=True)
    octets_sha256: Mapped[str] = mapped_column(String(64))
    enveloppe: Mapped[dict] = mapped_column(JSONB)
    action: Mapped[str] = mapped_column(String(96))
    projet: Mapped[str] = mapped_column(String(64))
    env: Mapped[str] = mapped_column(String(32))
    expire_le: Mapped[int] = mapped_column(BigInteger)
    statut: Mapped[str] = mapped_column(String(16))  # draft, waiting, sent, accepted, refused, expired, abandoned
    # Lot 2 : ordre préparé par la console, en attente de signatures (statut « draft »).
    octets: Mapped[str | None] = mapped_column(Text, nullable=True)  # base64url des octets exacts signés
    niveau: Mapped[str | None] = mapped_column(String(8), nullable=True)  # single, double
    approbations: Mapped[list] = mapped_column(JSONB, default=list)
    prepare_par: Mapped[str | None] = mapped_column(String(24), nullable=True)
    cree_le: Mapped[int] = mapped_column(BigInteger)
    transmis_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    recu: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    # Lot 3 : fin d'exécution signée par l'agent (domaine kantama/resultat/v1), vérifiée avant d'être gardée.
    resultat: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    # Lot 6 : ordre préparé par un assistant (serveur MCP) : {"jeton": id, "nom": nom du jeton}. Un humain
    # le relit et le signe quand même par passkey ; ce champ ne sert qu'à le signaler dans la console.
    assistant: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    # App mobile (M:refuse) : refusé par un appareil avant d'être signé : {par, passkey, at, signale}.
    refus: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    # Lot G (§45) : ordre appliqué PAR FICHIER, hors ligne : {recu, resultat, applique_le, remonte_le, recu_sha256}
    # (rapport signé par l'agent, remonté à sa reconnexion). Null : jamais appliqué par fichier.
    hors_ligne: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    # Lot I (§47) : pièce jointe d'un ordre core.policy.set (base64url des octets exacts de la politique, dont
    # l'ordre signé porte le SHA-256) ; relue par la console avant de signer, transmise à côté de l'enveloppe.
    piece_jointe: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Lot L (§50) : revue obligatoire d'un ordre d'urgence, après coup : {par, nom, at, commentaire}. L'urgence elle-même
    # (justification, carence) se lit dans les octets signés (champ `emergency`).
    urgence_revue: Mapped[dict | None] = mapped_column(JSONB, nullable=True)


class Evenement(Base):
    """Journal chaîné d'un espace : on n'y modifie jamais rien. On n'en retire que le DÉBUT, à la rétention de
    la formule (lot D, §42), et toujours avec un point de reprise inscrit dans la chaîne (« journal.reprise »)."""

    __tablename__ = "journal"
    __table_args__ = (UniqueConstraint("espace_id", "seq"), Index("ix_journal_espace_at", "espace_id", "at"))
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    seq: Mapped[int] = mapped_column(BigInteger)
    type: Mapped[str] = mapped_column(String(48))
    at: Mapped[int] = mapped_column(BigInteger)
    donnees: Mapped[dict] = mapped_column(JSONB)
    precedente: Mapped[bytes] = mapped_column(LargeBinary(32))
    empreinte: Mapped[bytes] = mapped_column(LargeBinary(32))


class LigneExecution(Base):
    """Déroulé d'une exécution (build, bascule…), envoyé au fil de l'eau par l'agent.

    Informatif : ce n'est PAS signé. Ce qui fait foi est le résultat signé (Ordre.resultat)."""

    __tablename__ = "lignes_execution"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    ordre_id: Mapped[str] = mapped_column(ForeignKey("ordres.id", ondelete="CASCADE"), index=True)
    seq: Mapped[int] = mapped_column(Integer)
    at: Mapped[int] = mapped_column(BigInteger)  # millisecondes
    etape: Mapped[str] = mapped_column(String(24))
    texte: Mapped[str] = mapped_column(Text)


# ── Lot 5 : surveillance ────────────────────────────────────────────────────


class Sonde(Base):
    """État courant d'une sonde de l'agent (une ligne par sonde, mise à jour à chaque mesure).

    Mesures informatives, non signées : elles n'ordonnent rien, elles nourrissent les alertes."""

    __tablename__ = "sondes"
    __table_args__ = (UniqueConstraint("agent_id", "cle"),)
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    agent_id: Mapped[str] = mapped_column(ForeignKey("agents.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str] = mapped_column(String(64))
    cle: Mapped[str] = mapped_column(String(160))  # health/<service> ou app/<env>/<service>
    service: Mapped[str] = mapped_column(String(64))
    env: Mapped[str] = mapped_column(String(32))  # vide : la sonde n'appartient pas à un environnement
    kind: Mapped[str] = mapped_column(String(16))
    cible: Mapped[str] = mapped_column(String(500))  # adresse sondée : console seulement, jamais publique
    active: Mapped[bool] = mapped_column(Boolean, default=True)  # annoncée dans la dernière passe de l'agent
    ok: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    code: Mapped[int | None] = mapped_column(Integer, nullable=True)
    latence_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    erreur: Mapped[str | None] = mapped_column(String(200), nullable=True)
    echecs: Mapped[int] = mapped_column(Integer, default=0)  # échecs consécutifs
    depuis: Mapped[int] = mapped_column(BigInteger)  # début de l'état courant (sain ou en échec)
    derniere: Mapped[int] = mapped_column(BigInteger)  # dernière mesure
    intervalle: Mapped[int] = mapped_column(Integer, default=30)
    recentes: Mapped[list] = mapped_column(JSONB, default=list)  # fenêtre glissante [[at, ok, latence], …] (60 au plus)


class SondeExterne(Base):
    """Sonde extérieure (§67) : une adresse publique du projet, interrogée par le CENTRAL depuis Internet."""

    __tablename__ = "sondes_externes"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str] = mapped_column(String(64))
    url: Mapped[str] = mapped_column(String(500))
    nom: Mapped[str] = mapped_column(String(60), default="")
    attendu: Mapped[str] = mapped_column(String(64), default="200-399")  # codes HTTP attendus
    mot_cle: Mapped[str | None] = mapped_column(String(100), nullable=True)  # texte attendu dans la réponse (jamais gardée)
    intervalle: Mapped[int] = mapped_column(Integer, default=60)
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    ok: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    code: Mapped[int | None] = mapped_column(Integer, nullable=True)
    latence_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    erreur: Mapped[str | None] = mapped_column(String(200), nullable=True)
    echecs: Mapped[int] = mapped_column(Integer, default=0)
    depuis: Mapped[int] = mapped_column(BigInteger)
    derniere: Mapped[int] = mapped_column(BigInteger, default=0)
    cert_expire_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    recentes: Mapped[list] = mapped_column(JSONB, default=list)  # [[at, ok, latence], …] (60 au plus)
    cree_le: Mapped[int] = mapped_column(BigInteger)
    cree_par: Mapped[str] = mapped_column(String(24))


class AgregatSonde(Base):
    """Historique compact : une ligne par sonde et par heure (8 jours) ou par jour (91 jours)."""

    __tablename__ = "sondes_agregats"
    sonde_id: Mapped[str] = mapped_column(ForeignKey("sondes.id", ondelete="CASCADE"), primary_key=True)
    pas: Mapped[int] = mapped_column(Integer, primary_key=True)  # 3600 ou 86400
    debut: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    mesures: Mapped[int] = mapped_column(Integer, default=0)
    echecs: Mapped[int] = mapped_column(Integer, default=0)
    latence_somme: Mapped[int] = mapped_column(BigInteger, default=0)
    latence_max: Mapped[int] = mapped_column(Integer, default=0)


class Certificat(Base):
    """Dernier relevé du certificat servi pour un domaine déclaré (deploy.hosts)."""

    __tablename__ = "certificats"
    __table_args__ = (UniqueConstraint("agent_id", "hote"),)
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    agent_id: Mapped[str] = mapped_column(ForeignKey("agents.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str] = mapped_column(String(64))
    hote: Mapped[str] = mapped_column(String(253))
    service: Mapped[str] = mapped_column(String(64))
    env: Mapped[str] = mapped_column(String(32))
    tls: Mapped[bool] = mapped_column(Boolean, default=False)
    expire_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    emis_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    emetteur: Mapped[str | None] = mapped_column(String(200), nullable=True)
    noms: Mapped[list] = mapped_column(JSONB, default=list)
    valide: Mapped[bool] = mapped_column(Boolean, default=False)
    erreur: Mapped[str | None] = mapped_column(String(200), nullable=True)
    releve_le: Mapped[int] = mapped_column(BigInteger)


class Alerte(Base):
    """Alerte d'un espace : ouverte → prise (en main) / sommeil → résolue. Au plus une alerte non
    résolue par sujet (`cle`). Chaque changement d'état est inscrit au journal chaîné."""

    __tablename__ = "alertes"
    __table_args__ = (Index("uq_alertes_active", "espace_id", "cle", unique=True, postgresql_where=text("etat <> 'resolue'")),)
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str | None] = mapped_column(String(64), nullable=True)
    regle: Mapped[str] = mapped_column(String(16))  # sonde, agent, certificat, execution
    cle: Mapped[str] = mapped_column(String(200))
    titre: Mapped[str] = mapped_column(String(200))
    detail: Mapped[str] = mapped_column(String(500), default="")
    gravite: Mapped[str] = mapped_column(String(8))  # panne (rouge), alerte (ambre)
    etat: Mapped[str] = mapped_column(String(8))  # ouverte, prise, sommeil, resolue
    ouverte_le: Mapped[int] = mapped_column(BigInteger)
    maj_le: Mapped[int] = mapped_column(BigInteger)
    resolue_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    cause: Mapped[str | None] = mapped_column(String(32), nullable=True)  # retour, manuelle, retiree…
    prise_par: Mapped[str | None] = mapped_column(String(24), nullable=True)
    prise_par_nom: Mapped[str | None] = mapped_column(String(120), nullable=True)
    sommeil_jusqua: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    donnees: Mapped[dict] = mapped_column(JSONB, default=dict)


class Entretien(Base):
    """Entretien planifié (§68) : plage pendant laquelle les alertes qui s'ouvrent pour le projet naissent en sommeil."""

    __tablename__ = "entretiens"
    __table_args__ = (Index("ix_entretiens_espace_projet", "espace_id", "projet"),)
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"))
    projet: Mapped[str] = mapped_column(String(64))
    debut: Mapped[int] = mapped_column(BigInteger)
    fin: Mapped[int] = mapped_column(BigInteger)
    termine_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)  # fin anticipée ; ≤ debut : annulé
    motif: Mapped[str] = mapped_column(String(200), default="")
    cree_par: Mapped[str] = mapped_column(String(24))
    cree_par_nom: Mapped[str] = mapped_column(String(120), default="")
    cree_le: Mapped[int] = mapped_column(BigInteger)


class Webhook(Base):
    """Notification sortante d'un espace : POST JSON signé HMAC-SHA256 avec un secret généré par le
    central (montré une seule fois). Gardé en clair : il faut pouvoir signer."""

    __tablename__ = "webhooks"
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), primary_key=True)
    url: Mapped[str] = mapped_column(String(500))
    secret: Mapped[str] = mapped_column(String(80))
    cree_le: Mapped[int] = mapped_column(BigInteger)
    cree_par: Mapped[str] = mapped_column(String(24))
    # Back-office V3 : désactivé par l'exploitant (incident) ; plus rien n'est envoyé. L'espace le réactive en le
    # réenregistrant.
    desactive_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)


class Runbook(Base):
    """Lot N12 (§64) : une règle d'alerte d'un projet (et un motif facultatif sur le titre) propose une procédure déclarée."""

    __tablename__ = "runbooks"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str] = mapped_column(String(64))
    regle: Mapped[str] = mapped_column(String(24))
    motif: Mapped[str | None] = mapped_column(String(80), nullable=True)
    procedure: Mapped[str] = mapped_column(String(48))
    cree_le: Mapped[int] = mapped_column(BigInteger)
    cree_par: Mapped[str] = mapped_column(String(24))


class Tableau(Base):
    """Lot N11 (§63) : tableau enregistré d'un projet. Chaque panneau vise une série déjà gardée dans `mesures` (hôte, PromQL
    déclarée, latence d'une sonde) ; rien de nouveau n'est lu sur le serveur."""

    __tablename__ = "tableaux"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str] = mapped_column(String(64))
    nom: Mapped[str] = mapped_column(String(80))
    fenetre: Mapped[int] = mapped_column(Integer)
    panneaux: Mapped[list] = mapped_column(JSONB, default=list)
    cree_le: Mapped[int] = mapped_column(BigInteger)
    cree_par: Mapped[str] = mapped_column(String(24))
    maj_le: Mapped[int] = mapped_column(BigInteger)


class Canal(Base):
    """Lot N4 (§56) : canal de notification sortante (Telegram, Slack, Discord, webhook générique). L'adresse (jeton du bot,
    URL du webhook, secret de signature) est chiffrée (AES-256-GCM, KANTAMA_CANAUX_CLE) et jamais rendue à la console."""

    __tablename__ = "canaux"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    type: Mapped[str] = mapped_column(String(16))
    libelle: Mapped[str] = mapped_column(String(80))
    cible: Mapped[bytes] = mapped_column(LargeBinary)
    cible_masquee: Mapped[str] = mapped_column(String(160))
    projets: Mapped[list] = mapped_column(JSONB, default=list)  # vide : tous les projets
    gravite_min: Mapped[str] = mapped_column(String(8))  # alerte, panne
    resolues: Mapped[bool] = mapped_column(Boolean, default=True)
    actif: Mapped[bool] = mapped_column(Boolean, default=True)
    cree_le: Mapped[int] = mapped_column(BigInteger)
    cree_par: Mapped[str] = mapped_column(String(24))
    dernier_envoi: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    dernier_ok: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    derniere_erreur: Mapped[str | None] = mapped_column(String(300), nullable=True)


class LivraisonWebhook(Base):
    """Les 50 dernières livraisons d'un espace (pour la console) ; rien de plus n'est gardé."""

    __tablename__ = "livraisons_webhook"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    evenement: Mapped[str] = mapped_column(String(40))
    alerte_id: Mapped[str | None] = mapped_column(String(24), nullable=True)
    at: Mapped[int] = mapped_column(BigInteger)
    ok: Mapped[bool] = mapped_column(Boolean, default=False)
    statut_http: Mapped[int | None] = mapped_column(Integer, nullable=True)
    duree_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    tentatives: Mapped[int] = mapped_column(Integer, default=0)
    erreur: Mapped[str | None] = mapped_column(String(200), nullable=True)


class LotVariables(Base):
    """Lot 5 : lot de variables chiffré, préparé par la console et joint à son ordre core.secrets.apply.

    Le central n'en connaît que la forme : noms, opérations, chiffrés. Il ne peut ni l'ouvrir (clé privée
    sur le serveur de l'agent) ni le substituer (l'ordre signé en porte l'empreinte SHA-256)."""

    __tablename__ = "lots_variables"
    ordre_id: Mapped[str] = mapped_column(ForeignKey("ordres.id", ondelete="CASCADE"), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str] = mapped_column(String(64))
    env: Mapped[str] = mapped_column(String(32))
    service: Mapped[str] = mapped_column(String(64))
    octets: Mapped[str] = mapped_column(Text)  # base64url des octets exacts (transmis à l'agent avec l'ordre)
    sha256: Mapped[str] = mapped_column(String(64))
    changements: Mapped[list] = mapped_column(JSONB, default=list)  # [{name, op}] — jamais de valeur
    key_id: Mapped[str] = mapped_column(String(16))
    base: Mapped[int] = mapped_column(Integer)
    cree_par: Mapped[str] = mapped_column(String(24))
    cree_le: Mapped[int] = mapped_column(BigInteger)
    applique_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)


class Variable(Base):
    """Lot 5 : une variable d'un service, telle que le central la mémorise : nom, version, chiffré.

    `chiffre` est la dernière valeur scellée pour la clé de l'agent (illisible ici et dans la console)."""

    __tablename__ = "variables"
    __table_args__ = (UniqueConstraint("espace_id", "projet", "env", "service", "nom"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str] = mapped_column(String(64))
    env: Mapped[str] = mapped_column(String(32))
    service: Mapped[str] = mapped_column(String(64))
    nom: Mapped[str] = mapped_column(String(128))
    version: Mapped[int] = mapped_column(Integer)
    chiffre: Mapped[str] = mapped_column(Text)
    key_id: Mapped[str] = mapped_column(String(16))
    maj_le: Mapped[int] = mapped_column(BigInteger)
    maj_par: Mapped[str] = mapped_column(String(24))
    ordre_id: Mapped[str] = mapped_column(String(64))


# ── Lot 5 : sauvegardes, tâches planifiées, erreurs ─────────────────────────


class Sauvegarde(Base):
    """Historique des sauvegardes et des restaurations d'essai d'un agent : MÉTADONNÉES seulement (taille,
    empreinte du fichier chiffré, durée, tables). Rempli par les résultats signés (ordres) et les avis
    signés (planning) ; l'état courant (copies gardées sur le serveur) vient de l'inventaire."""

    __tablename__ = "sauvegardes"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    agent_id: Mapped[str] = mapped_column(ForeignKey("agents.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str] = mapped_column(String(64))
    nom: Mapped[str] = mapped_column(String(32))  # nom déclaré dans kantama.yaml (backups[].name)
    env: Mapped[str] = mapped_column(String(32))
    sorte: Mapped[str] = mapped_column(String(12))  # sauvegarde, essai
    statut: Mapped[str] = mapped_column(String(12))  # succeeded, failed
    raison: Mapped[str | None] = mapped_column(String(500), nullable=True)
    declenchement: Mapped[str] = mapped_column(String(12))  # order, schedule
    ordre_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    copie: Mapped[str | None] = mapped_column(String(32), nullable=True)  # identifiant de la sauvegarde (sur le serveur)
    taille: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    duree_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    at: Mapped[int] = mapped_column(BigInteger)
    details: Mapped[dict] = mapped_column(JSONB, default=dict)  # le bilan signé (métadonnées)
    preuve_sha256: Mapped[str] = mapped_column(String(64))  # SHA-256 des octets signés par l'agent
    # Lot K : octets et signature de l'avis signé d'une opération planifiée {octets, signature} (un ordre garde déjà
    # son résultat signé) : le rapport de conformité les reprend, vérifiables hors ligne.
    preuve: Mapped[dict | None] = mapped_column(JSONB, nullable=True)


class Tache(Base):
    """Tâche planifiée déclarée (kantama.yaml, bloc jobs) : l'application signale son début, sa réussite
    ou son échec à une URL secrète ; le central ouvre une alerte quand un signal manque ou échoue.
    Le jeton de l'URL est gardé HACHÉ : il n'est montré qu'une fois, à sa création."""

    __tablename__ = "taches"
    __table_args__ = (UniqueConstraint("espace_id", "projet", "nom"),)
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str] = mapped_column(String(64))
    agent_id: Mapped[str | None] = mapped_column(ForeignKey("agents.id", ondelete="SET NULL"), nullable=True)
    nom: Mapped[str] = mapped_column(String(48))
    libelle: Mapped[str | None] = mapped_column(String(120), nullable=True)
    env: Mapped[str] = mapped_column(String(32))
    every_s: Mapped[int | None] = mapped_column(Integer, nullable=True)
    cron: Mapped[str | None] = mapped_column(String(100), nullable=True)
    grace_s: Mapped[int] = mapped_column(Integer)
    active: Mapped[bool] = mapped_column(Boolean, default=True)  # encore déclarée par l'agent
    jeton_sha256: Mapped[bytes | None] = mapped_column(LargeBinary(32), nullable=True, unique=True)
    jeton_debut: Mapped[str | None] = mapped_column(String(8), nullable=True)
    jeton_cree_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    etat: Mapped[str] = mapped_column(String(12))  # sans_url, nouvelle, ok, en_cours, en_retard, echec
    debut_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)  # dernier « start »
    succes_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    echec_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    signal_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    fin_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)  # dernière fin (réussite ou échec)
    resultat: Mapped[str | None] = mapped_column(String(8), nullable=True)  # success, fail : la dernière fin signalée
    duree_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)  # durée de la dernière exécution
    cree_le: Mapped[int] = mapped_column(BigInteger)


class SignalTache(Base):
    """Les 100 derniers signaux d'une tâche : quand et quoi. Ni corps, ni adresse IP, ni en-tête."""

    __tablename__ = "signaux_taches"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    tache_id: Mapped[str] = mapped_column(ForeignKey("taches.id", ondelete="CASCADE"), index=True)
    at: Mapped[int] = mapped_column(BigInteger)
    type: Mapped[str] = mapped_column(String(8))  # start, success, fail
    code: Mapped[int | None] = mapped_column(Integer, nullable=True)  # code de sortie signalé
    duree_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)


class ReceptionErreurs(Base):
    """Point de réception des erreurs d'un projet, au format des SDK Sentry. `id` est le numéro de projet
    du DSN (les SDK l'exigent numérique) ; `cle` la clé publique du DSN (publique par nature : elle est
    embarquée dans les applications)."""

    __tablename__ = "receptions_erreurs"
    __table_args__ = (UniqueConstraint("espace_id", "projet"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str] = mapped_column(String(64))
    cle: Mapped[str] = mapped_column(String(32), unique=True)
    cree_le: Mapped[int] = mapped_column(BigInteger)
    cree_par: Mapped[str] = mapped_column(String(24))


class GroupeErreur(Base):
    """Une erreur, regroupée par empreinte (type d'exception et pile d'appels, ou message)."""

    __tablename__ = "erreurs"
    __table_args__ = (UniqueConstraint("espace_id", "projet", "empreinte"),)
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str] = mapped_column(String(64))
    empreinte: Mapped[str] = mapped_column(String(64))
    titre: Mapped[str] = mapped_column(String(300))
    lieu: Mapped[str | None] = mapped_column(String(300), nullable=True)  # module.fonction du haut de la pile
    type_exc: Mapped[str | None] = mapped_column(String(200), nullable=True)
    niveau: Mapped[str] = mapped_column(String(16))
    plateforme: Mapped[str | None] = mapped_column(String(32), nullable=True)
    etat: Mapped[str] = mapped_column(String(12))  # non_resolue, resolue, ignoree
    compte: Mapped[int] = mapped_column(BigInteger, default=0)
    premiere: Mapped[int] = mapped_column(BigInteger)
    derniere: Mapped[int] = mapped_column(BigInteger)
    environnements: Mapped[list] = mapped_column(JSONB, default=list)
    version: Mapped[str | None] = mapped_column(String(200), nullable=True)  # dernière « release » vue
    resolue_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)


class EvenementErreur(Base):
    """Échantillon d'occurrences (20 dernières par erreur, 30 jours) : champs RÉDUITS et masqués."""

    __tablename__ = "evenements_erreur"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    groupe_id: Mapped[str] = mapped_column(ForeignKey("erreurs.id", ondelete="CASCADE"), index=True)
    event_id: Mapped[str] = mapped_column(String(32))
    at: Mapped[int] = mapped_column(BigInteger)
    env: Mapped[str | None] = mapped_column(String(64), nullable=True)
    version: Mapped[str | None] = mapped_column(String(200), nullable=True)
    niveau: Mapped[str] = mapped_column(String(16))
    contenu: Mapped[dict] = mapped_column(JSONB, default=dict)


class CompteErreur(Base):
    """Occurrences d'une erreur par heure (8 jours) : courbe et règle de recrudescence."""

    __tablename__ = "erreurs_heures"
    groupe_id: Mapped[str] = mapped_column(ForeignKey("erreurs.id", ondelete="CASCADE"), primary_key=True)
    debut: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    n: Mapped[int] = mapped_column(Integer, default=0)


# ── Lot 6 : accès des assistants (serveur MCP) ──────────────────────────────


class JetonMcp(Base):
    """Jeton d'accès personnel d'un assistant (MCP). Montré une seule fois ; seul son SHA-256 est gardé.

    Il ne donne AUCUN accès à l'API de la console (ni session, ni approbation) : seulement au point /mcp,
    en lecture, ou en lecture + préparation d'ordres que des humains signent ensuite par passkey."""

    __tablename__ = "jetons_mcp"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    utilisateur_id: Mapped[str] = mapped_column(ForeignKey("utilisateurs.id", ondelete="CASCADE"), index=True)
    nom: Mapped[str] = mapped_column(String(60))
    portee: Mapped[str] = mapped_column(String(12))  # lecture, preparation
    jeton_sha256: Mapped[bytes] = mapped_column(LargeBinary(32), unique=True)
    debut: Mapped[str] = mapped_column(String(16))  # premiers caractères, pour le reconnaître dans la liste
    cree_le: Mapped[int] = mapped_column(BigInteger)
    expire_le: Mapped[int] = mapped_column(BigInteger)
    revoque_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    revoque_par: Mapped[str | None] = mapped_column(String(24), nullable=True)
    utilise_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    appels: Mapped[int] = mapped_column(BigInteger, default=0, server_default=text("0"))


# ── Lot 6 : coûts consolidés ────────────────────────────────────────────────
class CoutSaisi(Base):
    """Un coût mensuel fixe saisi dans la console pour un service ou une plateforme (donnée non secrète),
    quand aucune API de facturation n'est déclarée ou accessible. Montant et devise tels que saisis."""

    __tablename__ = "couts_saisis"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str] = mapped_column(String(64))
    plateforme: Mapped[str] = mapped_column(String(24))  # vercel, cloudflare, supabase, eas, github, serveur, autre
    libelle: Mapped[str] = mapped_column(String(80))
    montant: Mapped[Decimal] = mapped_column(Numeric(14, 2))
    devise: Mapped[str] = mapped_column(String(8))
    depuis: Mapped[str] = mapped_column(String(7))  # AAAA-MM, inclus
    jusqua: Mapped[str | None] = mapped_column(String(7), nullable=True)  # AAAA-MM, inclus ; None : en cours
    cree_par: Mapped[str] = mapped_column(String(24))
    cree_le: Mapped[int] = mapped_column(BigInteger)


class CoutReleve(Base):
    """Un montant mensuel lu par l'agent dans l'API de facturation d'un fournisseur (inventaire
    « connectors »), gardé pour l'historique. Devise telle que fournie ("" si l'API n'en donne pas)."""

    __tablename__ = "couts_releves"
    __table_args__ = (UniqueConstraint("espace_id", "projet", "connecteur", "mois", "devise"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str] = mapped_column(String(64))
    connecteur: Mapped[str] = mapped_column(String(32))
    fournisseur: Mapped[str] = mapped_column(String(16))
    mois: Mapped[str] = mapped_column(String(7))
    devise: Mapped[str] = mapped_column(String(8))
    montant: Mapped[Decimal] = mapped_column(Numeric(14, 2))
    detail: Mapped[str] = mapped_column(String(200), default="")
    releve_le: Mapped[int] = mapped_column(BigInteger)


# ── Codes de secours (planche v8 : C:appareils, C:connexion) ────────────────


class CodeSecours(Base):
    """Code de secours d'un membre : montré UNE fois à sa création, gardé haché. Ouvre une session (le temps
    d'ajouter un appareil) ; il ne signe aucun ordre : seuls les agents décident, sur passkey."""

    __tablename__ = "codes_secours"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    utilisateur_id: Mapped[str] = mapped_column(ForeignKey("utilisateurs.id", ondelete="CASCADE"), index=True)
    code_sha256: Mapped[bytes] = mapped_column(LargeBinary(32), unique=True)
    rang: Mapped[int] = mapped_column(Integer)
    cree_le: Mapped[int] = mapped_column(BigInteger)
    utilise_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)


# ── Écrans fidèles : mesures des conteneurs, requêtes, latences des sondes (D81) ─


class Mesure(Base):
    """Un point de série, non signé (informatif) : processeur et mémoire d'un conteneur, requêtes vues
    par kamal-proxy, latence d'une sonde. Gardé 8 jours, servi par fenêtre (« Observer un service »)."""

    __tablename__ = "mesures"
    __table_args__ = (Index("ix_mesures_projet_at", "espace_id", "projet", "at"),)
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"))
    agent_id: Mapped[str] = mapped_column(String(24))
    projet: Mapped[str] = mapped_column(String(64))
    cle: Mapped[str] = mapped_column(String(16))  # cpu, mem, req, err, p50, p95, p99, route, sonde, sonde_ok ; h_* (hôte, N1) ; prom, kuma (N2)
    service: Mapped[str] = mapped_column(String(64))
    env: Mapped[str] = mapped_column(String(32))
    etiquette: Mapped[str] = mapped_column(String(160))  # conteneur, route ou clé de sonde
    at: Mapped[int] = mapped_column(BigInteger)
    valeur: Mapped[float]


# ── App mobile : liaison du téléphone et notifications (docs/protocole-central-agent.md §32-§35) ─


class Liaison(Base):
    """Liaison d'un téléphone (planche v8 : M:lier ↔ C:appareil-ajout). La console crée un ticket à usage
    unique et de courte durée, montré en QR ; le téléphone le présente et reçoit un code d'appairage que
    l'humain compare des deux côtés ; la console approuve par passkey ; alors seulement le téléphone crée
    SA passkey, liée au compte. Ticket et secret du téléphone sont gardés hachés."""

    __tablename__ = "liaisons"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    utilisateur_id: Mapped[str] = mapped_column(ForeignKey("utilisateurs.id", ondelete="CASCADE"))
    ticket_sha256: Mapped[bytes] = mapped_column(LargeBinary(32), unique=True)
    etat: Mapped[str] = mapped_column(String(12))  # attente, scannee, approuvee, terminee, refusee
    cree_le: Mapped[int] = mapped_column(BigInteger)
    expire_le: Mapped[int] = mapped_column(BigInteger)
    secret_sha256: Mapped[bytes | None] = mapped_column(LargeBinary(32), nullable=True)  # celui du téléphone
    libelle: Mapped[str | None] = mapped_column(String(120), nullable=True)
    plateforme: Mapped[str | None] = mapped_column(String(8), nullable=True)  # ios, android
    code: Mapped[str | None] = mapped_column(String(8), nullable=True)  # d'appairage, comparé des deux côtés
    scannee_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    approuvee_par: Mapped[str | None] = mapped_column(String(120), nullable=True)
    defi_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    passkey_id: Mapped[str | None] = mapped_column(String(512), nullable=True)


class AppareilPush(Base):
    """Jeton de notification (Expo) d'un téléphone lié, attaché à SA passkey : retirer la passkey retire
    le jeton. Une notification ne porte jamais le contenu d'un ordre."""

    __tablename__ = "appareils_push"
    passkey_id: Mapped[str] = mapped_column(ForeignKey("passkeys.id", ondelete="CASCADE"), primary_key=True)
    utilisateur_id: Mapped[str] = mapped_column(ForeignKey("utilisateurs.id", ondelete="CASCADE"), index=True)
    jeton: Mapped[str] = mapped_column(String(200), unique=True)
    plateforme: Mapped[str] = mapped_column(String(8))
    cree_le: Mapped[int] = mapped_column(BigInteger)
    maj_le: Mapped[int] = mapped_column(BigInteger)


class Invitation(Base):
    """Invitation d'un membre (équipe, lot B, §37) : code à usage unique, gardé haché, avec échéance. La
    personne invitée crée SON compte avec SA passkey ; elle reste « en attente » jusqu'à l'approbation par
    passkey d'un gestionnaire, après comparaison d'un code affiché des deux côtés."""

    __tablename__ = "invitations"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    code_sha256: Mapped[bytes] = mapped_column(LargeBinary(32), unique=True)
    nom_prevu: Mapped[str | None] = mapped_column(String(120), nullable=True)  # « pour qui », aide-mémoire
    roles: Mapped[dict] = mapped_column(JSONB, default=dict)  # rôles proposés {env: role}
    cree_par: Mapped[str] = mapped_column(ForeignKey("utilisateurs.id", ondelete="CASCADE"))
    cree_le: Mapped[int] = mapped_column(BigInteger)
    expire_le: Mapped[int] = mapped_column(BigInteger)
    utilisee_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    utilisateur_id: Mapped[str | None] = mapped_column(String(24), nullable=True)  # le membre qui l'a utilisée
    revoquee_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # Back-office V2 : invitation du PROPRIÉTAIRE d'un espace créé par l'opérateur (la personne crée sa passkey
    # elle-même ; elle entre propriétaire et active, pour l'e-mail prévu seulement).
    proprietaire: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    email_prevu: Mapped[str | None] = mapped_column(String(254), nullable=True)


class Role(Base):
    """Rôle d'un membre dans un environnement (lecteur, preparateur, signataire). Le propriétaire n'en a pas :
    il a tous les droits. Sans ligne : lecteur. Le central l'applique à la préparation et à la signature ;
    l'agent applique sa propre copie (core.member.set), signée."""

    __tablename__ = "roles"
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), primary_key=True)
    utilisateur_id: Mapped[str] = mapped_column(ForeignKey("utilisateurs.id", ondelete="CASCADE"), primary_key=True)
    env: Mapped[str] = mapped_column(String(32), primary_key=True)
    role: Mapped[str] = mapped_column(String(16))
    maj_le: Mapped[int] = mapped_column(BigInteger)
    maj_par: Mapped[str | None] = mapped_column(String(24), nullable=True)


class Abonnement(Base):
    """Abonnement payant d'un espace (facturation, lot C, §41) : une ligne par espace. La formule elle-même reste
    sur l'espace (§36) ; ici, le rythme, la monnaie, le moyen de paiement et la période payée. Aucune donnée de
    carte : seulement les identifiants que rend le prestataire (client, moyen enregistré chez lui)."""

    __tablename__ = "abonnements"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), unique=True)
    formule: Mapped[str] = mapped_column(String(16))  # equipe
    cycle: Mapped[str] = mapped_column(String(8))  # mois | an
    devise: Mapped[str] = mapped_column(String(3))  # EUR | GNF
    moyen: Mapped[str] = mapped_column(String(16))  # carte | mobile_money | virement
    etat: Mapped[str] = mapped_column(String(16))  # actif | impaye | termine
    periode_debut: Mapped[int] = mapped_column(BigInteger)
    periode_fin: Mapped[int] = mapped_column(BigInteger)
    membres_factures: Mapped[list] = mapped_column(JSONB, default=list)  # identifiants facturés pour la période
    grace_jusqua: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    stripe_client: Mapped[str | None] = mapped_column(String(64), nullable=True)
    stripe_moyen: Mapped[str | None] = mapped_column(String(64), nullable=True)  # moyen enregistré chez Stripe
    cree_le: Mapped[int] = mapped_column(BigInteger)
    maj_le: Mapped[int] = mapped_column(BigInteger)
    fin_motif: Mapped[str | None] = mapped_column(String(120), nullable=True)


class Facture(Base):
    """Facture d'une période. Numérotée (F2026-00001, sans trou) quand elle est émise : à l'échéance, ou au
    paiement du passage à Équipe ; avant, un brouillon sans numéro. Les lignes, l'émetteur et le client sont
    figés à l'émission : la facture ne change plus ensuite (sauf son état)."""

    __tablename__ = "factures"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    genre: Mapped[str] = mapped_column(String(16))  # passage | echeance
    numero: Mapped[str | None] = mapped_column(String(24), unique=True, nullable=True)
    annee: Mapped[int | None] = mapped_column(Integer, nullable=True)
    rang: Mapped[int | None] = mapped_column(Integer, nullable=True)
    etat: Mapped[str] = mapped_column(String(16))  # brouillon | a_regler | payee | annulee | abandonnee
    formule: Mapped[str] = mapped_column(String(16))
    cycle: Mapped[str] = mapped_column(String(8))
    devise: Mapped[str] = mapped_column(String(3))
    total: Mapped[int] = mapped_column(BigInteger)  # unités mineures : centimes d'euro, francs guinéens
    periode_debut: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    periode_fin: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    lignes: Mapped[list] = mapped_column(JSONB, default=list)
    membres: Mapped[list] = mapped_column(JSONB, default=list)  # membres comptés en base (identifiants)
    emetteur: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    client: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    cree_le: Mapped[int] = mapped_column(BigInteger)
    emise_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    payee_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    annulee_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    motif: Mapped[str | None] = mapped_column(String(200), nullable=True)
    # Back-office V2 : facture d'avoir (montant négatif) liée à la facture qu'elle corrige.
    avoir_de: Mapped[str | None] = mapped_column(String(24), nullable=True)
    __table_args__ = (UniqueConstraint("annee", "rang", name="uq_factures_annee_rang"),)


class Paiement(Base):
    """Tentative de paiement d'une facture chez un prestataire (ou virement constaté par l'administration).
    Validé SEULEMENT après revérification auprès du prestataire (jamais sur la foi d'un webhook ou d'un retour
    de navigateur)."""

    __tablename__ = "paiements"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    facture_id: Mapped[str] = mapped_column(ForeignKey("factures.id", ondelete="CASCADE"), index=True)
    prestataire: Mapped[str] = mapped_column(String(16))  # stripe | djomy | virement
    moyen: Mapped[str] = mapped_column(String(16))  # carte | mobile_money | virement
    reference: Mapped[str | None] = mapped_column(String(128), nullable=True)  # session Checkout, transaction Djomy
    intention: Mapped[str | None] = mapped_column(String(128), nullable=True)  # PaymentIntent Stripe
    etat: Mapped[str] = mapped_column(String(16))  # en_attente | valide | echoue | en_double
    montant: Mapped[int] = mapped_column(BigInteger)
    devise: Mapped[str] = mapped_column(String(3))
    recu: Mapped[int | None] = mapped_column(BigInteger, nullable=True)  # net de frais (Djomy receivedAmount)
    statut_prestataire: Mapped[str | None] = mapped_column(String(40), nullable=True)
    detail: Mapped[str | None] = mapped_column(String(300), nullable=True)
    hors_session: Mapped[bool] = mapped_column(Boolean, default=False)  # prélèvement à l'échéance (carte enregistrée)
    par: Mapped[str | None] = mapped_column(String(24), nullable=True)
    cree_le: Mapped[int] = mapped_column(BigInteger)
    maj_le: Mapped[int] = mapped_column(BigInteger)
    verifie_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    __table_args__ = (UniqueConstraint("prestataire", "reference", name="uq_paiements_reference"),)


class EvenementPrestataire(Base):
    """Webhook déjà traité (idempotence) : un même événement rejoué n'a aucun effet de plus."""

    __tablename__ = "evenements_prestataires"
    prestataire: Mapped[str] = mapped_column(String(16), primary_key=True)
    evenement_id: Mapped[str] = mapped_column(String(128), primary_key=True)
    type: Mapped[str] = mapped_column(String(64))
    recu_le: Mapped[int] = mapped_column(BigInteger)


class Domaine(Base):
    """Domaine personnalisé d'un espace (lot E, §43) : un par espace. Un domaine VÉRIFIÉ n'appartient qu'à un
    espace (index unique partiel) ; une demande non vérifiée n'empêche personne de le prouver."""

    __tablename__ = "domaines"
    __table_args__ = (Index("ix_domaines_nom_verifie", "nom", unique=True, postgresql_where=text("verifie_le IS NOT NULL")),)
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), unique=True)
    nom: Mapped[str] = mapped_column(String(253), index=True)
    jeton: Mapped[str] = mapped_column(String(64))  # valeur attendue dans le TXT _kantama.<nom> (pas un secret)
    cree_le: Mapped[int] = mapped_column(BigInteger)
    cree_par: Mapped[str] = mapped_column(String(24))
    verifie_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    # Dernière vérification : {at, ok, raison, trouve}.
    verification: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    actif_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    actif_par: Mapped[str | None] = mapped_column(String(24), nullable=True)


class Marque(Base):
    """Marque de l'espace dans la console (lot E) : nom affiché, couleur d'accent, logo (PNG ou SVG assaini)."""

    __tablename__ = "marques"
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), primary_key=True)
    nom: Mapped[str | None] = mapped_column(String(40), nullable=True)
    couleur: Mapped[str | None] = mapped_column(String(7), nullable=True)
    logo: Mapped[bytes | None] = mapped_column(LargeBinary, nullable=True)
    logo_type: Mapped[str | None] = mapped_column(String(32), nullable=True)
    logo_sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    maj_le: Mapped[int] = mapped_column(BigInteger)
    maj_par: Mapped[str] = mapped_column(String(24))


# ── Authentification unique (lot F, §44) ────────────────────────────────────
class FournisseurSso(Base):
    """Fournisseur d'identité OIDC d'un espace (un seul). Le secret client est chiffré (AES-256-GCM,
    KANTAMA_SSO_CLE) : il n'est jamais renvoyé, ni journalisé. `empreinte` change avec l'identité du fournisseur
    (émetteur, client, secret) : un test réussi ne vaut que pour l'empreinte testée."""

    __tablename__ = "sso_fournisseurs"
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), primary_key=True)
    nom: Mapped[str] = mapped_column(String(60))
    emetteur: Mapped[str] = mapped_column(String(512))
    client_id: Mapped[str] = mapped_column(String(255))
    secret_chiffre: Mapped[bytes | None] = mapped_column(LargeBinary, nullable=True)
    domaines: Mapped[list] = mapped_column(JSONB, default=list)
    actif: Mapped[bool] = mapped_column(Boolean, default=False)
    obligatoire: Mapped[bool] = mapped_column(Boolean, default=False)
    provisionnement: Mapped[bool] = mapped_column(Boolean, default=False)
    session_duree_s: Mapped[int] = mapped_column(Integer)
    decouverte: Mapped[dict] = mapped_column(JSONB, default=dict)
    empreinte: Mapped[str] = mapped_column(String(64))
    teste_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    test: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    cree_le: Mapped[int] = mapped_column(BigInteger)
    maj_le: Mapped[int] = mapped_column(BigInteger)
    maj_par: Mapped[str] = mapped_column(String(24))


# ── Lot H : SCIM et SMS d'alerte (§46) ──────────────────────────────────────
class JetonScim(Base):
    """Jeton porteur SCIM d'un espace (un seul actif). Montré une seule fois ; seul son SHA-256 est gardé."""

    __tablename__ = "scim_jetons"
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), primary_key=True)
    jeton_sha256: Mapped[bytes] = mapped_column(LargeBinary(32), unique=True)
    debut: Mapped[str] = mapped_column(String(16))  # premiers caractères, pour le reconnaître
    cree_le: Mapped[int] = mapped_column(BigInteger)
    cree_par: Mapped[str] = mapped_column(String(24))
    utilise_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)


class AppelScim(Base):
    """Journal des appels SCIM d'un espace (les plus récents) : méthode, chemin, statut, résumé sans secret."""

    __tablename__ = "scim_appels"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    at: Mapped[int] = mapped_column(BigInteger)
    methode: Mapped[str] = mapped_column(String(8))
    chemin: Mapped[str] = mapped_column(String(200))
    statut: Mapped[int] = mapped_column(Integer)
    resume: Mapped[str] = mapped_column(String(300))


class EnvoiSms(Base):
    """Un SMS demandé (code de vérification ou alerte) : parti, refusé par une limite, ou en erreur. Sert aux
    limites de débit et au journal de la console. Jamais le texte ni le code ; le numéro tronqué seulement."""

    __tablename__ = "sms_envois"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    utilisateur_id: Mapped[str] = mapped_column(ForeignKey("utilisateurs.id", ondelete="CASCADE"), index=True)
    at: Mapped[int] = mapped_column(BigInteger, index=True)
    genre: Mapped[str] = mapped_column(String(12))  # code, alerte
    statut: Mapped[str] = mapped_column(String(12))  # envoye, limite, erreur
    alerte_id: Mapped[str | None] = mapped_column(String(24), nullable=True)
    numero: Mapped[str] = mapped_column(String(20))  # tronqué : +224 6•• •• •4 84
    reference: Mapped[str | None] = mapped_column(String(64), nullable=True)  # identifiant du fournisseur
    detail: Mapped[str | None] = mapped_column(String(200), nullable=True)


class Derive(Base):
    """Lot K (§49) : une dérive constatée par un agent entre l'état signé et l'état réel de son serveur. Ouverte et
    close par des AVIS SIGNÉS de l'agent (gardés tels quels dans `avis`) : le central ne peut ni en fabriquer une, ni en
    effacer une sans que la vérification hors ligne le voie. Jamais une valeur de variable : des noms, des empreintes."""

    __tablename__ = "derives"
    __table_args__ = (Index("uq_derives_ouverte", "agent_id", "cle", unique=True, postgresql_where=text("etat = 'ouverte'")),)
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    agent_id: Mapped[str] = mapped_column(ForeignKey("agents.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str] = mapped_column(String(64))
    cle: Mapped[str] = mapped_column(String(16))  # identifiant de l'agent (sujet + contrôle)
    sujet: Mapped[str] = mapped_column(String(200))
    controle: Mapped[str] = mapped_column(String(16))  # image, container, restart, env, content, unknown
    gravite: Mapped[str] = mapped_column(String(8))  # alert, outage
    attendu: Mapped[dict] = mapped_column(JSONB)
    observe: Mapped[dict] = mapped_column(JSONB)
    empreinte_observee: Mapped[str] = mapped_column(String(16))
    detail: Mapped[str] = mapped_column(String(500))
    depuis: Mapped[int] = mapped_column(BigInteger)  # signé par l'agent
    ouverte_le: Mapped[int] = mapped_column(BigInteger)
    maj_le: Mapped[int] = mapped_column(BigInteger)
    etat: Mapped[str] = mapped_column(String(8))  # ouverte, close
    close_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    resolution: Mapped[str | None] = mapped_column(String(16), nullable=True)  # observed, order, accepted
    ordre_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    avis: Mapped[list] = mapped_column(JSONB, default=list)  # [{octets, signature, sha256, status, at}]
    # Reconnaissance des déploiements (§66) : origine signée par l'agent (git : commit reconnu ; compose : sans commit vérifiable).
    origine: Mapped[dict | None] = mapped_column(JSONB, nullable=True)


class RapportConformite(Base):
    """Lot K (§49) : rapport de conformité généré (Entreprise) : octets exacts du JSON `kantama/conformite/v1`, son
    SHA-256 (inscrit au journal chaîné à la génération) et un résumé pour l'historique."""

    __tablename__ = "rapports_conformite"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    debut: Mapped[int] = mapped_column(BigInteger)
    fin: Mapped[int] = mapped_column(BigInteger)
    cree_le: Mapped[int] = mapped_column(BigInteger)
    cree_par: Mapped[str] = mapped_column(String(24))
    cree_par_nom: Mapped[str] = mapped_column(String(120))
    octets: Mapped[str] = mapped_column(Text)
    sha256: Mapped[str] = mapped_column(String(64))
    taille: Mapped[int] = mapped_column(Integer)
    resume: Mapped[dict] = mapped_column(JSONB, default=dict)


class RevueAcces(Base):
    """Lot L (§50) : une campagne de revue des accès (recertification). Close, elle garde le rapport de revue (octets exacts
    du JSON `kantama/revue-acces/v1`, son SHA-256 au journal chaîné) et la confirmation par passkey du gestionnaire qui l'a
    close (assertion WebAuthn sur SHA-256("kantama/revue-acces/v1" ‖ 0x00 ‖ octets)), vérifiable hors ligne."""

    __tablename__ = "revues_acces"
    __table_args__ = (Index("uq_revues_acces_en_cours", "espace_id", unique=True, postgresql_where=text("statut = 'en_cours'")),)
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    ouverte_le: Mapped[int] = mapped_column(BigInteger)
    echeance: Mapped[int] = mapped_column(BigInteger)
    ouverte_par: Mapped[str | None] = mapped_column(String(24), nullable=True)  # None : ouverte par le planning de l'espace
    ouverte_par_nom: Mapped[str] = mapped_column(String(120))
    statut: Mapped[str] = mapped_column(String(12))  # en_cours, close
    en_retard_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    close_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    close_par: Mapped[str | None] = mapped_column(String(24), nullable=True)
    close_par_nom: Mapped[str | None] = mapped_column(String(120), nullable=True)
    rapport: Mapped[str | None] = mapped_column(Text, nullable=True)  # base64url des octets exacts du rapport de revue
    rapport_sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    confirmation: Mapped[dict | None] = mapped_column(JSONB, nullable=True)  # {credential_id, authenticator_data, client_data_json, signature, libelle}
    resume: Mapped[dict] = mapped_column(JSONB, default=dict)


class ElementRevue(Base):
    """Lot L (§50) : un accès revu dans une campagne : rôle d'un membre dans un environnement, passkey, jeton d'assistant
    (MCP), jeton SCIM. La décision (confirmé, retiré) ne retire jamais seule une passkey de la confiance d'un agent : elle
    prépare les ordres signés habituels."""

    __tablename__ = "revues_acces_elements"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    revue_id: Mapped[str] = mapped_column(ForeignKey("revues_acces.id", ondelete="CASCADE"), index=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    membre_id: Mapped[str | None] = mapped_column(String(24), nullable=True)
    membre_nom: Mapped[str] = mapped_column(String(120))
    genre: Mapped[str] = mapped_column(String(12))  # role, passkey, jeton_mcp, jeton_scim
    cible: Mapped[str] = mapped_column(String(512))  # environnement, identifiant de passkey ou de jeton
    libelle: Mapped[str] = mapped_column(String(200))
    detail: Mapped[dict] = mapped_column(JSONB, default=dict)
    signalements: Mapped[list] = mapped_column(JSONB, default=list)
    decision: Mapped[str | None] = mapped_column(String(12), nullable=True)  # confirme, retire
    decide_par: Mapped[str | None] = mapped_column(String(24), nullable=True)
    decide_par_nom: Mapped[str | None] = mapped_column(String(120), nullable=True)
    decide_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    non_revu_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)  # échéance passée sans décision : signalé, rien de retiré
    suite: Mapped[dict | None] = mapped_column(JSONB, nullable=True)  # ce que le retrait a préparé : {ordres, sans_ordre, revoque, suspendue}


# ── Budgets de coûts (lot M, §51) ────────────────────────────────────────────


class Budget(Base):
    """Lot M (§51) : un budget MENSUEL dans UNE devise, pour l'espace (projet et plateforme vides), un projet, une
    plateforme, ou une plateforme d'un projet. Seuls les coûts de sa devise y comptent (aucune conversion) ; les
    autres sont listés à part. Un budget n'ordonne jamais rien : il avertit (alertes), il ne bloque aucun ordre."""

    __tablename__ = "budgets"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str | None] = mapped_column(String(64), nullable=True)  # None : tous les projets
    plateforme: Mapped[str | None] = mapped_column(String(24), nullable=True)  # None : toutes les plateformes
    libelle: Mapped[str] = mapped_column(String(80))
    montant: Mapped[Decimal] = mapped_column(Numeric(14, 2))
    devise: Mapped[str] = mapped_column(String(3))
    seuils: Mapped[list] = mapped_column(JSONB, default=list)  # pourcentages croissants, [50, 80, 100] par défaut
    panne_au_depassement: Mapped[bool] = mapped_column(Boolean, default=False)  # gravité « panne » (SMS) au-delà de 100 %
    # Par mois (AAAA-MM) : {montant, devise, consomme, pct, franchis [seuils], projection, maj_le} ; `franchis` ne
    # décroît jamais dans un mois (un seuil n'est signalé qu'une fois).
    etats: Mapped[dict] = mapped_column(JSONB, default=dict)
    cree_par: Mapped[str] = mapped_column(String(24))
    cree_le: Mapped[int] = mapped_column(BigInteger)
    modifie_le: Mapped[int] = mapped_column(BigInteger)


class CoutJour(Base):
    """Lot M (§51) : dernier montant du mois lu par l'agent (API de facturation) chaque jour UTC, par projet, connecteur et
    devise. Sert à repérer un coût qui bondit d'un jour à l'autre ; rien n'est estimé : ce sont les relevés tels quels."""

    __tablename__ = "couts_jours"
    __table_args__ = (UniqueConstraint("espace_id", "projet", "connecteur", "devise", "jour"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str] = mapped_column(String(64))
    connecteur: Mapped[str] = mapped_column(String(32))
    fournisseur: Mapped[str] = mapped_column(String(16))
    devise: Mapped[str] = mapped_column(String(8))
    mois: Mapped[str] = mapped_column(String(7))
    jour: Mapped[str] = mapped_column(String(10))  # AAAA-MM-JJ (UTC)
    montant: Mapped[Decimal] = mapped_column(Numeric(14, 2))  # cumul du mois au dernier relevé du jour
    releve_le: Mapped[int] = mapped_column(BigInteger)


class ReglagePlateforme(Base):
    """Back-office opérateur : réglage de la plateforme entière (inscriptions ouvertes, annonce affichée à tous)."""

    __tablename__ = "reglages_plateforme"
    cle: Mapped[str] = mapped_column(String(48), primary_key=True)
    valeur: Mapped[dict] = mapped_column(JSONB)
    maj_le: Mapped[int] = mapped_column(BigInteger)
    maj_par: Mapped[str | None] = mapped_column(String(24), nullable=True)


# ── Back-office V2 : forfaits, contrats, codes promo, équipe d'opérateurs ───
class Forfait(Base):
    """Forfait sur mesure (Entreprise négociée…) : une formule modèle + des droits surchargés + un prix. Chaque
    modification crée une version (ForfaitVersion) ; un contrat reste sur la version signée (voir contrats)."""

    __tablename__ = "forfaits"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    nom: Mapped[str] = mapped_column(String(48), unique=True)
    libelle: Mapped[str] = mapped_column(String(80))
    base: Mapped[str] = mapped_column(String(16))  # formule modèle : solo | equipe | entreprise
    version: Mapped[int] = mapped_column(Integer, default=1)
    droits: Mapped[dict] = mapped_column(JSONB, default=dict)  # champs de Droits surchargés
    prix: Mapped[int] = mapped_column(BigInteger, default=0)  # unités mineures
    devise: Mapped[str] = mapped_column(String(3))  # EUR | GNF | USD
    periode: Mapped[str] = mapped_column(String(8))  # mois | an
    mode: Mapped[str] = mapped_column(String(16))  # par_membre | forfaitaire
    cree_le: Mapped[int] = mapped_column(BigInteger)
    cree_par: Mapped[str] = mapped_column(String(24))
    maj_le: Mapped[int] = mapped_column(BigInteger)
    archive_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)


class ForfaitVersion(Base):
    __tablename__ = "forfaits_versions"
    forfait_id: Mapped[str] = mapped_column(ForeignKey("forfaits.id", ondelete="CASCADE"), primary_key=True)
    version: Mapped[int] = mapped_column(Integer, primary_key=True)
    libelle: Mapped[str] = mapped_column(String(80))
    base: Mapped[str] = mapped_column(String(16))
    droits: Mapped[dict] = mapped_column(JSONB, default=dict)
    prix: Mapped[int] = mapped_column(BigInteger)
    devise: Mapped[str] = mapped_column(String(3))
    periode: Mapped[str] = mapped_column(String(8))
    mode: Mapped[str] = mapped_column(String(16))
    cree_le: Mapped[int] = mapped_column(BigInteger)
    cree_par: Mapped[str] = mapped_column(String(24))


class Contrat(Base):
    """Forfait attribué à un espace, figé sur une version. Actif de `debut` à `fin` (ou sans fin, ou renouvelé) ;
    au-delà, l'espace retrouve la formule standard `retour`. Le contrat actif est reflété dans espaces.contrat."""

    __tablename__ = "contrats"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    forfait_id: Mapped[str] = mapped_column(ForeignKey("forfaits.id", ondelete="RESTRICT"), index=True)
    version: Mapped[int] = mapped_column(Integer)
    debut: Mapped[int] = mapped_column(BigInteger)
    fin: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    renouvellement: Mapped[bool] = mapped_column(Boolean, default=False)
    retour: Mapped[str] = mapped_column(String(16))  # formule standard à l'échéance
    reference: Mapped[str | None] = mapped_column(String(80), nullable=True)  # bon de commande
    notes: Mapped[str | None] = mapped_column(String(500), nullable=True)
    cree_le: Mapped[int] = mapped_column(BigInteger)
    cree_par: Mapped[str] = mapped_column(String(24))
    termine_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    termine_par: Mapped[str | None] = mapped_column(String(24), nullable=True)


class CodePromo(Base):
    """Code de réduction appliqué au passage à Équipe (checkout). Compté au paiement validé seulement."""

    __tablename__ = "codes_promo"
    code: Mapped[str] = mapped_column(String(32), primary_key=True)
    genre: Mapped[str] = mapped_column(String(12))  # pourcentage | montant
    valeur: Mapped[int] = mapped_column(BigInteger)  # % (1-100) ou unités mineures
    devise: Mapped[str | None] = mapped_column(String(3), nullable=True)  # pour un montant
    debut: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    fin: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    usages_max: Mapped[int | None] = mapped_column(Integer, nullable=True)
    usages: Mapped[int] = mapped_column(Integer, default=0)
    formules: Mapped[list] = mapped_column(JSONB, default=list)  # vide = toutes
    cree_le: Mapped[int] = mapped_column(BigInteger)
    cree_par: Mapped[str] = mapped_column(String(24))
    archive_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)


class Operateur(Base):
    """Équipe d'opérateurs ajoutée depuis le back-office (KANTAMA_OPERATEURS reste la racine : administrateurs)."""

    __tablename__ = "operateurs"
    utilisateur_id: Mapped[str] = mapped_column(ForeignKey("utilisateurs.id", ondelete="CASCADE"), primary_key=True)
    role: Mapped[str] = mapped_column(String(16))  # support | finance | administrateur
    ajoute_le: Mapped[int] = mapped_column(BigInteger)
    ajoute_par: Mapped[str] = mapped_column(String(24))


# ── Back-office V3 : accès, sécurité, notes ────────────────────────────────
class Connexion(Base):
    """Tentative d'ouverture de session (réussie ou non) : quand, d'où, avec quel navigateur, par quelle méthode.
    Enregistrée depuis le déploiement du back-office V3 (réglage « suivi_acces_depuis »), jamais reconstituée."""

    __tablename__ = "connexions"
    id: Mapped[int] = mapped_column(BigInteger, Identity(), primary_key=True)
    at: Mapped[int] = mapped_column(BigInteger, index=True)
    utilisateur_id: Mapped[str | None] = mapped_column(ForeignKey("utilisateurs.id", ondelete="SET NULL"), nullable=True, index=True)
    espace_id: Mapped[str | None] = mapped_column(ForeignKey("espaces.id", ondelete="SET NULL"), nullable=True, index=True)
    ip: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    navigateur: Mapped[str | None] = mapped_column(String(200), nullable=True)
    methode: Mapped[str] = mapped_column(String(16))  # passkey, secours, sso, inscription
    succes: Mapped[bool] = mapped_column(Boolean)
    raison: Mapped[str | None] = mapped_column(String(64), nullable=True)


class BlocageIp(Base):
    """Adresse IP ou plage (CIDR) refusée sur la connexion et les routes publiques sensibles, jusqu'à `fin_le`
    (NULL : jusqu'au retrait). Les agents ne sont concernés que si `agents` est posé, avec un motif."""

    __tablename__ = "blocages_ip"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    plage: Mapped[str] = mapped_column(String(64))
    motif: Mapped[str] = mapped_column(String(200))
    agents: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    cree_le: Mapped[int] = mapped_column(BigInteger)
    cree_par: Mapped[str] = mapped_column(String(24))
    fin_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    retire_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    refus: Mapped[int] = mapped_column(BigInteger, default=0, server_default=text("0"))


class NoteOperateur(Base):
    """Note interne du support sur un compte ou un espace (jamais montrée au client)."""

    __tablename__ = "notes_operateur"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    cible_type: Mapped[str] = mapped_column(String(12))  # utilisateur, espace
    cible_id: Mapped[str] = mapped_column(String(24), index=True)
    texte: Mapped[str] = mapped_column(String(2000))
    cree_le: Mapped[int] = mapped_column(BigInteger)
    cree_par: Mapped[str] = mapped_column(String(24))


class EtiquetteOperateur(Base):
    __tablename__ = "etiquettes_operateur"
    cible_type: Mapped[str] = mapped_column(String(12), primary_key=True)
    cible_id: Mapped[str] = mapped_column(String(24), primary_key=True)
    etiquette: Mapped[str] = mapped_column(String(32), primary_key=True)
    cree_le: Mapped[int] = mapped_column(BigInteger)
    cree_par: Mapped[str] = mapped_column(String(24))


class AvisDocumentation(Base):
    """« Cette page vous a-t-elle aidé ? » (docs.<principal>) : une réponse, sans aucune donnée personnelle (ni adresse,
    ni cookie, ni compte). `empreinte` : aléa tiré par le navigateur (localStorage), seulement pour écarter un second
    vote du même navigateur sur la même page ; il n'identifie personne."""

    __tablename__ = "avis_documentation"
    id: Mapped[int] = mapped_column(BigInteger, Identity(), primary_key=True)
    page: Mapped[str] = mapped_column(String(80), index=True)  # « » : accueil de la documentation
    utile: Mapped[bool] = mapped_column(Boolean)
    empreinte: Mapped[str | None] = mapped_column(String(64), nullable=True)
    cree_le: Mapped[int] = mapped_column(BigInteger, index=True)
    __table_args__ = (UniqueConstraint("page", "empreinte", name="uq_avis_documentation_page_empreinte"),)


class SignalementDocumentation(Base):
    """« Signaler une erreur » (docs.<principal>) : message libre ; `contact` seulement si la personne l'a laissé pour
    qu'on lui réponde. Ni adresse IP, ni cookie."""

    __tablename__ = "signalements_documentation"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    page: Mapped[str] = mapped_column(String(80), index=True)
    message: Mapped[str] = mapped_column(Text)
    contact: Mapped[str | None] = mapped_column(String(254), nullable=True)
    cree_le: Mapped[int] = mapped_column(BigInteger, index=True)
    traite_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    traite_par: Mapped[str | None] = mapped_column(String(24), nullable=True)


class SecuriteAnalyse(Base):
    """SecureCode (lot 1) : un rapport d'analyse de sécurité (images des services et code du projet) envoyé par l'agent
    (message « security_report », lecture seule, non signé). Nettoyé et borné par le central : identifiants de failles,
    paquets, versions, gravités ; pour un secret, le fichier, la ligne et la règle, JAMAIS sa valeur."""

    __tablename__ = "securite_analyses"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    agent_id: Mapped[str] = mapped_column(ForeignKey("agents.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str] = mapped_column(String(64))
    recu_le: Mapped[int] = mapped_column(BigInteger)
    recu_ms: Mapped[int] = mapped_column(BigInteger, default=0)  # ordre de réception (plusieurs rapports dans la même seconde)
    analyse_le: Mapped[int] = mapped_column(BigInteger)  # « at » de l'agent
    duree_ms: Mapped[int] = mapped_column(BigInteger, default=0)
    declencheur: Mapped[str] = mapped_column(String(16), default="schedule")  # schedule, request
    version: Mapped[str] = mapped_column(String(40), default="")
    base_le: Mapped[str] = mapped_column(String(40), default="")
    resume: Mapped[dict] = mapped_column(JSONB, default=dict)
    rapport: Mapped[dict] = mapped_column(JSONB, default=dict)
    erreur: Mapped[str | None] = mapped_column(String(400), nullable=True)


class Diagnostic(Base):
    """Assistant de diagnostic (lot 1) : une demande d'explication (ordre en échec, alerte, dérive) relayée à l'agent,
    et sa réponse (message « diagnostic_result »). Le contexte envoyé à Anthropic reste sur le serveur du projet : le
    central ne garde que la réponse nettoyée (résumé, causes, vérifications, actions suggérées filtrées)."""

    __tablename__ = "diagnostics"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    agent_id: Mapped[str] = mapped_column(ForeignKey("agents.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str] = mapped_column(String(64))
    sujet: Mapped[str] = mapped_column(String(8))  # order, alert, drift
    ref: Mapped[str] = mapped_column(String(64))
    question: Mapped[str] = mapped_column(String(1000), default="")
    statut: Mapped[str] = mapped_column(String(12))  # en_cours, ok, erreur
    resultat: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    erreur: Mapped[str | None] = mapped_column(String(400), nullable=True)
    code: Mapped[str | None] = mapped_column(String(24), nullable=True)
    modele: Mapped[str] = mapped_column(String(64), default="")
    usage: Mapped[dict] = mapped_column(JSONB, default=dict)
    par: Mapped[str | None] = mapped_column(String(24), nullable=True)
    demande_le: Mapped[int] = mapped_column(BigInteger)
    recu_le: Mapped[int | None] = mapped_column(BigInteger, nullable=True)


class PropositionGit(Base):
    """Déploiement préparé à partir de Git : un commit de la branche suivie que l'agent propose (message « git_update »,
    lecture seule, non signé). Le central présente la proposition ; l'ordre se prépare au clic et se signe."""

    __tablename__ = "propositions_git"
    id: Mapped[str] = mapped_column(String(24), primary_key=True)
    espace_id: Mapped[str] = mapped_column(ForeignKey("espaces.id", ondelete="CASCADE"), index=True)
    agent_id: Mapped[str] = mapped_column(ForeignKey("agents.id", ondelete="CASCADE"), index=True)
    projet: Mapped[str] = mapped_column(String(64))
    branche: Mapped[str] = mapped_column(String(255))
    commit: Mapped[str] = mapped_column(String(40))
    precedent: Mapped[str] = mapped_column(String(40), default="")  # commit qui tournait
    titre: Mapped[str] = mapped_column(String(200), default="")
    auteur: Mapped[str] = mapped_column(String(100), default="")
    url: Mapped[str | None] = mapped_column(String(300), nullable=True)
    ci_etat: Mapped[str] = mapped_column(String(16))  # success, failure, pending, absent, blocked
    ci_url: Mapped[str | None] = mapped_column(String(300), nullable=True)
    ci_details: Mapped[str] = mapped_column(String(300), default="")
    services: Mapped[list] = mapped_column(JSONB, default=list)
    raison: Mapped[str] = mapped_column(String(300), default="")
    procedure: Mapped[str] = mapped_column(String(64))
    env: Mapped[str] = mapped_column(String(32))
    after_deploy: Mapped[str] = mapped_column(String(1024), default="")
    # en_attente (à signer), ci_en_echec, depassee (un commit plus récent l'a remplacée), deployee
    statut: Mapped[str] = mapped_column(String(16))
    recu_le: Mapped[int] = mapped_column(BigInteger)
    maj_le: Mapped[int] = mapped_column(BigInteger)
