// Client du serveur central pour le téléphone. C'est LA couche que l'app utilise (écrans, notifications) et
// que le parcours simulé exécute sous Node contre un vrai central (console/outils/mobile_navigateur.mjs),
// avec une passkey logicielle à la place de la passkey native : même code, mêmes vérifications.
//
// Le téléphone parle au central par HTTPS (l'adresse vient du QR de liaison) avec un jeton de session
// (en-tête Authorization), ouvert par SA passkey. Il ne prépare jamais d'ordre : il relit et signe.

import { decoderOrdre, defiConforme, type ContenuOrdre } from "./ordre.ts";
import { deB64, versB64 } from "./octets.ts";
import type {
  AlerteVue,
  CodesSecours,
  ConfianceAgent,
  EtatLiaison,
  FinLiaison,
  HistoriqueSonde,
  ListeAlertes,
  OptionsInscription,
  OrdreVue,
  PasskeyVue,
  ProjetResume,
  RefusVue,
  Scan,
  Utilisateur,
  VueEnsemble,
} from "./types.ts";

/** Réponse JSON d'une création de passkey (format de navigator.credentials.create, attendu par le central). */
export type CreationJson = {
  id: string;
  rawId: string;
  type: "public-key";
  response: { clientDataJSON: string; attestationObject: string; transports?: string[] };
  clientExtensionResults: Record<string, unknown>;
  authenticatorAttachment?: string;
};
/** Réponse JSON d'une assertion (format de navigator.credentials.get). */
export type AssertionJson = {
  id: string;
  rawId: string;
  type: "public-key";
  response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string };
  clientExtensionResults: Record<string, unknown>;
};

/** Ce qui détient la passkey : native sur le téléphone (lib/passkey-native.ts), logicielle dans les essais. */
export type Authentificateur = {
  creer(options: OptionsInscription): Promise<CreationJson>;
  /** Assertion sur un défi brut (32 octets). `autorisees` : identifiants de passkeys permis (vide : toutes). */
  signer(defi: Uint8Array, rpId: string, autorisees?: string[]): Promise<AssertionJson>;
};

export class ErreurApi extends Error {
  statut: number;
  champ?: string;
  constructor(statut: number, message: string, champ?: string) {
    super(message);
    this.statut = statut;
    this.champ = champ;
  }
}

type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  status: number;
  ok: boolean;
  text(): Promise<string>;
}>;

export class Client {
  central: string;
  jeton: string | null;
  private f: Fetch;

  constructor(o: { central: string; jeton?: string | null; fetch?: Fetch }) {
    this.central = o.central.replace(/\/+$/, "");
    this.jeton = o.jeton ?? null;
    this.f = o.fetch ?? (globalThis.fetch as unknown as Fetch);
  }

  async appel<T>(methode: string, chemin: string, corps?: unknown, sansSession = false): Promise<T> {
    const entetes: Record<string, string> = { Accept: "application/json" };
    if (corps !== undefined) entetes["Content-Type"] = "application/json";
    if (this.jeton && !sansSession) entetes.Authorization = `Bearer ${this.jeton}`;
    let r: Awaited<ReturnType<Fetch>>;
    try {
      r = await this.f(this.central + chemin, { method: methode, headers: entetes, body: corps === undefined ? undefined : JSON.stringify(corps) });
    } catch {
      throw new ErreurApi(0, "Serveur central injoignable. Vérifiez votre connexion.");
    }
    if (r.status === 204) return undefined as T;
    const texte = await r.text();
    let donnees: unknown = null;
    try {
      donnees = texte ? JSON.parse(texte) : null;
    } catch {
      donnees = null;
    }
    if (!r.ok) {
      const d = (donnees as { detail?: unknown } | null)?.detail;
      if (d && typeof d === "object" && "message" in d) {
        const o = d as { message: string; champ?: string };
        throw new ErreurApi(r.status, o.message, o.champ);
      }
      throw new ErreurApi(r.status, typeof d === "string" ? d : r.status >= 500 ? "Le serveur central a rencontré une erreur." : `Erreur ${r.status}.`);
    }
    return donnees as T;
  }

