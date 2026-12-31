"use client";
// Session de la console : utilisateur connecté, projets et ordres à signer, tenus à jour par le flux.
// Planche v8 (C:accueil-erreur) : si le serveur central ne répond plus, la console garde l'état connu
// (copie locale sur cet ordinateur, effacée à la déconnexion), le date, et réessaie seule.

import { usePathname, useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { api, type CompteAlertes, ErreurApi, type OrdreVue, type ProjetResume, type Utilisateur } from "@/lib/api";
import { useEtatFlux, useFlux } from "@/lib/flux";
import { creerPasskey, PasskeyAnnulee } from "@/lib/webauthn";

type Session = {
  moi: Utilisateur;
  projets: ProjetResume[] | null;
  aSigner: OrdreVue[];
  /** Lot 5 : alertes non résolues de l'espace (badge et sous-liste du cadre). */
  alertes: CompteAlertes | null;
  /** Serveur central injoignable : date (s) du dernier état connu, sinon null. */
  injoignable: { depuis: number; connu: number; prochain: number } | null;
  rafraichir: () => Promise<void>;
  deconnecter: () => Promise<void>;
};

const Ctx = createContext<Session | null>(null);
const COPIE = "kantama.copie";
const ESSAI_S = 30;

export function useSession(): Session {
  const s = useContext(Ctx);
  if (!s) throw new Error("useSession hors de <SessionProvider>");
  return s;
}

/** Statut de production d'un projet, d'après son agent et ses sondes (lot 5). */
export function etatProjet(p: ProjetResume): "ok" | "alerte" | "panne" {
  if (!p.agent || p.agent.statut !== "approved") return "panne";
  if (p.sondes && p.sondes.ok < p.sondes.total) return "panne";
  const muet = !p.agent.dernier_signe || Date.now() / 1000 - p.agent.dernier_signe > 60;
  return muet ? "alerte" : "ok";
}

/** Le central ne répond pas (réseau coupé, relais en 502/503/504) : ce n'est pas un refus. */
export function estInjoignable(e: unknown): boolean {
  return e instanceof ErreurApi && (e.statut === 0 || e.statut === 502 || e.statut === 503 || e.statut === 504);
}

/** Copie locale de l'état connu (sur cet ordinateur ; effacée à la déconnexion). */
export function garderCopie(cle: string, valeur: unknown) {
  try {
    const c = JSON.parse(localStorage.getItem(COPIE) ?? "{}");
    c[cle] = { a: Math.floor(Date.now() / 1000), v: valeur };
    localStorage.setItem(COPIE, JSON.stringify(c));
  } catch {
    /* stockage indisponible : pas de copie locale */
  }
}
export function lireCopie<T>(cle: string): { a: number; v: T } | null {
  try {
    return JSON.parse(localStorage.getItem(COPIE) ?? "{}")[cle] ?? null;
  } catch {
    return null;
  }
}

/** Équipe (lot B) : la personne invitée a créé sa passkey ; elle lit ce code au gestionnaire, qui approuve avec la sienne. */
function AttenteApprobation({ moi, rafraichir, deconnecter }: { moi: Utilisateur; rafraichir: () => Promise<void>; deconnecter: () => Promise<void> }) {
  useEffect(() => {
    const i = setInterval(rafraichir, 4000);
    return () => clearInterval(i);
  }, [rafraichir]);
  // Lot F : arrivé par SSO (provisionnement), le membre n'a pas encore de passkey ; il la crée ici, et l'approbation
  // du gestionnaire (code comparé) la couvre. Sans passkey, il pourra entrer, jamais signer.
  const parSso = moi.connexion === "sso";
  const sansPasskey = parSso && (moi.passkeys?.approuvees ?? 0) + (moi.passkeys?.en_attente ?? 0) === 0;
  const [cree, setCree] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);
  async function creer() {
    setErreur(null);
    try {
      const o = await api.post<{ defi_id: string; options: Record<string, unknown> }>("/v1/passkeys/options", { libelle: "Premier appareil" });
      await api.post("/v1/passkeys/verifier", { defi_id: o.defi_id, credential: await creerPasskey(o.options) });
      setCree(true);
      await rafraichir();
    } catch (e) {
      setErreur(e instanceof PasskeyAnnulee ? "Création annulée sur l'appareil." : e instanceof Error ? e.message : "Création impossible.");
    }
  }
  return (
    <div className="ss-pl">
      <main>
        <section className="pn ss-at" data-attente-approbation>
          <header className="pn-t">
            <b>Votre accès attend une approbation</b>
          </header>
          <div className="pn-c">
            <p className="gc-p">
              Bienvenue dans l&apos;espace <b>{moi.espace.nom}</b>, {moi.nom}.{" "}
              {parSso
                ? `Vous êtes entré par ${moi.sso?.nom ?? "le fournisseur d'identité de l'entreprise"}. Lisez ce code à un gestionnaire de l'espace : il approuve votre accès avec sa passkey s'il est identique au sien.`
                : "Votre passkey est créée. Lisez ce code à la personne qui vous a invité : elle l'approuve avec sa passkey s'il est identique au sien."}
            </p>
            <p className="ss-code mono" data-code-approbation>
              {moi.code}
            </p>
            {sansPasskey && !cree ? (
              <div className="gc-bts" data-creer-passkey>
                <span>
                  <button type="button" className="bt bleu" onClick={creer}>
                    Créer la passkey de cet appareil
                  </button>
                </span>
              </div>
            ) : null}
            {sansPasskey && !cree ? (
              <p className="gc-p t3">Le fournisseur vous fait entrer ; seule une passkey signe. Créez-la maintenant : l&apos;approbation la couvrira.</p>
            ) : null}
            {erreur ? <p className="k-err" role="alert">{erreur}</p> : null}
            <p className="gc-p t3">
              Cette page s&apos;ouvre d&apos;elle-même une fois l&apos;accès approuvé. Vous pourrez alors voir, préparer ou signer selon votre rôle dans chaque environnement.
            </p>
            <button type="button" className="bt sec" onClick={deconnecter}>
              Se déconnecter
            </button>
          </div>
        </section>
      </main>
    </div>
  );
}

