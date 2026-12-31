"use client";
// Écran de confiance : relire puis signer un ordre (planche v8 : C:relire, C:passkey, C:execution, C:recu).
//
// Tout ce qui est affiché comme « ce que vous signez » est DÉCODÉ DANS LE NAVIGATEUR à partir des
// octets exacts de l'ordre, et le défi présenté à la passkey est recalculé ici et comparé à celui du
// central. La commande vient de la déclaration (kantama.yaml) : l'agent refait sa propre substitution.
//
// Lot 5 (core.secrets.apply) : l'ordre ne porte que l'empreinte du lot chiffré. Le tiroir relit le lot
// joint, recalcule son SHA-256, vérifie qu'il vise le même agent, projet, environnement et service, et
// qu'il est chiffré pour la clé que l'agent a signée ; il n'affiche que des noms, jamais une valeur.
//
// Lot J : une procédure montre TOUTES ses étapes, relues dans les octets, signées en une fois ; un ordre planifié
// montre l'heure et la fenêtre signées (« Planifier » refait les octets avant toute signature) et s'annule par un
// ordre signé core.schedule.cancel.
//
// Lot L : quand la politique de l'agent bloque un brouillon et que SA section d'urgence le permet, « Urgence » refait les
// octets avec une justification (signée par chaque gestionnaire) ; un ordre d'urgence montre sa justification, sa carence
// et sa fenêtre relues dans les octets, s'oppose par un ordre signé core.emergency.veto, et se revoit après coup.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ErreurApi, type Declaration, type FormuleVue, type HorsLigneVue, type OrdreVue, type PasskeyVue, type ProjetVue, type VariablesVue } from "@/lib/api";
import { dans, depuisChampLocal, etapesDe, fenetre, fuseauAppareil, planificationDe, STATUTS_ETAPE, versChampLocal } from "@/lib/procedure";
import { titreOrdre } from "@/lib/vue";
import { useFlux } from "@/lib/flux";
import { explicationGarde } from "@/lib/observation";
import {
  argvAffiche,
  commandeAffichee,
  date,
  decoderOrdre,
  decoderResultat,
  defiConforme,
  dureeMs,
  dureeValidite,
  differable,
  EFFETS_VARIABLES,
  executeeParAgent,
  gesteConnecteur,
  groupee,
  heure,
  idCourt,
  LIBELLES_STATUT,
  rebours,
  taille,
  type ContenuOrdre,
  estProduction,
} from "@/lib/ordre";
import { decoderLot, empreinteLot, type Lot, verifierAnnonce } from "@/lib/secrets";
import { LIBELLES_SECOURS, phraseRegle, resumePlages, verifierPiece, type DocumentPolitique } from "@/lib/politique";
import { verifierContenu } from "@/lib/fichiers";
import { duree as dureeUrgence, erreurJustification, JUSTIFICATION_MAX, LIBELLES_REGLES, urgenceDe } from "@/lib/urgence";
import { deB64 } from "@/lib/b64";
import { PasskeyAnnulee, passkeysDisponibles, signerDefi } from "@/lib/webauthn";
import { Deroule } from "./Deroule";
import { SectionFumee } from "./ListeFumee";
import { rapportsFumee } from "@/lib/fumee";
import { Expliquer } from "./Expliquer";
import { DerivesSignees } from "./DerivesSignees";
import { ACTION_ACCEPTER } from "@/lib/derive";
import { Icone } from "./Icone";
import { Empreinte, Enclos, Sceau } from "./marque";
import { PLATEFORMES } from "./Plateforme";
import { QrCode } from "./QrCode";
import { useSession } from "./session";
import { useTel } from "@/lib/ecran";

const DUREE = 300;
/** L'agent transmet en direct les 1 000 premières lignes d'une exécution ; au-delà, seules les
 * dernières lignes, jointes au résultat signé, sont affichées. */
const LIGNES_EN_DIRECT = 1000;

function useMaintenant(actif: boolean) {
  const [t, setT] = useState(() => Date.now() / 1000);
  useEffect(() => {
    if (!actif) return;
    const i = setInterval(() => setT(Date.now() / 1000), 1000);
    return () => clearInterval(i);
  }, [actif]);
  return t;
}

/** Lot 5 : le lot joint, relu et vérifié contre l'ordre signé et la clé signée de l'agent. */
type LotVerifie = { lot: Lot; versions: Map<string, number>; fichier: string | null; kind: string | null; referenced?: boolean; keyId: string | null; erreur: string | null };

async function verifierLot(o: OrdreVue, c: ContenuOrdre): Promise<LotVerifie> {
  if (!o.lot) throw new Error("Le lot chiffré de cet ordre est introuvable : ne le signez pas.");
  const lot = decoderLot(o.lot.octets);
  const base: LotVerifie = { lot, versions: new Map(), fichier: null, kind: null, keyId: null, erreur: null };
  if ((await empreinteLot(deB64(o.lot.octets))) !== c.params.batch) return { ...base, erreur: "Le lot joint n'est pas celui que l'ordre signe (empreinte différente) : ne le signez pas." };
  if (lot.agent !== c.agent || lot.project !== c.project || lot.env !== c.env || lot.service !== c.params.service) {
    return { ...base, erreur: "Le lot vise un autre agent, projet, environnement ou service que l'ordre : ne le signez pas." };
  }
  const vv = await api.get<VariablesVue>(`/v1/projets/${encodeURIComponent(c.project)}/variables`);
  const f = vv.fichiers.find((x) => x.env === c.env && x.service === lot.service);
  const versions = new Map((f?.variables ?? []).map((x) => [x.name, x.version] as const));
  const plus = { ...base, versions, fichier: f?.file ?? null, kind: f?.kind ?? null, referenced: f?.referenced };
  if (!vv.agent || !vv.cle) return { ...plus, erreur: "L'agent n'a pas annoncé de clé de chiffrement : ce lot ne peut pas être vérifié." };
  // La clé doit être signée par l'identité dont l'empreinte est DANS l'ordre signé.
  const cle = await verifierAnnonce(vv.cle, vv.agent.cle_identite, c.agent).catch((e: Error) => e);
  if (cle instanceof Error) return { ...plus, erreur: cle.message };
  if (cle.annonce.key_id !== lot.key_id) return { ...plus, keyId: cle.annonce.key_id, erreur: "Le lot est chiffré pour une autre clé que celle, signée, de l'agent : ne le signez pas." };
  return { ...plus, keyId: cle.annonce.key_id };
}

/** Nombre de l'ordre (10 à 99), tiré de SHA-256(id) : le même sur chaque appareil, comme le sceau. */
function useNombre(id: string): number | null {
  const [n, setN] = useState<number | null>(null);
  useEffect(() => {
    let vivant = true;
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(`kantama/nombre/v1:${id}`)).then((h) => vivant && setN(10 + (new Uint8Array(h)[0] % 90)));
    return () => {
      vivant = false;
    };
  }, [id]);
  return n;
}

function valeur(v: string | number | boolean): string {
  if (typeof v === "boolean") return v ? "oui" : "non";
  return typeof v === "string" ? `"${v}"` : String(v);
}