  // ── Liaison (M:lier) ──────────────────────────────────────────────────────
  scanner(ticket: string, libelle: string, plateforme: "ios" | "android"): Promise<Scan> {
    return this.appel<Scan>("POST", "/v1/liaisons/scan", { ticket, libelle, plateforme }, true);
  }
  etatLiaison(secret: string): Promise<EtatLiaison> {
    return this.appel<EtatLiaison>("POST", "/v1/liaisons/telephone/etat", { secret }, true);
  }
  async terminerLiaison(secret: string, defi_id: string, credential: CreationJson): Promise<FinLiaison> {
    const fin = await this.appel<FinLiaison>("POST", "/v1/liaisons/telephone/verifier", { secret, defi_id, credential }, true);
    this.jeton = fin.jeton;
    return fin;
  }

  // ── Session (ouverte par la passkey du téléphone) ─────────────────────────
  async ouvrirSession(auth: Authentificateur, rpId: string, passkey?: string): Promise<{ utilisateur: Utilisateur; jeton: string }> {
    const o = await this.appel<{ defi_id: string; options: { challenge: string; rpId?: string } }>("POST", "/v1/session/options", {}, true);
    const credential = await auth.signer(deB64(o.options.challenge), o.options.rpId ?? rpId, passkey ? [passkey] : []);
    const r = await this.appel<{ utilisateur: Utilisateur; jeton: string }>("POST", "/v1/session/verifier", { defi_id: o.defi_id, credential }, true);
    this.jeton = r.jeton;
    return r;
  }
  moi = () => this.appel<Utilisateur>("GET", "/v1/moi");
  async fermerSession(): Promise<void> {
    await this.appel("DELETE", "/v1/session").catch(() => undefined);
    this.jeton = null;
  }

  // ── Ordres ────────────────────────────────────────────────────────────────
  ordres = (statut?: string) => this.appel<OrdreVue[]>("GET", `/v1/ordres${statut ? `?statut=${encodeURIComponent(statut)}` : ""}`);
  ordre = (id: string) => this.appel<OrdreVue>("GET", `/v1/ordres/${encodeURIComponent(id)}`);
  approuver = (id: string, credential: AssertionJson) => this.appel<OrdreVue>("POST", `/v1/ordres/${encodeURIComponent(id)}/approbations`, { credential });
  verifierMontant = (id: string, params: string[]) => this.appel<OrdreVue>("POST", `/v1/ordres/${encodeURIComponent(id)}/verification`, { params });
  refuser = (id: string, o: { signaler?: boolean; suspendre?: boolean; remarque?: string } = {}) =>
    this.appel<RefusVue>("POST", `/v1/ordres/${encodeURIComponent(id)}/refus`, { signaler: !!o.signaler, suspendre: o.suspendre ?? true, remarque: o.remarque ?? "" });

  // ── Alertes, projets, appareils ───────────────────────────────────────────
  alertes = (etat?: string) => this.appel<ListeAlertes>("GET", `/v1/alertes${etat ? `?etat=${encodeURIComponent(etat)}` : ""}`);
  prendre = (id: string) => this.appel<AlerteVue>("POST", `/v1/alertes/${encodeURIComponent(id)}/prise`);
  endormir = (id: string, duree_s: number) => this.appel<AlerteVue>("POST", `/v1/alertes/${encodeURIComponent(id)}/sommeil`, { duree_s });
  historiqueSonde = (id: string, fenetre = 3600) => this.appel<HistoriqueSonde>("GET", `/v1/sondes/${encodeURIComponent(id)}/historique?fenetre=${fenetre}`);
  vueEnsemble = () => this.appel<VueEnsemble>("GET", "/v1/vue-ensemble");
  projets = () => this.appel<ProjetResume[]>("GET", "/v1/projets");
  passkeys = () => this.appel<PasskeyVue[]>("GET", "/v1/passkeys");
  codesSecours = () => this.appel<CodesSecours>("GET", "/v1/codes-secours");
  confianceAgents = () => this.appel<ConfianceAgent[]>("GET", "/v1/confiance/agents");
  enregistrerJetonPush = (jeton: string, plateforme: "ios" | "android") => this.appel<{ ok: boolean }>("PUT", "/v1/notifications/appareil", { jeton, plateforme });
  retirerJetonPush = () => this.appel<void>("DELETE", "/v1/notifications/appareil");
}