export function SessionProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const chemin = usePathname();
  const [moi, setMoi] = useState<Utilisateur | null>(null);
  const [projets, setProjets] = useState<ProjetResume[] | null>(null);
  const [aSigner, setASigner] = useState<OrdreVue[]>([]);
  const [alertes, setAlertes] = useState<CompteAlertes | null>(null);
  const [injoignable, setInjoignable] = useState<Session["injoignable"]>(null);
  const connu = useRef<number>(0);

  const versConnexion = useCallback(() => {
    router.replace(`/connexion?suite=${encodeURIComponent(chemin)}`);
  }, [router, chemin]);

  const panne = useCallback(() => {
    const t = Math.floor(Date.now() / 1000);
    setInjoignable((x) => ({ depuis: x?.depuis ?? t, connu: connu.current || lireCopie("session")?.a || t, prochain: t + ESSAI_S }));
  }, []);

  const rafraichir = useCallback(async () => {
    try {
      // Équipe (lot B) : un membre qui vient de rejoindre attend l'approbation ; le reste lui est fermé (403).
      const m0 = await api.get<Utilisateur>("/v1/moi");
      if (m0.etat === "en_attente") {
        setMoi(m0);
        setInjoignable(null);
        return;
      }
      const [m, p, o, a] = await Promise.all([
        api.get<Utilisateur>("/v1/moi"),
        api.get<ProjetResume[]>("/v1/projets"),
        api.get<OrdreVue[]>("/v1/ordres?statut=draft"),
        api.get<CompteAlertes>("/v1/alertes/compte"),
      ]);
      // Équipe (lot B) : « À signer » = ce qui attend MA signature (mon rôle le permet, je n'ai pas déjà signé).
      const draft = o.filter((x) => x.statut === "draft" && x.attend_ma_signature !== false);
      setMoi(m);
      setProjets(p);
      setASigner(draft);
      setAlertes(a);
      setInjoignable(null);
      connu.current = Math.floor(Date.now() / 1000);
      garderCopie("session", { moi: m, projets: p, aSigner: draft, alertes: a });
    } catch (e) {
      if (e instanceof ErreurApi && e.statut === 401) versConnexion();
      else if (estInjoignable(e)) {
        const c = lireCopie<{ moi: Utilisateur; projets: ProjetResume[]; aSigner: OrdreVue[]; alertes: CompteAlertes }>("session");
        if (c) {
          setMoi((x) => x ?? c.v.moi);
          setProjets((x) => x ?? c.v.projets);
          setASigner((x) => (x.length ? x : c.v.aSigner));
          setAlertes((x) => x ?? c.v.alertes);
        }
        panne();
      }
    }
  }, [versConnexion, panne]);

  useEffect(() => {
    rafraichir();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Central injoignable : nouvel essai toutes les 30 s.
  useEffect(() => {
    if (!injoignable) return;
    const i = setTimeout(rafraichir, Math.max(1000, (injoignable.prochain - Date.now() / 1000) * 1000));
    return () => clearTimeout(i);
  }, [injoignable, rafraichir]);

  // Flux coupé : on vérifie tout de suite si le central répond encore (planche C:accueil-erreur).
  const etatFlux = useEtatFlux();
  useEffect(() => {
    if (etatFlux === "coupe") rafraichir();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [etatFlux]);

  useFlux((e) => {
    if (e.type.startsWith("ordre.") || e.type.startsWith("agent.") || e.type.startsWith("projet.") || e.type.startsWith("alerte.") || e.type.startsWith("statut.")) rafraichir();
  });

  // Un ordre préparé expire au bout de 5 min : on retire les brouillons échus sans attendre le serveur.
  useEffect(() => {
    const t = setInterval(() => setASigner((l) => (l.some((o) => o.expire_le <= Date.now() / 1000) ? l.filter((o) => o.expire_le > Date.now() / 1000) : l)), 5000);
    return () => clearInterval(t);
  }, []);

  const deconnecter = useCallback(async () => {
    await api.delete("/v1/session").catch(() => undefined);
    try {
      localStorage.removeItem(COPIE);
    } catch {
      /* rien à effacer */
    }
    router.replace("/connexion");
  }, [router]);

  if (moi?.etat === "en_attente") return <AttenteApprobation moi={moi} rafraichir={rafraichir} deconnecter={deconnecter} />;
  if (!moi) {
    return (
      <div className="gx app" aria-busy="true">
        <header className="gx-h br7" />
        <nav className="gx-n" />
        <main className="gx-m">
          <div className="gx-pn k-pouls" />
        </main>
      </div>
    );
  }
  return <Ctx.Provider value={{ moi, projets, aSigner, alertes, injoignable, rafraichir, deconnecter }}>{children}</Ctx.Provider>;
}