export function TiroirOrdre({ ordre: initial, onFermer, onChange }: { ordre: OrdreVue; onFermer: () => void; onChange?: (o: OrdreVue) => void }) {
  const [ordre, setOrdre] = useState(initial);
  const [erreur, setErreur] = useState<string | null>(null);
  const [enCours, setEnCours] = useState<"signer" | "abandonner" | null>(null);
  const [defiOk, setDefiOk] = useState<Uint8Array<ArrayBuffer> | null | undefined>(undefined);
  const panneau = useRef<HTMLElement>(null);
  const [verifLot, setVerifLot] = useState<LotVerifie | { erreur: string; lot?: undefined } | null>(null);

  // Partie B (C:preparer-relire, C:relire-coche) : garde « montant inhabituel ». Tant que la case n'est pas
  // cochée, rien ne se signe ; cochée, elle fait partie des octets signés.
  const [verification, setVerification] = useState(false);
  async function verifierMontant(param: string) {
    setVerification(true);
    setErreur(null);
    try {
      const o = await api.post<OrdreVue>(`/v1/ordres/${encodeURIComponent(ordre.id)}/verification`, { params: [param] });
      setOrdre(o);
      onChange?.(o);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Vérification refusée.");
    } finally {
      setVerification(false);
    }
  }
  // Partie B : le bouton dit la conséquence d'un montant vérifié (« Signer et débloquer 1 250 000 GNF »).
  const consequence = useMemo(() => {
    const g = (ordre.gardes ?? [])[0];
    if (!g) return null;
    const verbe = (ordre.declaration?.label ?? "").split(" ")[0]?.toLowerCase() || "exécuter";
    return `Signer et ${verbe} ${g.valeur.toLocaleString("fr-FR")}${g.unite ? ` ${g.unite}` : ""}`;
  }, [ordre.gardes, ordre.declaration]);
  const contenu: ContenuOrdre | null = useMemo(() => {
    try {
      return decoderOrdre(ordre.octets);
    } catch {
      return null;
    }
  }, [ordre.octets]);
  // Lot G : ordre « en différé » (Entreprise). Le choix refait les octets AVANT toute signature : la validité
  // fait partie de ce que chacun signe, et c'est l'agent qui l'applique.
  const [horsLigne, setHorsLigne] = useState<HorsLigneVue | null>(null);
  const [changeValidite, setChangeValidite] = useState(false);
  useEffect(() => {
    if (initial.statut !== "draft") return;
    api.get<HorsLigneVue>("/v1/espace/hors-ligne").then(setHorsLigne, () => undefined);
  }, [initial.statut]);
  async function choisirValidite(duree: number | null) {
    setChangeValidite(true);
    setErreur(null);
    try {
      const o = await api.post<OrdreVue>(`/v1/ordres/${encodeURIComponent(ordre.id)}/differe`, { duree_s: duree });
      setOrdre(o);
      onChange?.(o);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Validité refusée.");
    } finally {
      setChangeValidite(false);
    }
  }
  // Lot J : ordre planifié (Entreprise). « Planifier » refait les octets AVANT toute signature : l'heure et la fenêtre
  // font partie de ce que chacun signe, et c'est l'agent qui attend cette heure.
  const [droitPlan, setDroitPlan] = useState(false);
  const [changePlan, setChangePlan] = useState(false);
  const [quand, setQuand] = useState(() => versChampLocal(Math.ceil((Date.now() / 1000 + 3600) / 900) * 900));
  const [fenPlan, setFenPlan] = useState(1800);
  useEffect(() => {
    if (initial.statut !== "draft") return;
    api.get<FormuleVue>("/v1/formule").then((f) => setDroitPlan(!!f.droits.ordres_planifies), () => undefined);
  }, [initial.statut]);
  async function planifier(a: number | null) {
    setChangePlan(true);
    setErreur(null);
    try {
      const o = await api.post<OrdreVue>(`/v1/ordres/${encodeURIComponent(ordre.id)}/planification`, { planifie_a: a, fenetre_s: a === null ? null : fenPlan });
      const complet = { ...ordre, ...o, declaration: ordre.declaration ?? o.declaration };
      setOrdre(complet);
      onChange?.(complet);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Planification refusée.");
    } finally {
      setChangePlan(false);
    }
  }
  // Lot L : accès d'urgence (bris de glace), opposition pendant la carence, revue après coup.
  const [urgenceOuverte, setUrgenceOuverte] = useState(false);
  const [justification, setJustification] = useState("");
  const [enUrgence, setEnUrgence] = useState<"demande" | "opposition" | "revue" | null>(null);
  const [commentaire, setCommentaire] = useState("");
  async function demanderUrgence() {
    setEnUrgence("demande");
    setErreur(null);
    try {
      const o = await api.post<OrdreVue>(`/v1/ordres/${encodeURIComponent(ordre.id)}/urgence`, { justification });
      const complet = { ...ordre, ...o, declaration: ordre.declaration ?? o.declaration, urgence_offre: null };
      setOrdre(complet);
      onChange?.(complet);
      setUrgenceOuverte(false);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Accès d'urgence refusé.");
    } finally {
      setEnUrgence(null);
    }
  }
  async function opposer() {
    setEnUrgence("opposition");
    setErreur(null);
    try {
      // L'opposition est un ordre signé à son tour (une passkey) : il s'ouvre ici, à relire et signer.
      const o = await api.post<OrdreVue>(`/v1/ordres/${encodeURIComponent(ordre.id)}/opposition`);
      setOrdre(o);
      onChange?.(o);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Opposition impossible.");
    } finally {
      setEnUrgence(null);
    }
  }
  async function revoir() {
    setEnUrgence("revue");
    setErreur(null);
    try {
      await api.post(`/v1/urgences/${encodeURIComponent(ordre.id)}/revue`, { commentaire });
      await recharger();
      setCommentaire("");
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Revue refusée.");
    } finally {
      setEnUrgence(null);
    }
  }
  const [annulation, setAnnulation] = useState(false);
  async function annulerPlanifie() {
    setAnnulation(true);
    setErreur(null);
    try {
      // L'annulation est un ordre signé à son tour : il s'ouvre ici, à relire et signer.
      const o = await api.post<OrdreVue>(`/v1/ordres/${encodeURIComponent(ordre.id)}/annulation`);
      setOrdre(o);
      onChange?.(o);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Annulation impossible.");
    } finally {
      setAnnulation(false);
    }
  }
  const etapes = useMemo(() => etapesDe(contenu), [contenu]);
  const plan = useMemo(() => planificationDe(contenu), [contenu]);
  const urgence = useMemo(() => urgenceDe(contenu), [contenu]);
  // Libellés des étapes : la liste fermée annoncée par l'agent du projet (affichage seulement).
  const [declsProjet, setDeclsProjet] = useState<Record<string, Declaration>>({});
  useEffect(() => {
    if (!etapes.length) return;
    api.get<ProjetVue>(`/v1/projets/${encodeURIComponent(ordre.projet)}`).then((p) => setDeclsProjet(Object.fromEntries(p.actions.map((d) => [d.id, d]))), () => undefined);
  }, [etapes.length, ordre.projet]);
  const gardesAffichees = [...new Set([...(ordre.gardes ?? []).map((g) => g.param), ...Object.keys(contenu?.verified ?? {})])];
  const aCocher = gardesAffichees.some((p) => !contenu?.verified?.[p]);

  useEffect(() => setOrdre(initial), [initial]);
  // Lot 5 : relecture du lot chiffré joint (empreinte, destinataire, clé de l'agent).
  const avecLot = ordre.action === "core.secrets.apply";
  const lotOctets = ordre.lot?.octets;
  useEffect(() => {
    let vivant = true;
    if (!avecLot || !contenu) return;
    verifierLot(ordre, contenu).then(
      (v) => vivant && setVerifLot(v),
      (e) => vivant && setVerifLot({ erreur: e instanceof Error ? e.message : "Lot illisible : ne le signez pas." }),
    );
    return () => {
      vivant = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [avecLot, lotOctets, contenu]);
  useEffect(() => {
    let vivant = true;
    if (ordre.statut !== "draft") return;
    defiConforme(ordre.octets, ordre.defi).then((d) => vivant && setDefiOk(d));
    return () => {
      vivant = false;
    };
  }, [ordre.octets, ordre.defi, ordre.statut]);

  const recharger = useCallback(async () => {
    try {
      const o = await api.get<OrdreVue>(`/v1/ordres/${encodeURIComponent(ordre.id)}`);
      setOrdre(o);
      onChange?.(o);
    } catch {
      /* le flux réessaiera */
    }
  }, [ordre.id, onChange]);

  useFlux((e) => {
    if (e.data && (e.data as { ordre?: string }).ordre === ordre.id) recharger();
  });

  useEffect(() => {
    panneau.current?.focus();
    const echap = (e: KeyboardEvent) => e.key === "Escape" && !enCours && onFermer();
    document.addEventListener("keydown", echap);
    return () => document.removeEventListener("keydown", echap);
  }, [onFermer, enCours]);

  const brouillon = ordre.statut === "draft";
  const t = useMaintenant(brouillon || ordre.statut === "scheduled" || ordre.statut === "retenu");
  // Lot J : un ordre planifié se signe avant son heure (le central refuse après) ; le compte à rebours la vise.
  const reste = (plan && brouillon ? plan.a : ordre.expire_le) - t;
  // Lot G : validité lue dans les octets signés (5 minutes, ou celle choisie en différé).
  const validite = contenu ? (plan ? plan.a : contenu.expires_at) - contenu.issued_at : DUREE;
  const differe = contenu?.deferred === true;
  const expire = brouillon && reste <= 0;
  const decl = ordre.declaration ?? null;
  const libelle = decl?.label ?? ordre.action;
  const titre = titreOrdre(libelle, contenu?.params);
  const verbe = (libelle.split(/\s+/)[0] ?? "").toLowerCase();
  // Lot 3 : ordres exécutés par l'agent lui-même (build, bascule) : déroulé en direct + résultat signé.
  const deploiement = ["core.deploy", "core.rollback", "core.preview.deploy", "core.preview.remove", "core.compose.deploy", "core.compose.rollback"].includes(ordre.action);
  const previsu = ordre.action.startsWith("core.preview.");
  // Déploiement compose : commit, services et gestes après déploiement, relus dans les octets signés.
  const compose = ordre.action.startsWith("core.compose.");
  const servicesSignes = compose && typeof contenu?.params.services === "string" ? contenu.params.services.split(",").filter(Boolean) : [];
  const gestesSignes = compose && typeof contenu?.params.after_deploy === "string" ? contenu.params.after_deploy.split(",").filter(Boolean) : [];
  // Lot 4 : action métier (commande dans un service) et redémarrage : sortie en direct + résultat signé.
  const execute = executeeParAgent(ordre.action);
  // Lot 5 : sauvegarde et restauration d'essai : déroulé + métadonnées signées (jamais le contenu).
  const sauvegarde = ordre.action === "core.backup.run" || ordre.action === "core.backup.test";
  // Lot 6 : geste sur une plateforme : l'agent appelle l'API fixe du fournisseur avec son jeton.
  const connecteur = gesteConnecteur(ordre.action);
  // Lot J : une procédure a son propre déroulé, étape par étape.
  const procedure = ordre.action === "core.procedure.run";
  const metier = execute && !deploiement && !avecLot && !sauvegarde && !connecteur && !procedure;
  // Lot I : core.policy.set porte l'empreinte d'une politique jointe ; elle est relue et vérifiée ici avant de signer.
  const avecPolitique = ordre.action === "core.policy.set";
  const [verifPol, setVerifPol] = useState<{ doc: DocumentPolitique | null; erreur: string | null } | null>(null);
  const pieceOctets = ordre.politique_jointe?.octets;
  const empreinteSignee = contenu?.params.policy_sha256;
  useEffect(() => {
    let vivant = true;
    if (!avecPolitique) return;
    if (!pieceOctets) {
      setVerifPol({ doc: null, erreur: "La politique jointe à cet ordre est introuvable : ne le signez pas." });
      return;
    }
    verifierPiece(pieceOctets, empreinteSignee).then((r) => vivant && setVerifPol(r));
    return () => {
      vivant = false;
    };
  }, [avecPolitique, pieceOctets, empreinteSignee]);
  // Lot N8 : core.config.apply porte l'empreinte d'un contenu joint ; il est relu et vérifié ici avant de signer.
  const avecFichier = ordre.action === "core.config.apply";
  const [verifFic, setVerifFic] = useState<{ texte: string | null; erreur: string | null } | null>(null);
  const ficOctets = ordre.fichier_joint?.octets;
  const ficSignee = contenu?.params.sha256;
  useEffect(() => {
    let vivant = true;
    if (!avecFichier || ficSignee === undefined) return;
    verifierContenu(ficOctets, ficSignee).then((r) => vivant && setVerifFic(r));
    return () => {
      vivant = false;
    };
  }, [avecFichier, ficOctets, ficSignee]);
  const lotPret =
    (!avecLot || (verifLot !== null && !verifLot.erreur)) && (!avecPolitique || (verifPol !== null && !verifPol.erreur)) && (!avecFichier || (verifFic !== null && !verifFic.erreur));
  // Le résultat est relu dans les octets signés par l'agent (pas dans un résumé du central).
  const signe = useMemo(() => (ordre.resultat ? decoderResultat(ordre.resultat.octets) : null), [ordre.resultat]);
  // Dès que l'agent a accepté l'action, le panneau descend sur sa sortie (une seule fois).
  const surServeur = useRef<HTMLDivElement>(null);
  const descendu = useRef(false);
  const accepteParAgent = ordre.recu?.status === "accepted";
  useEffect(() => {
    if (!metier || !accepteParAgent || descendu.current) return;
    descendu.current = true;
    surServeur.current?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [metier, accepteParAgent]);
  const production = estProduction(ordre.env);
  const manquantes = Math.max(0, ordre.requises - ordre.signees);
  // Équipe (lot B) : mon rôle ne permet pas de signer ici, ou l'ordre attend un AUTRE membre (signers).
  const attendus = (ordre.en_attente_de ?? []).filter((x) => !x.moi).map((x) => x.nom);
  const bloque: string | null =
    ordre.je_peux_signer === false
      ? "Votre rôle ne permet pas de signer cet ordre"
      : (ordre.membres_requis ?? 1) > 1 && ordre.attend_ma_signature === false
        ? "En attente d'un autre membre"
        : null;
  // Planche v8 : l'agent de l'ordre (en ligne ?), les autres appareils de confiance, le nombre de l'ordre.
  const { projets } = useSession();
  const tel = useTel(); // planche T:relire : feuille plein écran au téléphone
  const pj = projets?.find((p) => p.nom === ordre.projet);
  const agentEnLigne = !!pj?.agent?.dernier_signe && Date.now() / 1000 - pj.agent.dernier_signe <= 60;
  const [passkeys, setPasskeys] = useState<PasskeyVue[] | null>(null);
  useEffect(() => {
    api.get<PasskeyVue[]>("/v1/passkeys").then(setPasskeys, () => undefined);
  }, []);
  const cetAppareil = passkeys?.find((p) => p.cet_appareil)?.libelle ?? null;
  const autres = (passkeys ?? []).filter((p) => !p.cet_appareil && !ordre.signataires.some((x) => p.id.startsWith(x.passkey))).map((p) => p.libelle);
  const nombre = useNombre(ordre.id);
  const [copie, setCopie] = useState<string | null>(null);
  const lienOrdre = typeof window === "undefined" ? "" : `${window.location.origin}/a-signer?ordre=${encodeURIComponent(ordre.id)}`;
  async function copier(texte: string, quoi: string) {
    try {
      await navigator.clipboard.writeText(texte);
      setCopie(quoi);
      setTimeout(() => setCopie(null), 2000);
    } catch {
      setErreur("Copie impossible : le navigateur refuse l'accès au presse-papiers.");
    }
  }

  async function signer() {
    if (!ordre.defi || !defiOk || !lotPret) return;
    setErreur(null);
    setEnCours("signer");
    try {
      const credential = await signerDefi(defiOk, ordre.rp_id);
      const o = await api.post<OrdreVue>(`/v1/ordres/${encodeURIComponent(ordre.id)}/approbations`, { credential });
      const complet = { ...ordre, ...o, declaration: ordre.declaration, rp_id: ordre.rp_id, lot: ordre.lot };
      setOrdre(complet);
      onChange?.(complet);
    } catch (e) {
      if (e instanceof PasskeyAnnulee) setErreur("Signature annulée : rien n'a été envoyé.");
      else setErreur(e instanceof Error ? e.message : "Signature impossible.");
      if (e instanceof ErreurApi && (e.statut === 409 || e.statut === 410)) recharger();
    } finally {
      setEnCours(null);
    }
  }

  async function abandonner() {
    setErreur(null);
    setEnCours("abandonner");
    try {
      const o = await api.post<OrdreVue>(`/v1/ordres/${encodeURIComponent(ordre.id)}/abandon`);
      const complet = { ...ordre, ...o, declaration: ordre.declaration, rp_id: ordre.rp_id, lot: ordre.lot };
      setOrdre(complet);
      onChange?.(complet);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Abandon impossible.");
    } finally {
      setEnCours(null);
    }
  }

  // ── En-tête ──
  let enTete: React.ReactNode;
  let surTitre: string;
  if (brouillon && !expire) {
    enTete = <Enclos part={reste / validite} taille={72} etat={ordre.signee_par_moi ? "attente" : "vous"} temps={rebours(reste)} />;
    surTitre = bloque
      ? ordre.je_peux_signer === false ? "En attente d'un signataire" : "En attente d'un autre membre"
      : ordre.signee_par_moi ? "En attente du second appareil" : "Ordre à signer";
  } else if (brouillon || ordre.statut === "expired" || ordre.statut === "abandoned") {
    enTete = <Enclos taille={72} etat="expire" />;
    surTitre = ordre.statut === "abandoned" ? "Ordre abandonné" : "Ordre expiré";
  } else if (ordre.statut === "scheduled") {
    enTete = <Enclos part={plan ? Math.max(0, Math.min(1, (plan.a - t) / Math.max(1, plan.a - (contenu?.issued_at ?? plan.a)))) : 1} taille={72} etat="signe" temps={plan && plan.a > t ? rebours(plan.a - t) : undefined} />;
    surTitre = plan && plan.a > t ? `Planifié · gardé par l'agent, exécuté ${dans(plan.a - t)}` : "Planifié · l'heure est venue, en attente du résultat";
  } else if (ordre.statut === "cancelled") {
    enTete = <Enclos taille={72} etat="expire" />;
    surTitre = "Annulé avant son heure · résultat signé de l'agent";
  } else if (ordre.statut === "succeeded" || ordre.statut === "failed") {
    enTete = <Enclos taille={72} etat={ordre.statut === "succeeded" ? "signe" : "expire"} />;
    surTitre = ordre.statut === "succeeded" ? "Exécuté · reçu de l'agent" : "Échec · résultat signé de l'agent";
  } else if (execute && ordre.statut === "accepted") {
    enTete = <Enclos part={1} taille={72} etat="signe" />;
    surTitre = "Exécution en cours";
  } else if (ordre.statut === "accepted" || ordre.statut === "refused") {
    enTete = <Enclos taille={72} etat="signe" />;
    surTitre = ordre.statut === "accepted" ? "Accepté · reçu signé de l'agent" : "Refusé par l'agent · reçu signé";
  } else if (urgence && ordre.statut === "retenu") {
    enTete = <Enclos part={Math.max(0, Math.min(1, (urgence.a - t) / Math.max(1, urgence.carence)))} taille={72} etat="signe" temps={urgence.a > t ? rebours(urgence.a - t) : undefined} />;
    surTitre = urgence.a > t ? `Signé · retenu jusqu'à la fin de la carence, ${dans(urgence.a - t)}` : "Carence terminée · transmission à l'agent";
  } else {
    enTete = <Enclos part={1} taille={72} etat="signe" />;
    surTitre = ordre.statut === "sent" ? "Transmis · en attente du reçu de l'agent" : "Signé · en attente de la connexion de l'agent";
  }

  const commande = contenu ? commandeAffichee(decl?.command, contenu.params) : [];
  // Première ligne : la partie fixe ; chaque « --option {valeur} » a sa propre ligne en dessous.
  const brut = decl?.command ?? [];
  const fixes = commande.filter((m, i) => !brut[i]?.includes("{") && !(m.startsWith("-") && brut[i + 1]?.includes("{")));

  return (
    <>
      <div className="vl" onClick={() => !enCours && onFermer()} aria-hidden="true" />
      <aside className={tel ? "gc-fe" : "ti"} style={tel ? undefined : { width: 480 }} role="dialog" aria-modal="true" aria-labelledby="ti-titre" tabIndex={-1} ref={panneau}>
        {tel ? (
          <div className="gc-fe-h">
            <button type="button" className="k-nu" onClick={onFermer} aria-label="Fermer" disabled={!!enCours}>
              <Icone nom="x" />
            </button>
            <span>{brouillon ? "Relire l'ordre" : surTitre}</span>
            <span className="t3">
              {ordre.signees} sur {ordre.requises}
            </span>
          </div>
        ) : null}
        <div className={tel ? "gc-fe-c k-fe-c" : "k-contents"}>
        <div className={tel ? "gc-fe-t" : "ti-h"}>
          {tel && brouillon && !expire ? <Enclos part={reste / validite} taille={56} etat={ordre.signee_par_moi ? "attente" : "vous"} temps={rebours(reste)} /> : enTete}
          <div className="ti-ht">
            <span className="t3">{surTitre}</span>
            <h2 id="ti-titre">{titre}</h2>
            <span className="pas">
              <span className="pa">{ordre.projet}</span>
              {brouillon && ordre.signee_par_moi ? (
                <span className="pa">
                  {ordre.signees} sur {ordre.requises}
                </span>
              ) : (
                <>
                  {brouillon ? (
                    <span className="pa">
                      {production ? <Icone nom="lock" /> : null}
                      {ordre.env}
                      {production ? " · protégé" : ""}
                    </span>
                  ) : null}
                  <span className="pa">
                    <Icone nom="users" />
                    {brouillon ? `${ordre.requises} signature${ordre.requises > 1 ? "s" : ""}` : `${ordre.signees} sur ${ordre.requises}`}
                  </span>
                  {!brouillon && ["waiting", "sent", "accepted"].includes(ordre.statut) && !plan ? (
                    <span className="pa">
                      <Icone nom="lock" />
                      signé · plus annulable
                    </span>
                  ) : null}
                  {!brouillon && plan && ["waiting", "sent", "scheduled"].includes(ordre.statut) ? (
                    <span className="pa">
                      <Icone nom="calendar-clock" />
                      planifié · annulable jusqu&apos;à son heure
                    </span>
                  ) : null}
                </>
              )}
              {ordre.assistant ? (
                <span className="pa" title="Préparé par un assistant (serveur MCP) : il ne peut pas signer, vous seul le pouvez.">
                  <Icone nom="bot" />
                  préparé par l&apos;assistant « {ordre.assistant.nom} »
                </span>
              ) : null}
              {ordre.statut === "accepted" ? (
                <span className="et et-ok">
                  <i className="d ok" />
                  reçu vérifié
                </span>
              ) : null}
              {ordre.statut === "refused" ? (
                <span className="et et-panne">
                  <i className="d panne" />
                  refusé
                </span>
              ) : null}
              {ordre.statut === "succeeded" ? (
                <span className="et et-ok">
                  <i className="d ok" />
                  résultat vérifié
                </span>
              ) : null}
              {ordre.statut === "failed" ? (
                <span className="et et-panne">
                  <i className="d panne" />
                  échec
                </span>
              ) : null}
            </span>
          </div>
          {tel ? null : (
            <button type="button" className="dt-x" onClick={onFermer} aria-label="Fermer" disabled={!!enCours}>
              <Icone nom="x" />
            </button>
          )}
        </div>

        <div className={tel ? "k-contents" : "ti-c"}>
          {/* Assistant de diagnostic : un ordre en échec ou refusé s'explique ; une action suggérée remplace l'ordre
              affiché par l'ordre préparé, à relire et signer ici même. */}
          {(ordre.statut === "failed" || ordre.statut === "refused") && ordre.projet ? (
            <Expliquer
              projet={ordre.projet}
              sujet="order"
              reference={ordre.id}
              env={ordre.env}
              onPrepare={(o) => {
                setOrdre(o);
                onChange?.(o);
              }}
            />
          ) : null}
          {/* App mobile : le téléphone demande ce nombre dès qu'un appareil a signé, et toujours en production. */}
          {brouillon && !expire && (ordre.signee_par_moi || ordre.signees > 0 || production) && nombre !== null ? (
            <div className="nb">
              <span className="t3">
                {ordre.signee_par_moi ? "Sur l'autre appareil, retrouvez le nombre" : ordre.signees > 0 ? "Nombre de l'ordre, le même sur chaque appareil" : "Pour signer avec le téléphone, retrouvez-y ce nombre"}
              </span>
              <b>{nombre}</b>
              <span className="t4">Personne de Kantama ne vous demandera ce nombre.</span>
            </div>
          ) : null}
          <div className="sc">
            <Sceau id={ordre.id} taille={44} />
            <div>
              <span className="t3">
                {brouillon
                  ? ordre.signee_par_moi
                    ? "Le même sceau doit apparaître sur l'autre appareil"
                    : "Sceau de l'ordre, identique sur chaque appareil"
                  : ordre.recu?.status === "accepted"
                    ? "Sceau vérifié par l'agent"
                    : "Sceau de l'ordre signé"}
              </span>
              <b className="mm">{idCourt(ordre.id)}</b>
              {brouillon && ordre.signee_par_moi ? null : (
                <span className="t4">
                  <Icone nom="file-check" />
                  {ordre.recu?.status === "accepted" && ordre.signataires.length
                    ? `Le même que celui signé sur ${ordre.signataires.map((x) => x.libelle ?? "un appareil").join(" et ")}`
                    : "Lu dans l'ordre signé, pas dans la page"}
                </span>
              )}
            </div>
          </div>

          {contenu === null ? (
            <div className="k-err" role="alert">
              <Icone nom="alert-triangle" />
              Les octets de cet ordre sont illisibles. Ne le signez pas.
            </div>
          ) : null}
          {brouillon && defiOk === null ? (
            <div className="k-err" role="alert">
              <Icone nom="alert-triangle" />
              Le défi proposé par le serveur ne correspond pas à l&apos;ordre affiché. Ne le signez pas et signalez-le.
            </div>
          ) : null}

          {/* Lot L : ordre d'urgence, relu dans les octets signés (justification, carence, fenêtre). */}
          {urgence ? (
            <div className="ur-b" data-urgence-ordre>
              <div className="ur-t">
                <Icone nom="shield-alert" />
                <b>Ordre d&apos;urgence</b>
                <span>· passe outre la politique de l&apos;agent, une seule fois</span>
              </div>
              <p className="ur-j" data-urgence-justification-signee>« {urgence.justification} »</p>
              <dl className="ur-d">
                <dt>Carence</dt>
                <dd>{urgence.carence ? `${dureeUrgence(urgence.carence)} · pas avant ${heure(urgence.a)}` : "aucune : exécutable dès les signatures réunies"}</dd>
                <dt>Fenêtre</dt>
                <dd>
                  {dureeUrgence(urgence.fenetre)} · jamais après {heure(urgence.fin)}
                </dd>
                <dt>Signataires</dt>
                <dd>{ordre.membres_requis ?? 2} gestionnaires distincts, vérifiés par l&apos;agent</dd>
                {ordre.urgence?.franchi ? (
                  <>
                    <dt>Franchi</dt>
                    <dd data-urgence-franchi>{ordre.urgence.franchi.length ? ordre.urgence.franchi.map((x) => LIBELLES_REGLES[x] ?? x).join(", ") : "aucune règle ne bloquait au moment du jugement"} (reçu signé de l&apos;agent)</dd>
                  </>
                ) : null}
              </dl>
              {ordre.urgence?.revue ? (
                <>
                  <p className="ur-r" data-urgence-revue-faite>
                    <Icone nom="badge-check" />
                    Revu par {ordre.urgence.revue.nom} le {date(ordre.urgence.revue.at)} : « {ordre.urgence.revue.commentaire} »
                  </p>
                  {/* D269 (révisée le 2026-11-17) : reçus arrivés après la revue, et compléments de revue. */}
                  {(ordre.urgence.revue.recus_tardifs ?? []).map((x, i) => (
                    <p className="ur-r" key={`t${i}`} data-urgence-recu-tardif>
                      <Icone nom="shield-alert" />
                      Reçu de l&apos;agent arrivé après la revue, le {date(x.at)} : {x.statut === "accepted" ? "ordre accepté (exécuté en urgence)" : `refusé${x.raison ? ` (${x.raison})` : ""}`}
                    </p>
                  ))}
                  {(ordre.urgence.revue.complements ?? []).map((x, i) => (
                    <p className="ur-r" key={`c${i}`} data-urgence-complement>
                      <Icone nom="badge-check" />
                      Revue complétée par {x.nom} le {date(x.at)} : « {x.commentaire} »
                    </p>
                  ))}
                </>
              ) : null}
              {ordre.urgence?.a_revoir ? (
                <div className="ur-f" data-urgence-revue>
                  <label htmlFor="ur-commentaire">
                    {ordre.urgence.revue
                      ? "Complément de revue (obligatoire) : l'agent a accepté cet ordre après la revue ; ce que vous avez relu et constaté"
                      : "Revue après coup (obligatoire) : ce que vous avez relu et constaté"}
                  </label>
                  <textarea id="ur-commentaire" value={commentaire} maxLength={2000} onChange={(e) => setCommentaire(e.target.value)} rows={3} />
                  <button type="button" className="bt sec" onClick={revoir} disabled={enUrgence !== null || commentaire.trim().length < 10} data-urgence-revoir>
                    <Icone nom="badge-check" />
                    {enUrgence === "revue" ? "Enregistrement…" : ordre.urgence.revue ? "Compléter la revue" : "Enregistrer la revue"}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Lot I : ce que la politique de L'AGENT fera de cet ordre (d'après ce qu'il annonce) ; seul l'agent décide. */}
          {ordre.politique && ["draft", "waiting", "sent", "retenu"].includes(ordre.statut) && !expire && !urgence ? (
            ordre.politique.etat === "refuse" ? (
              <div className="k-err" role="alert" data-politique="refuse">
                <Icone nom="lock" />
                <span>
                  <b>Refusé par la politique de l&apos;agent</b> : {(ordre.politique.raison ?? "").replace(/^refusé par la politique de l'agent : /, "")}. L&apos;agent le refusera, reçu
                  signé à l&apos;appui, tant que la règle tient{brouillon ? " : inutile de le signer maintenant" : ""}.
                </span>
              </div>
            ) : ordre.politique.etat === "non_protege" || ordre.politique.etat === "inconnu" ? (
              <div className="av-b" data-politique={ordre.politique.etat}>
                <b>{ordre.politique.etat === "non_protege" ? "Agent à mettre à jour" : "Politique à vérifier"}</b>
                <span>{ordre.politique.raison}</span>
              </div>
            ) : ordre.politique.raison ? (
              <p className="po-n" data-politique="permis">
                <Icone nom="shield-check" />
                {ordre.politique.raison === "geste de secours : permis pendant un gel et hors des plages"
                  ? `Geste de secours (${LIBELLES_SECOURS[ordre.action] ?? ordre.action}) : permis pendant un gel et hors des plages horaires.`
                  : `Politique de l'agent : ${ordre.politique.raison}.`}
              </p>
            ) : null
          ) : null}

          {/* Lot M : un budget dépassé couvre cette action qui coûte. Avertissement seulement : rien n'est bloqué ni signé. */}
          {ordre.budget && ["draft", "waiting"].includes(ordre.statut) && !expire ? (
            <div className="av-b" data-budget-avertissement>
              <b>Budget dépassé</b>
              <span>{ordre.budget.message}</span>
            </div>
          ) : null}

          {/* Lot L : la politique bloque ce brouillon ; sa section d'urgence permet-elle de passer outre ? */}
          {brouillon && !expire && !urgence && ordre.urgence_offre && ordre.signees === 0 ? (
            ordre.urgence_offre.possible ? (
              urgenceOuverte ? (
                <div className="ur-b" data-urgence-formulaire>
                  <div className="ur-t">
                    <Icone nom="shield-alert" />
                    <b>Accès d&apos;urgence</b>
                  </div>
                  <p>
                    L&apos;ordre passera outre {ordre.urgence_offre.franchit?.join(", ")}, une seule fois, s&apos;il est signé par {ordre.urgence_offre.signataires} gestionnaires
                    distincts. Carence {dureeUrgence(ordre.urgence_offre.carence_s ?? 0)}, fenêtre {dureeUrgence(ordre.urgence_offre.fenetre_s ?? 0)}. Tous les gestionnaires sont
                    prévenus tout de suite ; une revue est obligatoire après coup.
                  </p>
                  <label htmlFor="ur-justification">Justification (signée avec l&apos;ordre)</label>
                  <textarea id="ur-justification" value={justification} maxLength={JUSTIFICATION_MAX} rows={3} onChange={(e) => setJustification(e.target.value)}
                    placeholder="Ce que vous faites, et pourquoi cela ne peut pas attendre la fin du gel." data-urgence-justification />
                  {justification && erreurJustification(justification) ? <span className="t3">{erreurJustification(justification)}</span> : null}
                  <div className="ur-a">
                    <button type="button" className="bt disc" onClick={() => setUrgenceOuverte(false)} disabled={enUrgence !== null}>
                      Annuler
                    </button>
                    <button type="button" className="bt rouge" onClick={demanderUrgence} disabled={enUrgence !== null || !!erreurJustification(justification)} data-urgence-demander>
                      <Icone nom="shield-alert" />
                      {enUrgence === "demande" ? "Préparation…" : "Préparer l'ordre d'urgence"}
                    </button>
                  </div>
                </div>
              ) : (
                <p className="ur-o">
                  <button type="button" className="bt sec" onClick={() => setUrgenceOuverte(true)} data-urgence-ouvrir>
                    <Icone nom="shield-alert" />
                    Urgence…
                  </button>
                  <span className="t3">Passer outre, à {ordre.urgence_offre.signataires} gestionnaires, avec une justification et une revue après coup.</span>
                </p>
              )
            ) : ordre.urgence_offre.raison ? (
              <p className="po-n t3" data-urgence-impossible>
                <Icone nom="shield-alert" />
                Accès d&apos;urgence : {ordre.urgence_offre.raison}
              </p>
            ) : null
          ) : null}

          {avecFichier && verifFic?.erreur ? (
            <div className="k-err" role="alert">
              <Icone nom="alert-triangle" />
              {verifFic.erreur}
            </div>
          ) : null}
          {avecFichier && verifFic?.texte !== null && verifFic?.texte !== undefined ? (
            <div className="po-rel" data-fichier-joint>
              <p className="po-n">
                <Icone nom="file-code" />
                Contenu signé : SHA-256 identique à l&apos;empreinte de l&apos;ordre, recalculé ici. L&apos;agent l&apos;écrit en place, le teste, recharge, et remet
                l&apos;ancien contenu si le test ou le rechargement échoue.
              </p>
              <pre className="k-cfg-tiroir">{verifFic.texte}</pre>
            </div>
          ) : null}
          {avecPolitique && verifPol?.erreur ? (
            <div className="k-err" role="alert">
              <Icone nom="alert-triangle" />
              {verifPol.erreur}
            </div>
          ) : null}
          {avecPolitique && verifPol?.doc ? (
            <div className="po-rel" data-politique-jointe>
              <div className="lb">La politique que vous signez</div>
              <dl className="pr">
                <div>
                  <dt>Fuseau</dt>
                  <dd className="mono">{verifPol.doc.timezone}</dd>
                </div>
                {[...new Set(verifPol.doc.windows.map((w) => w.env))].map((e) => (
                  <div key={`w-${e}`}>
                    <dt>Heures autorisées · {e}</dt>
                    <dd className="mono">{resumePlages(verifPol.doc!.windows.filter((w) => w.env === e))}</dd>
                  </div>
                ))}
                {verifPol.doc.rules.map((r) => (
                  <div key={`r-${r.env}-${r.action}`}>
                    <dt>
                      {r.action} · {r.env}
                    </dt>
                    <dd>{phraseRegle(r)}</dd>
                  </div>
                ))}
                {!verifPol.doc.windows.length && !verifPol.doc.rules.length ? (
                  <div>
                    <dt>Plages et règles</dt>
                    <dd>aucune (les gels en place sont gardés)</dd>
                  </div>
                ) : null}
                <div>
                  <dt>Pièce jointe</dt>
                  <dd>SHA-256 identique à l&apos;empreinte signée, recalculé ici</dd>
                </div>
              </dl>
              {ordre.politique_jointe?.desserre.length ? (
                <p className="po-n ambre" data-desserre>
                  <Icone nom="users" /> Desserre : {ordre.politique_jointe.desserre.join(" ; ")}. Deux appareils : l&apos;agent compare à sa propre politique et
                  refuse une seule signature.
                </p>
              ) : (
                <p className="po-n">
                  <Icone nom="lock" />
                  Ne fait que serrer : une passkey suffit.
                </p>
              )}
            </div>
          ) : null}

          {avecLot && verifLot?.erreur ? (
            <div className="k-err" role="alert">
              <Icone nom="alert-triangle" />
              {verifLot.erreur}
            </div>
          ) : null}

          {/* Partie B (C:relire-coche) : vérification « montant inhabituel » LUE dans les octets signés. */}
          {/* Cochée ici, avant toute signature : le central refait les octets avec « verified ». */}
          {contenu
            ? gardesAffichees.map((param) => {
                const g = (ordre.gardes ?? []).find((x) => x.param === param);
                const at = contenu.verified?.[param];
                const cochable = !at && brouillon && !expire && ordre.signees === 0 && !verification;
                return (
                  <div className={`av-b${at ? " ga-ok" : ""}`} key={param}>
                    <b>Montant inhabituel</b>
                    <span>{g ? explicationGarde(g, ordre.declaration?.label ?? contenu.action, contenu.project) : `${param} : ${String(contenu.params[param])}`}</span>
                    <label className={cochable ? "k-coche" : undefined}>
                      <input type="checkbox" name={`verifie-${param}`} className="k-cache" checked={!!at} disabled={!cochable} onChange={() => verifierMontant(param)} />
                      <span className={`cb${at ? " on" : ""}`}>{at ? <Icone nom="check" /> : null}</span>
                      J&apos;ai vérifié ce montant
                      {at ? <span className="ga-vh mono">vérifié à {new Date(at * 1000).toLocaleTimeString("fr-FR")}</span> : null}
                    </label>
                  </div>
                );
              })
            : null}

          {contenu && plan === null && !urgence && (differe || (brouillon && !expire && horsLigne?.droit && differable(ordre.action, decl?.irreversible))) ? (
            <div className={`hl-v${differe ? " on" : ""}`} data-validite={validite}>
              <div className="hl-vt">
                <Icone nom={differe ? "cloud-off" : "clock"} />
                <b>{differe ? `En différé · valable ${dureeValidite(validite)}` : "Valable 5 minutes"}</b>
                <span className="mono t3">jusqu&apos;au {date(contenu.expires_at)}</span>
              </div>
              <p className="t3">
                {differe
                  ? "Cette validité fait partie de ce que vous signez : l'agent refusera l'ordre après cette heure, même remis par fichier à un serveur coupé du central."
                  : "Pour un serveur que le central ne joint pas, signez l'ordre en différé, puis remettez-le par fichier."}
              </p>
              {brouillon && !expire && ordre.signees === 0 && horsLigne?.droit ? (
                <label className="hl-ch">
                  <span>Validité signée</span>
                  <select name="validite" value={differe ? String(validite) : ""} disabled={changeValidite || !!enCours} onChange={(e) => choisirValidite(e.target.value ? Number(e.target.value) : null)}>
                    <option value="">5 minutes · par la connexion</option>
                    {horsLigne.choix_s.map((x) => (
                      <option key={x} value={String(x)}>
                        {dureeValidite(x)} · en différé
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>
          ) : null}

          {/* Lot J : heure et fenêtre signées d'un ordre planifié ; « Planifier » tant qu'aucune signature n'est posée. */}
          {contenu && !urgence && (plan || (brouillon && !expire && ordre.signees === 0 && droitPlan && !differe && differable(ordre.action, decl?.irreversible))) ? (
            <div className={`hl-v${plan ? " on" : ""}`} data-planifie={plan ? plan.a : ""}>
              <div className="hl-vt">
                <Icone nom="calendar-clock" />
                <b>{plan ? `Planifié · ${date(plan.a)}` : "Exécuté dès la signature"}</b>
                {plan ? (
                  <span className="mono t3">
                    {plan.a > t ? dans(plan.a - t) : "heure passée"} · fenêtre {fenetre(plan.fenetre)}, jusqu&apos;au {date(plan.fin)}
                  </span>
                ) : null}
              </div>
              <p className="t3">
                {plan
                  ? "L'heure et la fenêtre font partie de ce que vous signez : l'agent garde l'ordre, ne l'exécute pas avant cette heure, et jamais après la fin de la fenêtre. Sa politique est jugée à ce moment-là."
                  : "Planifier : vous signez maintenant, l'agent exécutera l'ordre à l'heure choisie, même sans connexion."}
              </p>
              {brouillon && !expire && ordre.signees === 0 && droitPlan ? (
                <div className="hl-ch tp-pl">
                  <label>
                    <span>Heure prévue · {fuseauAppareil()}</span>
                    <input type="datetime-local" name="planifie_a" value={quand} onChange={(e) => setQuand(e.target.value)} disabled={changePlan || !!enCours} />
                  </label>
                  <label>
                    <span>Fenêtre</span>
                    <select name="fenetre_s" value={fenPlan} onChange={(e) => setFenPlan(Number(e.target.value))} disabled={changePlan || !!enCours}>
                      {[300, 900, 1800, 3600].map((x) => (
                        <option key={x} value={x}>
                          {fenetre(x)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button type="button" className="bt sec" onClick={() => planifier(depuisChampLocal(quand))} disabled={changePlan || !!enCours || depuisChampLocal(quand) === null}>
                    <Icone nom="calendar-clock" />
                    {plan ? "Changer l'heure" : "Planifier"}
                  </button>
                  {plan ? (
                    <button type="button" className="bt disc" onClick={() => planifier(null)} disabled={changePlan || !!enCours}>
                      Exécuter dès la signature
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Lot J : les étapes EXACTES, relues dans les octets ; une seule signature les couvre toutes. */}
          {contenu && etapes.length ? (
            <>
              <div className="lb">
                {brouillon ? `Les ${etapes.length} étapes que vous signez, dans l'ordre` : `Les ${etapes.length} étapes signées`}
              </div>
              <ol className="tp-et" data-etapes={etapes.length}>
                {etapes.map((e, i) => {
                  const r = signe?.steps?.find((x) => x.step === i + 1);
                  return (
                    <li key={i} data-etape={i + 1} data-statut={r?.status ?? ""}>
                      <span className={`tp-n${r ? ` ${r.status}` : ""}`}>{i + 1}</span>
                      <div>
                        <b>{declsProjet[e.action]?.label ?? e.action}</b>
                        <span className="mono t4">{e.action}</span>
                        {Object.keys(e.params).length ? (
                          <span className="tp-pa mono">
                            {Object.entries(e.params).map(([k, v]) => (
                              <span key={k}>
                                {k} = {valeur(v)}
                              </span>
                            ))}
                          </span>
                        ) : null}
                        {r ? (
                          <span className={r.status === "succeeded" ? "t3" : r.status === "skipped" ? "t4" : "rouge"} data-resultat-etape={r.status}>
                            {STATUTS_ETAPE[r.status] ?? r.status}
                            {r.reason ? ` : ${r.reason}` : ""}
                          </span>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ol>
              {brouillon ? (
                <p className="gb-nt">
                  <Icone nom="lock" />
                  Une seule signature couvre ces étapes, dans cet ordre : l&apos;agent refuse une étape ajoutée, retirée ou déplacée, les exécute l&apos;une après l&apos;autre
                  et s&apos;arrête à la première en échec. Chaque étape reste jugée par sa politique.
                </p>
              ) : null}
            </>
          ) : null}

          {contenu?.action === ACTION_ACCEPTER ? <DerivesSignees projet={contenu.project} params={contenu.params} /> : null}

          {contenu ? (
            <>
              {avecLot ? <div className="lb">Ce que vous signez</div> : null}
              {!avecLot && !etapes.length && brouillon && !ordre.signee_par_moi && !decl?.command?.length ? (
                <>
                  <div className="lb">Ce qui sera exécuté</div>
                  <div className="cmd">
                    <div>
                      <span className="t5">$</span> {contenu.action}
                    </div>
                    {Object.entries(contenu.params).map(([k, v]) => (
                      <div className="cmd-p" key={k}>
                        <span>{decl?.params.find((x) => x.name === k)?.label ?? k}</span>
                        <b>{contenu.action === "core.freeze.set" && k === "until" && typeof v === "number" ? `${date(v)} (heure de cet appareil)` : valeur(v)}</b>
                      </div>
                    ))}
                    <div className="cmd-f">
                      <Icone nom="server" />
                      <span>
                        agt_{contenu.agent.slice(0, 4)}…{contenu.agent.slice(-4)}
                        {typeof contenu.params.service === "string" ? ` · service ${contenu.params.service}` : pj?.agent ? ` · ${pj.agent.hote}` : ""}
                      </span>
                      <i className={`d ${agentEnLigne ? "ok" : "panne"}`} />
                      <span>{agentEnLigne ? "en ligne" : "hors ligne"}</span>
                    </div>
                  </div>
                </>
              ) : null}
              {avecLot ? (
              <dl className="pr">
                <div>
                  <dt>Action</dt>
                  <dd className="mono">{contenu.action}</dd>
                </div>
                <div>
                  <dt>Projet · environnement</dt>
                  <dd className="mono">
                    {contenu.project} · {contenu.env}
                  </dd>
                </div>
                {Object.entries(contenu.params).map(([k, v]) => {
                  const p = decl?.params.find((x) => x.name === k);
                  return (
                    <div key={k}>
                      <dt>{p?.label ?? k}</dt>
                      {avecLot && k === "batch" && typeof v === "string" ? (
                        <dd className="mono" title={v}>
                          {v.slice(0, 16)}…{v.slice(-8)}
                        </dd>
                      ) : (
                        <dd className="mono">{valeur(v)}</dd>
                      )}
                    </div>
                  );
                })}
                <div>
                  <dt>Agent destinataire</dt>
                  <dd className="mono">{contenu.agent.replace(/(.{4})(?=.)/g, "$1 ")}</dd>
                </div>
                <div>
                  <dt>Valable</dt>
                  <dd className="mono">
                    {heure(contenu.issued_at)} → {heure(contenu.expires_at)}
                  </dd>
                </div>
              </dl>
              ) : null}

              {avecLot && verifLot?.lot ? (
                <>
                  <div className="lb">Différences</div>
                  {verifLot.lot.changes.map((ch) => {
                    const v = (verifLot as LotVerifie).versions.get(ch.name);
                    return (
                      <div className="gb-diff" key={ch.name}>
                        <div className="gb-dn mono">
                          {ch.name} <span className="t4">· {ch.op === "unset" ? "suppression" : v ? "remplacement" : "ajout"}</span>
                        </div>
                        <div className="gb-av">
                          <span>avant</span>
                          <b className="mono">{v ? `•••••••• v${v}` : "absente"}</b>
                        </div>
                        <div className="gb-ap">
                          <span>après</span>
                          <b className="mono">{ch.op === "unset" ? "supprimée" : `•••••••• v${(v ?? 0) + 1} · chiffrée`}</b>
                        </div>
                      </div>
                    );
                  })}
                  <dl className="pr">
                    <div>
                      <dt>Lot chiffré joint</dt>
                      <dd>SHA-256 identique à l&apos;empreinte signée, recalculé ici</dd>
                    </div>
                    <div>
                      <dt>Chiffré pour</dt>
                      <dd className="mono">
                        agent {groupee(contenu.agent)}
                        {(verifLot as LotVerifie).keyId ? ` · clé ${groupee((verifLot as LotVerifie).keyId!)}` : ""}
                      </dd>
                    </div>
                  </dl>
                  <p className="gb-nt">
                    <Icone nom="eye-off" />
                    Les valeurs ne sont jamais affichées : seule l&apos;empreinte du lot chiffré est signée. L&apos;agent refuse le lot si une variable a changé depuis.
                  </p>
                  {brouillon ? (
                    <>
                      <div className="lb">Ce que fera l&apos;agent</div>
                      <div className="cmd k-prose">
                        <div>vérifie que le lot est bien celui que vous signez, puis le déchiffre avec sa clé, qui ne quitte jamais le serveur</div>
                        <div>
                          écrit {(verifLot as LotVerifie).fichier ? <span className="mono">{(verifLot as LotVerifie).fichier}</span> : "le fichier de variables du service"}, lisible
                          par lui seul
                        </div>
                        <div>
                          {(verifLot as LotVerifie).kind === "app"
                            ? "remet le service en ligne dans un nouveau conteneur (même version), une fois le contrôle de santé passé"
                            : (verifLot as LotVerifie).referenced
                              ? "recrée le service compose pour qu'il lise ses nouvelles variables"
                              : "ne redémarre rien : le fichier compose ne cite pas encore ce fichier"}
                        </div>
                        <div className="cmd-f">
                          <Icone nom="server" />
                          <span>
                            {idCourt(ordre.agent_id)} · service {String(contenu.params.service ?? "")}
                          </span>
                        </div>
                      </div>
                    </>
                  ) : null}
                </>
              ) : null}
              {decl?.command?.length && brouillon && !ordre.signee_par_moi ? (
                <>
                  <div className="lb">Ce qui sera exécuté</div>
                  <div className="cmd">
                    <div>
                      <span className="t5">$</span> {fixes.join(" ")}
                    </div>
                    {decl.command.map((m, i) =>
                      m.includes("{") ? (
                        <div className="cmd-p" key={i}>
                          <span>{decl.command![i - 1]?.startsWith("-") ? decl.command![i - 1] : "·"}</span>
                          <b>{commande[i]}</b>
                        </div>
                      ) : null,
                    )}
                    <div className="cmd-f">
                      <Icone nom="server" />
                      <span>
                        agt_{contenu.agent.slice(0, 4)}…{contenu.agent.slice(-4)}
                        {decl.service ? ` · service ${decl.service}` : ""}
                      </span>
                      <i className={`d ${agentEnLigne ? "ok" : "panne"}`} />
                      <span>{agentEnLigne ? "en ligne" : "hors ligne"}</span>
                    </div>
                  </div>
                </>
              ) : null}
              {deploiement && brouillon && !ordre.signee_par_moi ? (
                <>
                  <div className="lb">Ce que fera l&apos;agent</div>
                  <div className="cmd k-prose">
                    {compose ? (
                      <>
                        <div>
                          {ordre.action === "core.compose.rollback" ? "replace" : "vérifie que l'arbre est propre, récupère la branche, puis place"} le clone sur{" "}
                          <span className="mono">{String(contenu?.params.commit ?? "")}</span>
                          {ordre.action === "core.compose.rollback" ? " (un commit déjà déployé)" : " s'il est sur la branche déclarée"}
                        </div>
                        <div>
                          reconstruit {servicesSignes.length > 1 ? "les services" : "le service"}{" "}
                          {servicesSignes.map((s, i) => (
                            <span key={s}>
                              {i ? ", " : ""}
                              <b className="mono">{s}</b>
                            </span>
                          ))}{" "}
                          (aucun autre), puis attend qu&apos;ils soient sains
                        </div>
                        <div>
                          {gestesSignes.length ? (
                            <>
                              puis lance <span className="mono">{gestesSignes.join(", ")}</span>
                            </>
                          ) : (
                            "aucun geste après le déploiement"
                          )}
                          {" ; "}en cas d&apos;échec, rien n&apos;est défait seul : revenir en arrière se signe ensuite
                        </div>
                      </>
                    ) : ordre.action === "core.deploy" ? (
                      <>
                        <div>récupère le dépôt et vérifie que le commit est sur la branche déclarée</div>
                        <div>construit l&apos;image sur le serveur (BuildKit), puis démarre le conteneur</div>
                        <div>bascule le trafic une fois le contrôle de santé passé ; l&apos;ancienne version reste prête</div>
                      </>
                    ) : ordre.action === "core.preview.deploy" ? (
                      <>
                        <div>récupère le dépôt et vérifie que le commit est sur la branche signée</div>
                        <div>construit l&apos;image sur le serveur (BuildKit), puis démarre un conteneur à part</div>
                        <div>la met en ligne sur l&apos;adresse de la branche une fois le contrôle de santé passé ; la production n&apos;est pas touchée</div>
                      </>
                    ) : ordre.action === "core.preview.remove" ? (
                      <>
                        <div>retire l&apos;adresse de la branche du proxy</div>
                        <div>supprime le conteneur et l&apos;image de la prévisualisation ; la production n&apos;est pas touchée</div>
                      </>
                    ) : (
                      <>
                        <div>redémarre la version précédente, déjà construite</div>
                        <div>bascule le trafic une fois le contrôle de santé passé ; la version actuelle reste prête</div>
                      </>
                    )}
                    <div className="cmd-f">
                      <Icone nom="server" />
                      <span>
                        {idCourt(ordre.agent_id)} · {compose ? (pj?.agent?.hote ?? "serveur du projet") + " · docker compose" : "kantama-proxy"}
                      </span>
                    </div>
                  </div>
                </>
              ) : null}
              {ordre.action === "core.service.restart" && brouillon && !ordre.signee_par_moi ? (
                <>
                  <div className="lb">Ce que fera l&apos;agent</div>
                  <div className="cmd k-prose">
                    <div>service compose : docker compose restart du service, avec le fichier déclaré dans kantama.yaml</div>
                    <div>service déployé par Kantama : redémarrage du conteneur en ligne dans cet environnement</div>
                  </div>
                </>
              ) : null}
            </>
          ) : null}

          <div className="lb">{brouillon && !ordre.signee_par_moi ? "Signatures" : "Progression"}</div>
          <div className={`st${brouillon ? "" : " ga-st"}`}>
            {ordre.signataires.map((s) => (
              <div className="st-l" key={s.passkey}>
                <Enclos part={1} taille={20} etat="signe" />
                <div>
                  <b>
                    {brouillon ? "" : "Signé · "}
                    {s.nom ? `${s.nom} · ` : ""}
                    {s.libelle ?? `Passkey ${s.passkey.slice(0, 8)}…`}
                  </b>
                  <span>
                    {s.moi ? (brouillon && ordre.signee_par_moi ? "cet appareil · déjà compté" : "cet appareil") : s.nom ? `signé par ${s.nom}` : "autre appareil de l'espace"} · {heure(s.at)}
                  </span>
                </div>
                {!brouillon ? <span className="mono t4">{heure(s.at)}</span> : null}
              </div>
            ))}
            {brouillon && !expire && bloque ? (
              <div className="st-l vif" data-attente-membres>
                <Enclos part={0.5} taille={20} etat="attente" />
                <div>
                  <b>{attendus.length ? attendus.join(" ou ") : "Aucun autre membre ne peut encore le signer"}</b>
                  <span className="bleu-t">
                    <i className="d bleu" />
                    {(ordre.membres_requis ?? 1) > 1
                      ? `en attente de sa signature · ${ordre.membres_signes ?? 0} membre${(ordre.membres_signes ?? 0) > 1 ? "s" : ""} sur ${ordre.membres_requis} distincts`
                      : "en attente de sa signature"}
                  </span>
                </div>
              </div>
            ) : null}
            {brouillon && !expire && !bloque && ordre.signee_par_moi && manquantes > 0 ? (
              <>
                <div className="st-l vif">
                  <Enclos part={0.7} taille={20} etat="attente" />
                  <div>
                    <b>{autres.length ? autres.join(" ou ") : "Un autre appareil de confiance"}</b>
                    <span className="bleu-t">
                      <i className="d bleu" />
                      en attente de sa signature
                    </span>
                  </div>
                  <button type="button" className="bt disc" onClick={() => copier(lienOrdre, "lien")}>
                    <Icone nom="link" />
                    {copie === "lien" ? "Lien copié" : "Copier le lien"}
                  </button>
                </div>
                <div className="st-l">
                  <Enclos taille={20} etat="expire" />
                  <div>
                    <b>Exécution par l&apos;agent</b>
                    <span>dès la seconde signature vérifiée</span>
                  </div>
                </div>
              </>
            ) : null}
            {brouillon && !expire && !bloque && !ordre.signee_par_moi ? (
              <div className="st-l">
                <Enclos taille={20} etat="vous" />
                <div>
                  <b>Vous, maintenant</b>
                  <span>Cet appareil ne compte qu&apos;une fois</span>
                </div>
              </div>
            ) : null}
            {brouillon &&
              !bloque &&
              !ordre.signee_par_moi &&
              Array.from({ length: Math.max(0, manquantes - (expire ? 0 : 1)) }, (_, i) => (
                <div className="st-l ok-n" key={`m${i}`}>
                  <Enclos taille={20} etat="expire" />
                  <div>
                    <b>{ordre.signees + i + (ordre.signee_par_moi ? 0 : 1) === 1 ? "Second appareil" : "Appareil supplémentaire"}</b>
                    <span>
                      {autres.length ? autres.join(" ou ") : "Une autre passkey de l'espace"} · {production ? "requis en production" : "niveau « double »"}
                    </span>
                  </div>
                </div>
              ))}
            {!brouillon && ordre.statut !== "expired" && ordre.statut !== "abandoned" ? (
              <>
                <div className={`st-l${ordre.transmis_le ? "" : " vif"}`}>
                  <Enclos taille={20} etat={ordre.transmis_le ? "signe" : "attente"} part={ordre.transmis_le ? 1 : 0.5} />
                  <div>
                    <b>Transmis à l&apos;agent</b>
                    <span>{ordre.transmis_le ? `${idCourt(ordre.agent_id)} · connexion sortante` : "L'agent n'est pas connecté : l'ordre partira à sa reconnexion"}</span>
                  </div>
                  <span className="mono t4">{heure(ordre.transmis_le)}</span>
                </div>
                <div className={`st-l${ordre.recu ? "" : " vif"}`}>
                  <Enclos taille={20} etat={ordre.recu ? "signe" : "attente"} part={ordre.recu ? 1 : 0.3} />
                  <div>
                    <b>{ordre.recu ? (ordre.recu.status === "accepted" ? "Vérifié et accepté par l'agent" : "Refusé par l'agent") : "Vérification par l'agent"}</b>
                    <span>{ordre.recu ? (ordre.recu.reason ?? `${ordre.signees} signature${ordre.signees > 1 ? "s" : ""} et sceau conformes`) : "liste de confiance, signatures, paramètres"}</span>
                  </div>
                  <span className="mono t4">{heure(ordre.recu?.at)}</span>
                </div>
                {execute && ordre.recu?.status === "accepted" ? (
                  <>
                    <div className={`st-l${ordre.resultat ? "" : " vif"}`}>
                      <Enclos taille={20} etat={ordre.resultat ? (ordre.resultat.status === "succeeded" ? "signe" : "expire") : "attente"} part={ordre.resultat ? 1 : 0.6} />
                      <div>
                        <b>{ordre.resultat ? (ordre.resultat.status === "succeeded" ? "Exécuté" : "Échec de l'exécution") : "Exécution"}</b>
                        <span className="mono">{signe?.command?.length ? argvAffiche(signe.command) : commande.length ? commande.join(" ") : ordre.action}</span>
                      </div>
                      <span className="mono t4">{ordre.resultat?.duration_ms != null ? dureeMs(ordre.resultat.duration_ms) : ""}</span>
                    </div>
                    <div className="st-l">
                      <Enclos taille={20} etat={ordre.resultat ? "signe" : "expire"} part={1} />
                      <div>
                        <b>Reçu de l&apos;agent</b>
                        <span>{ordre.resultat ? "signé par l'agent, vérifié" : "signé par l'agent à la fin"}</span>
                      </div>
                      <span className="mono t4">{ordre.resultat ? heure(ordre.resultat.finished_at) : "—"}</span>
                    </div>
                  </>
                ) : null}
              </>
            ) : null}
          </div>

          {procedure && (ordre.recu?.status === "accepted" || ordre.resultat || (ordre.statut === "scheduled" && plan && plan.a <= t)) ? (
            <>
              <div className="lb" ref={surServeur}>
                Déroulé, étape par étape
              </div>
              <Deroule ordre={ordre} />
              {/* « Mettre en production » : tests de fumée de l'étape de déploiement. */}
              <SectionFumee rapports={rapportsFumee(ordre.resultat)} />
              {ordre.resultat && signe?.status === "succeeded" ? (
                <div className="ga-eff" data-procedure-terminee>
                  <Icone nom="circle-check" />
                  <div>
                    <b>
                      Procédure terminée · {signe.steps?.filter((x) => x.status === "succeeded").length ?? 0}/{signe.steps?.length ?? etapes.length} étapes réussies
                    </b>
                    <span>résultat signé par l&apos;agent, avec celui de chaque étape</span>
                  </div>
                </div>
              ) : null}
              {ordre.resultat && signe && signe.status !== "succeeded" ? (
                <div className="k-err" role="alert" data-procedure-arretee>
                  <Icone nom="alert-triangle" />
                  {signe.reason ?? "Échec de la procédure."} Les étapes suivantes n&apos;ont pas été exécutées.
                </div>
              ) : null}
            </>
          ) : null}

          {metier && (ordre.recu?.status === "accepted" || ordre.resultat) ? (
            <>
              <div className="lb" ref={surServeur}>
                {ordre.resultat ? "Sortie de la commande" : "Sortie en direct"}
              </div>
              <Deroule ordre={ordre} />
              {ordre.resultat && signe?.status === "succeeded" ? (
                <div className="ga-eff">
                  <Icone nom="circle-check" />
                  <div>
                    <b>Terminé · code de sortie {signe.exit_code ?? "—"}</b>
                    <span>
                      {signe.target ?? ""}
                      {signe.duration_ms != null ? ` · ${dureeMs(signe.duration_ms)}` : ""}
                      {signe.lines != null ? ` · ${signe.lines} ligne${signe.lines > 1 ? "s" : ""}` : ""} · résultat signé par l&apos;agent
                    </span>
                  </div>
                </div>
              ) : null}
              {ordre.resultat && signe?.status === "failed" ? (
                <div className="k-err" role="alert">
                  <Icone nom="alert-triangle" />
                  {signe.reason ?? "Échec de l'exécution."}
                  {signe.exit_code != null && !(signe.reason ?? "").includes("code de sortie") ? ` · code de sortie ${signe.exit_code}` : ""}
                </div>
              ) : null}
              {ordre.resultat && signe ? (
                <>
                  <div className="lb">Résultat signé par l&apos;agent</div>
                  <div className="ga-rc">
                    <div className="ga-rc-s">
                      <Sceau id={ordre.id} taille={32} />
                      <span>sceau</span>
                    </div>
                    <dl className="pr">
                      {signe.target ? (
                        <div>
                          <dt>Cible</dt>
                          <dd className="mono">{signe.target}</dd>
                        </div>
                      ) : null}
                      {signe.command?.length ? (
                        <div>
                          <dt>Commande</dt>
                          <dd className="mono">{argvAffiche(signe.command)}</dd>
                        </div>
                      ) : null}
                      <div>
                        <dt>Code de sortie</dt>
                        <dd className="mono">{signe.exit_code ?? "inconnu"}</dd>
                      </div>
                      {signe.duration_ms != null ? (
                        <div>
                          <dt>Durée</dt>
                          <dd className="mono">{dureeMs(signe.duration_ms)}</dd>
                        </div>
                      ) : null}
                      {signe.lines != null ? (
                        <div>
                          <dt>Lignes de sortie</dt>
                          <dd className="mono">{signe.lines}</dd>
                        </div>
                      ) : null}
                      <div>
                        <dt>Résultat</dt>
                        <dd className="mono">{ordre.resultat.sha256.slice(0, 16)}…</dd>
                      </div>
                      <div>
                        <dt>Signature de l&apos;agent</dt>
                        <dd className="mono">ed25519 · {ordre.resultat.signature.slice(0, 16)}…</dd>
                      </div>
                    </dl>
                  </div>
                  {signe.tail?.length && (signe.lines ?? 0) > LIGNES_EN_DIRECT ? (
                    <>
                      <div className="lb">Dernières lignes, jointes au résultat signé</div>
                      <pre className="gb-code gb-log">{signe.tail.join("\n")}</pre>
                    </>
                  ) : null}
                </>
              ) : null}
            </>
          ) : null}

          {sauvegarde && (ordre.recu?.status === "accepted" || ordre.resultat) ? (
            <>
              <div className="lb">Sur le serveur</div>
              <Deroule ordre={ordre} />
              {ordre.resultat && signe?.status === "succeeded" && signe.backup?.copy ? (
                <div className="ga-eff">
                  <Icone nom="circle-check" />
                  <div>
                    <b>
                      Sauvegarde {signe.backup.copy.id} · {taille(signe.backup.copy.size)}
                    </b>
                    <span>
                      chiffrée pour la clé de l&apos;agent, gardée sur le serveur ({signe.backup.kept ?? "?"} gardée{(signe.backup.kept ?? 0) > 1 ? "s" : ""}) · résultat signé par l&apos;agent
                    </span>
                  </div>
                </div>
              ) : null}
              {ordre.resultat && signe?.status === "succeeded" && signe.backup?.test ? (
                <div className="ga-eff">
                  <Icone nom="circle-check" />
                  <div>
                    <b>
                      Essai réussi
                      {signe.backup.test.tables != null ? ` · ${signe.backup.test.tables} table${signe.backup.test.tables > 1 ? "s" : ""} sur ${signe.backup.test.expected_tables ?? "?"}` : ""}
                      {signe.backup.test.rows != null ? ` · ${signe.backup.test.rows.toLocaleString("fr-FR")} lignes` : ""}
                      {signe.backup.test.files != null ? ` · ${signe.backup.test.files} fichiers relus` : ""}
                    </b>
                    <span>
                      {signe.backup.test.check ? `${signe.backup.test.check} → ${signe.backup.test.check_value ?? "—"} · ` : ""}conteneur jetable détruit · résultat signé par l&apos;agent
                    </span>
                  </div>
                </div>
              ) : null}
              {ordre.resultat && signe?.status === "failed" ? (
                <div className="k-err" role="alert">
                  <Icone nom="alert-triangle" />
                  {signe.reason ?? "Échec."} La base en place n&apos;a pas été touchée.
                </div>
              ) : null}
              {ordre.resultat && signe?.backup ? (
                <>
                  <div className="lb">Résultat signé par l&apos;agent</div>
                  <div className="ga-rc">
                    <div className="ga-rc-s">
                      <Sceau id={ordre.id} taille={32} />
                      <span>sceau</span>
                    </div>
                    <dl className="pr">
                      <div>
                        <dt>Sauvegarde</dt>
                        <dd className="mono">{signe.backup.copy?.id ?? signe.backup.test?.backup_id ?? signe.backup.name}</dd>
                      </div>
                      {signe.backup.copy?.sha256 ?? signe.backup.test?.backup_sha256 ? (
                        <div>
                          <dt>Empreinte du fichier chiffré</dt>
                          <dd className="mono">{(signe.backup.copy?.sha256 ?? signe.backup.test?.backup_sha256 ?? "").slice(0, 16)}…</dd>
                        </div>
                      ) : null}
                      {signe.backup.test?.image ? (
                        <div>
                          <dt>Conteneur jetable</dt>
                          <dd className="mono">{signe.backup.test.image} · sans réseau</dd>
                        </div>
                      ) : null}
                      <div>
                        <dt>Durée</dt>
                        <dd className="mono">{dureeMs(signe.backup.copy?.duration_ms ?? signe.backup.test?.duration_ms ?? 0)}</dd>
                      </div>
                      <div>
                        <dt>Résultat</dt>
                        <dd className="mono">{ordre.resultat.sha256.slice(0, 16)}…</dd>
                      </div>
                      <div>
                        <dt>Signature de l&apos;agent</dt>
                        <dd className="mono">ed25519 · {ordre.resultat.signature.slice(0, 16)}…</dd>
                      </div>
                    </dl>
                  </div>
                </>
              ) : null}
            </>
          ) : null}

          {connecteur && (ordre.recu?.status === "accepted" || ordre.resultat) ? (
            <>
              <div className="lb">Sur le serveur</div>
              <Deroule ordre={ordre} />
              {ordre.resultat && signe?.status === "succeeded" && signe.connector ? (
                <div className="ga-eff">
                  <Icone nom="circle-check" />
                  <div>
                    <b>
                      {PLATEFORMES[signe.connector.provider]?.nom ?? signe.connector.provider} a accepté
                      {signe.connector.http ? ` · HTTP ${signe.connector.http}` : ""}
                      {signe.connector.ref ? ` · ${signe.connector.ref}` : ""}
                    </b>
                    <span>
                      appelé par l&apos;agent avec son jeton, vers {PLATEFORMES[signe.connector.provider]?.api ?? "l'API du fournisseur"} · résultat signé par l&apos;agent
                    </span>
                  </div>
                </div>
              ) : null}
              {ordre.resultat && signe?.status === "failed" ? (
                <div className="k-err" role="alert">
                  <Icone nom="alert-triangle" />
                  {signe.reason ?? "Échec du geste."}
                </div>
              ) : null}
              {ordre.resultat && signe ? (
                <>
                  <div className="lb">Résultat signé par l&apos;agent</div>
                  <div className="ga-rc">
                    <div className="ga-rc-s">
                      <Sceau id={ordre.id} taille={32} />
                      <span>sceau</span>
                    </div>
                    <dl className="pr">
                      {signe.connector ? (
                        <>
                          <div>
                            <dt>Connecteur</dt>
                            <dd className="mono">
                              {signe.connector.connector} · {PLATEFORMES[signe.connector.provider]?.nom ?? signe.connector.provider}
                            </dd>
                          </div>
                          <div>
                            <dt>Cible</dt>
                            <dd className="mono">{signe.connector.target || "—"}</dd>
                          </div>
                          {signe.connector.ref ? (
                            <div>
                              <dt>Référence rendue</dt>
                              <dd className="mono">{signe.connector.ref}</dd>
                            </div>
                          ) : null}
                          {signe.connector.url && signe.connector.url.startsWith("https://") ? (
                            <div>
                              <dt>Lien</dt>
                              <dd>
                                <a href={signe.connector.url} target="_blank" rel="noreferrer noopener" className="mono">
                                  {signe.connector.url.replace("https://", "")}
                                </a>
                              </dd>
                            </div>
                          ) : null}
                        </>
                      ) : null}
                      <div>
                        <dt>Résultat</dt>
                        <dd className="mono">{ordre.resultat.sha256.slice(0, 16)}…</dd>
                      </div>
                      <div>
                        <dt>Signature de l&apos;agent</dt>
                        <dd className="mono">ed25519 · {ordre.resultat.signature.slice(0, 16)}…</dd>
                      </div>
                    </dl>
                  </div>
                </>
              ) : null}
            </>
          ) : null}

          {avecLot && (ordre.recu?.status === "accepted" || ordre.resultat) ? (
            <>
              <div className="lb">Sur le serveur</div>
              <Deroule ordre={ordre} />
              {ordre.resultat && signe?.status === "succeeded" ? (
                <div className="ga-eff">
                  <Icone nom="circle-check" />
                  <div>
                    <b>
                      Appliqué · révision {signe.revision ?? "—"} · {(signe.set ?? []).length} écrite{(signe.set ?? []).length > 1 ? "s" : ""}
                      {(signe.unset ?? []).length ? `, ${(signe.unset ?? []).length} retirée${(signe.unset ?? []).length > 1 ? "s" : ""}` : ""}
                    </b>
                    <span>{EFFETS_VARIABLES[signe.effect ?? ""] ?? ""} · résultat signé par l&apos;agent</span>
                  </div>
                </div>
              ) : null}
              {ordre.resultat && signe?.status === "failed" ? (
                <div className="k-err" role="alert">
                  <Icone nom="alert-triangle" />
                  {signe.reason ?? "Échec de l'application."}
                </div>
              ) : null}
              {ordre.resultat && signe ? (
                <>
                  <div className="lb">Résultat signé par l&apos;agent</div>
                  <div className="ga-rc">
                    <div className="ga-rc-s">
                      <Sceau id={ordre.id} taille={32} />
                      <span>sceau</span>
                    </div>
                    <dl className="pr">
                      {signe.set?.length ? (
                        <div>
                          <dt>Écrites</dt>
                          <dd className="mono">{signe.set.join(", ")}</dd>
                        </div>
                      ) : null}
                      {signe.unset?.length ? (
                        <div>
                          <dt>Retirées</dt>
                          <dd className="mono">{signe.unset.join(", ")}</dd>
                        </div>
                      ) : null}
                      {signe.file ? (
                        <div>
                          <dt>Fichier</dt>
                          <dd className="mono">{signe.file}</dd>
                        </div>
                      ) : null}
                      <div>
                        <dt>Résultat</dt>
                        <dd className="mono">{ordre.resultat.sha256.slice(0, 16)}…</dd>
                      </div>
                      <div>
                        <dt>Signature de l&apos;agent</dt>
                        <dd className="mono">ed25519 · {ordre.resultat.signature.slice(0, 16)}…</dd>
                      </div>
                    </dl>
                  </div>
                </>
              ) : null}
            </>
          ) : null}

          {deploiement && (ordre.recu?.status === "accepted" || ordre.resultat) ? (
            <>
              <div className="lb">Sur le serveur</div>
              <Deroule ordre={ordre} />
              <SectionFumee rapports={rapportsFumee(ordre.resultat)} />
              {ordre.resultat?.status === "succeeded" ? (
                <div className="ga-eff">
                  <Icone nom="circle-check" />
                  <div>
                    <b>
                      {ordre.action === "core.preview.remove"
                        ? `Retirée : ${ordre.resultat.host ?? ordre.resultat.branch ?? ""}`
                        : `En ligne : ${ordre.resultat.commit?.slice(0, 12)}${ordre.resultat.host ? ` sur ${ordre.resultat.host}` : ""}`}
                    </b>
                    <span>
                      {compose
                        ? `${(ordre.resultat.compose?.services ?? servicesSignes).join(", ")} sain${(ordre.resultat.compose?.services ?? servicesSignes).length > 1 ? "s" : ""}${
                            ordre.resultat.compose?.after_deploy?.length ? ` · ${ordre.resultat.compose.after_deploy.map((g) => `${g.action} ${g.status === "succeeded" ? "fait" : g.status}`).join(", ")}` : ""
                          }`
                        : `image ${ordre.resultat.image_id?.replace("sha256:", "").slice(0, 12)}`}{" "}
                      · {Math.max(0, ordre.resultat.finished_at - ordre.resultat.started_at)} s
                      {ordre.resultat.expires_at && ordre.action === "core.preview.deploy" ? ` · retirée d'office le ${date(ordre.resultat.expires_at)}` : ""} · résultat signé
                      par l&apos;agent
                    </span>
                  </div>
                </div>
              ) : null}
              {ordre.resultat?.status === "failed" ? (
                <div className="k-err" role="alert">
                  <Icone nom="alert-triangle" />
                  {ordre.resultat.reason ?? "Échec de l'exécution."}{" "}
                  {compose
                    ? ordre.resultat.compose?.tree_moved || (ordre.resultat.compose?.phase && ordre.resultat.compose.phase !== "verification")
                      ? "L'agent ne revient pas en arrière seul : le retour se signe depuis la page Déploiements."
                      : "Rien n'a été touché sur le serveur."
                    : previsu
                      ? "La production n'a pas été touchée."
                      : "La version en ligne n'a pas changé."}
                </div>
              ) : null}
            </>
          ) : null}

          {ordre.recu ? (
            <>
              <div className="lb">Reçu signé par l&apos;agent</div>
              <div className="ga-rc">
                <div className="ga-rc-s">
                  <Sceau id={ordre.id} taille={32} />
                  <span>sceau</span>
                </div>
                <dl className="pr">
                  <div>
                    <dt>Ordre</dt>
                    <dd className="mono">{idCourt(ordre.id)}</dd>
                  </div>
                  <div>
                    <dt>Signé par</dt>
                    <dd>{ordre.signataires.map((x) => `${x.nom ? `${x.nom}, ` : ""}${x.libelle ?? "passkey"} ${heure(x.at)}`).join(" · ") || "—"}</dd>
                  </div>
                  <div>
                    <dt>Décision</dt>
                    <dd>{LIBELLES_STATUT[ordre.statut]}</dd>
                  </div>
                  <div>
                    <dt>Exécuté par</dt>
                    <dd className="mono">
                      {idCourt(ordre.agent_id)}
                      {pj?.agent ? ` · ${pj.agent.hote}` : ""}
                    </dd>
                  </div>
                  {plan ? (
                    <div>
                      <dt>Heure signée</dt>
                      <dd className="mono">
                        {date(plan.a)} → {date(plan.fin)}
                      </dd>
                    </div>
                  ) : null}
                  {ordre.resultat ? (
                    <div>
                      <dt>Terminé à</dt>
                      <dd className="mono">{heure(ordre.resultat.finished_at)}</dd>
                    </div>
                  ) : null}
                  {ordre.recu.via === "fichier" ? (
                    <div data-hors-ligne>
                      <dt>Origine</dt>
                      <dd>
                        <Icone nom="cloud-off" /> appliqué hors ligne, par fichier, le {date(ordre.recu.at)}
                      </dd>
                    </div>
                  ) : null}
                  <div>
                    <dt>Reçu</dt>
                    <dd className="mono">{ordre.recu.sha256.slice(0, 16)}…</dd>
                  </div>
                  <div>
                    <dt>Signature de l&apos;agent</dt>
                    <dd className="mono">ed25519 · {ordre.recu.signature.slice(0, 16)}…</dd>
                  </div>
                </dl>
              </div>
            </>
          ) : null}

          {erreur ? (
            <div className="k-err" role="alert">
              <Icone nom="alert-triangle" />
              {erreur}
            </div>
          ) : null}
          {brouillon && !expire && ordre.signee_par_moi && lienOrdre ? (
            <div className="qr-l">
              <QrCode texte={lienOrdre} />
              <span>Pas de notification ? Scannez ce code avec l&apos;autre appareil : il ouvre cet ordre dans la console.</span>
            </div>
          ) : null}
        </div>
        </div>

        {brouillon && !expire ? (
          <>
            <div className={tel ? "gc-fe-f" : "ti-f"}>
              {bloque ? (
                <>
                  <button type="button" className="bt sec grand un-tiers" onClick={abandonner} disabled={!!enCours}>
                    {enCours === "abandonner" ? "Refus…" : "Refuser"}
                  </button>
                  <button type="button" className="bt sec grand deux-tiers" disabled data-bloque>
                    {bloque}
                  </button>
                </>
              ) : ordre.signee_par_moi ? (
                <>
                  <button type="button" className="bt disc" onClick={abandonner} disabled={!!enCours}>
                    {enCours === "abandonner" ? "Annulation…" : "Annuler l'ordre"}
                  </button>
                  <button type="button" className={`bt sec-bleu k-autre${enCours === "signer" ? " ga-att" : ""}`} onClick={signer}
                    disabled={!!enCours || !defiOk || !contenu || !lotPret || aCocher || verification || !passkeysDisponibles()}>
                    <Empreinte />
                    {enCours === "signer" ? "Signature en cours…" : aCocher ? "Cochez d'abord le montant" : "Signer avec un autre appareil"}
                  </button>
                </>
              ) : (
                <>
                  <button type="button" className="bt sec grand un-tiers" onClick={abandonner} disabled={!!enCours}>
                    {enCours === "abandonner" ? "Refus…" : "Refuser"}
                  </button>
                  <button
                    type="button"
                    className={`bt bleu grand deux-tiers${enCours === "signer" ? " ga-att" : ""}`}
                    onClick={signer}
                    disabled={!!enCours || !defiOk || !contenu || !lotPret || aCocher || verification || !passkeysDisponibles()}
                  >
                    <Empreinte />
                    {enCours === "signer" ? "Signature en cours…" : aCocher ? "Cochez d'abord le montant" : manquantes > 1 ? `Signer (${ordre.signees + 1} sur ${ordre.requises})` : consequence ?? `Signer et ${verbe}`}
                  </button>
                </>
              )}
            </div>
            {ordre.signee_par_moi || tel || bloque ? null : (
              <p className="ti-n">
                {consequence ? "Le montant vérifié fait partie de ce que vous signez. " : ""}
                {cetAppareil ?? "Votre passkey"} signe l&apos;empreinte de cet ordre. L&apos;agent la vérifie avant d&apos;agir.
              </p>
            )}
          </>
        ) : (
          <>
            <div className={tel ? "gc-fe-f" : "ti-f"}>
              {urgence && ["retenu", "waiting", "sent"].includes(ordre.statut) && urgence.fin > t ? (
                <button type="button" className="bt sec" onClick={opposer} disabled={enUrgence !== null} data-urgence-opposer>
                  <Icone nom="ban" />
                  {enUrgence === "opposition" ? "Préparation…" : "S'opposer"}
                </button>
              ) : null}
              {plan && ["waiting", "sent", "scheduled"].includes(ordre.statut) && plan.fin > t ? (
                <button type="button" className="bt sec" onClick={annulerPlanifie} disabled={annulation} data-annuler-planifie>
                  <Icone nom="ban" />
                  {annulation ? "Préparation…" : "Annuler l'ordre planifié"}
                </button>
              ) : null}
              {ordre.recu ? (
                <>
                  <a className="bt sec" href={`/activite?ordre=${encodeURIComponent(ordre.id)}`}>
                    <Icone nom="list" />
                    Voir dans Activité
                  </a>
                  <button type="button" className="bt disc" onClick={() => copier(JSON.stringify({ ordre: ordre.id, recu: ordre.recu, resultat: ordre.resultat ?? null }, null, 2), "recu")}>
                    <Icone nom="copy" />
                    {copie === "recu" ? "Reçu copié" : "Copier le reçu"}
                  </button>
                </>
              ) : ordre.telechargeable ? (
                <>
                  <button type="button" className="bt disc" onClick={onFermer}>
                    Fermer
                  </button>
                  <a className="bt sec" href={`/v1/ordres/${encodeURIComponent(ordre.id)}/fichier`} download data-telecharger>
                    <Icone nom="download" />
                    Télécharger l&apos;ordre signé
                  </a>
                </>
              ) : (
                <button type="button" className="bt disc" onClick={onFermer}>
                  Fermer
                </button>
              )}
            </div>
            <p className="ti-n">
              {ordre.statut === "scheduled"
                ? "L'agent garde cet ordre sur son disque et l'exécutera à son heure, une seule fois ; l'annuler demande un ordre signé."
                : ordre.recu
                ? "Le reçu est inscrit dans le journal chaîné de l'espace : modifier un ordre passé casserait la chaîne visible dans Activité."
                : brouillon || ordre.statut === "expired"
                  ? differe
                    ? "La validité signée de cet ordre est passée : l'agent le refuserait. Préparez-le à nouveau : il aura un nouveau sceau."
                    : "Un ordre n'est valable que 5 minutes. Préparez-le à nouveau : il aura un nouveau sceau."
                  : ordre.telechargeable
                    ? `Serveur coupé du central ? Remettez-lui ce fichier : kantama agent appliquer FICHIER. Valable jusqu'au ${date(ordre.expire_le)} ; l'agent ne l'exécute qu'une fois, par fichier ou par la connexion.`
                    : "Vous pouvez fermer ce panneau : le reçu arrivera dans Activité."}
            </p>
          </>
        )}
      </aside>
    </>
  );
}