// ── Parcours (les mêmes que les écrans) ─────────────────────────────────────

/** Liaison complète : scan du ticket, attente de l'approbation dans la console (l'humain y compare le code
 *  d'appairage), création de LA passkey du téléphone, session ouverte. `surCode` reçoit le code à afficher. */
export async function lierTelephone(
  client: Client,
  auth: Authentificateur,
  o: { ticket: string; libelle: string; plateforme: "ios" | "android" },
  rappels: { surCode?: (scan: Scan) => void; surEtat?: (e: EtatLiaison) => void; attendre?: (ms: number) => Promise<void>; abandon?: () => boolean } = {},
): Promise<FinLiaison> {
  const attendre = rappels.attendre ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const scan = await client.scanner(o.ticket, o.libelle, o.plateforme);
  rappels.surCode?.(scan);
  for (;;) {
    if (rappels.abandon?.()) throw new ErreurApi(0, "Liaison abandonnée.");
    const e = await client.etatLiaison(scan.secret);
    rappels.surEtat?.(e);
    if (e.etat === "refusee") throw new ErreurApi(409, "La liaison a été refusée dans la console.");
    if (e.etat === "expiree") throw new ErreurApi(410, "Le code a expiré : affichez-en un nouveau dans la console.");
    if (e.etat === "approuvee" && e.inscription) {
      const credential = await auth.creer(e.inscription.options);
      return client.terminerLiaison(scan.secret, e.inscription.defi_id, credential);
    }
    await attendre(1500);
  }
}

/** Relecture d'un ordre : octets décodés ICI, défi recalculé ICI et comparé à celui du central. */
export type Relecture = { ordre: OrdreVue; contenu: ContenuOrdre | null; defi: Uint8Array | null; erreur: string | null };

export function relire(ordre: OrdreVue): Relecture {
  let contenu: ContenuOrdre;
  try {
    contenu = decoderOrdre(ordre.octets);
  } catch (e) {
    return { ordre, contenu: null, defi: null, erreur: e instanceof Error ? e.message : "Ordre illisible : refusez-le." };
  }
  if (contenu.id !== ordre.id) return { ordre, contenu, defi: null, erreur: "Les octets reçus ne sont pas ceux de cet ordre : ne le signez pas." };
  if (ordre.statut !== "draft") return { ordre, contenu, defi: null, erreur: null };
  const defi = defiConforme(ordre.octets, ordre.defi);
  if (!defi) return { ordre, contenu, defi: null, erreur: "Le défi proposé par le central ne correspond pas aux octets affichés : ne signez pas." };
  return { ordre, contenu, defi, erreur: null };
}

/** Signature : la passkey signe le défi RECALCULÉ sur le téléphone (jamais celui du central tel quel). */
export async function signerOrdre(client: Client, auth: Authentificateur, r: Relecture, rpId: string, passkey?: string): Promise<OrdreVue> {
  if (!r.defi || r.erreur) throw new ErreurApi(0, r.erreur ?? "Cet ordre ne peut pas être signé.");
  const credential = await auth.signer(r.defi, rpId, passkey ? [passkey] : []);
  return client.approuver(r.ordre.id, credential);
}

export { versB64 };
