"use client";
// Cadre validé de la console (planche v8, commun.cadre) : barre latérale Neon (sous-listes sous l'élément
// actif, « Retours » et « Réduire le menu » en bas), barre du haut Supabase (recherche Ctrl K, Retours,
// aide, cloche des alertes, compte), contenu dans un panneau encadré. Au téléphone (≤ 600 px, planche
// « T: ») : barre compacte, navigation dans un tiroir, panneaux en pleine largeur.

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, type AgentVue, type AlerteVue, type FormuleVue, type LigneSauvegardesEspace, type OrdreVue, type PasskeyVue, type SauvegardesEspace, type UrgencesVue } from "@/lib/api";
import { useTel } from "@/lib/ecran";
import { useFlux } from "@/lib/flux";
import { ilYA } from "@/lib/ordre";
import { type Theme, useTheme } from "@/lib/theme";
import { Icone } from "./Icone";
import { Enclos, Point } from "./marque";
import { LogoMarque, Propulse, useMarque } from "./MarqueEspace";
import { Palette } from "./Palette";
import { TiroirOrdre } from "./TiroirOrdre";
import { VueProjetTel } from "./VueProjetTel";
import { LogoPlateforme } from "./Plateforme";
import { useSousMenuCourant } from "./projet/SousMenu";
import { etatProjet, useSession } from "./session";

type Etat = "ok" | "alerte" | "panne" | "";
/** `attente` : données pas encore lues ; la sous-liste garde la place de ce nombre d'entrées (barres « squelette »)
 *  au lieu d'apparaître à l'arrivée des données en poussant les entrées du menu situées en dessous. */
type Sous = { groupe: string; items: { nom: string; href: string; etat?: Etat; logo?: string; actif?: boolean }[]; attente?: number };

/** Petit état « ouvert » refermé par Échap ou un clic à l'extérieur. */
function useOuvert<T extends HTMLElement>() {
  const [ouvert, setOuvert] = useState(false);
  const ref = useRef<T>(null);
  useEffect(() => {
    if (!ouvert) return;
    const fermer = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setOuvert(false);
    };
    document.addEventListener("mousedown", fermer);
    document.addEventListener("keydown", fermer);
    return () => {
      document.removeEventListener("mousedown", fermer);
      document.removeEventListener("keydown", fermer);
    };
  }, [ouvert]);
  return { ouvert, setOuvert, ref };
}

/** Forme de chaque sous-liste (entrées par groupe) vue dans cet onglet : à la prochaine ouverture de la même entrée,
 *  la place gardée pendant la lecture est celle-là, plutôt qu'une entrée par groupe. */
const CLE_FORMES = "kantama.sous-listes";
function lireForme(cle: string): Record<string, number> | null {
  try {
    return JSON.parse(sessionStorage.getItem(CLE_FORMES) ?? "{}")[cle] ?? null;
  } catch {
    return null;
  }
}
function garderForme(cle: string, forme: Record<string, number>) {
  try {
    const f = JSON.parse(sessionStorage.getItem(CLE_FORMES) ?? "{}");
    f[cle] = forme;
    sessionStorage.setItem(CLE_FORMES, JSON.stringify(f));
  } catch {
    /* sans stockage : une entrée par groupe en attente */
  }
}

function Lien({ href, icone, texte, actif, apres, sous, pret = true }: { href: string; icone: string; texte: string; actif: boolean; apres?: React.ReactNode; sous?: Sous[]; pret?: boolean }) {
  const enAttente = !!sous?.some((g) => !g.items.length && g.attente);
  // Page pas encore prête (ou pas encore montée) : la forme retenue donne les groupes et leur place ; un groupe
  // déjà rempli s'affiche tel quel.
  // Une forme par page : la même entrée a une sous-liste plus courte sur une page rangée sous elle (Erreurs sous
  // Observer), qui ne doit pas écraser celle de sa propre page.
  const page = usePathname();
  const cleForme = `${href} @ ${page}`;
  const forme = actif && (enAttente || !pret) ? lireForme(cleForme) : null;
  const sousVue = forme
    ? Object.entries(forme).map(([groupe, n]): Sous => {
        const g = sous?.find((x) => x.groupe === groupe);
        return g && g.items.length ? g : { groupe, items: [], attente: n };
      })
    : sous;
  // Gardée seulement quand la sous-liste est complète (page du projet prête), jamais sa version partielle.
  const signatureForme = actif && pret && sous && !enAttente ? JSON.stringify(Object.fromEntries(sous.map((g) => [g.groupe, g.items.length]))) : null;
  useEffect(() => {
    if (signatureForme) garderForme(cleForme, JSON.parse(signatureForme));
  }, [cleForme, signatureForme]);
  const groupes = actif && sousVue ? sousVue.filter((g) => g.items.length || g.attente) : [];
  // Une longue sous-liste (Actions : déclarées + socle) défile dans sa propre hauteur au lieu d'écraser la
  // barre : elle ne descend jamais sous quatre entrées (--k-lignes), et l'entrée active reste en vue.
  const lignes = groupes.reduce((n, g) => n + Math.min(g.items.length || g.attente || 0, 9), 0);
  const liste = useRef<HTMLDivElement>(null);
  const cleActive = groupes.flatMap((g) => g.items).find((i) => i.actif)?.href;
  useEffect(() => {
    const l = liste.current;
    const a = l?.querySelector<HTMLElement>("a.on");
    if (l && a && (a.offsetTop < l.scrollTop || a.offsetTop + a.offsetHeight > l.scrollTop + l.clientHeight)) l.scrollTop = a.offsetTop - l.clientHeight / 2;
  }, [cleActive]);
  return (
    <>
      <Link href={href} className={actif ? "on" : ""} aria-current={actif ? "page" : undefined} title={texte}>
        <Icone nom={icone} />
        <span>{texte}</span>
        {apres}
      </Link>
      {groupes.length ? (
        // Une ligne de plus par groupe pour son titre (« Serveurs ») : sans elle, la dernière entrée était rognée.
        <div ref={liste} className="gx-sl" style={{ "--k-lignes": Math.min(lignes + groupes.length, 10) } as React.CSSProperties}>
          {groupes.map((g) => (
            <div key={g.groupe} className="k-slg">
              <div className="gx-slg">{g.groupe}</div>
              {/* Clé par position : deux entrées d'un groupe peuvent mener à la même adresse (environnements). */}
              {g.items.slice(0, 9).map((i, n) => (
                <Link key={`${n}:${i.href}`} href={i.href} className={i.actif ? "on" : ""} aria-current={i.actif ? "true" : undefined}>
                  {i.etat !== undefined ? <Point etat={i.etat} /> : <i className="gx-tr" />}
                  <span>{i.nom}</span>
                  {i.logo ? <LogoPlateforme id={i.logo} taille={11} /> : null}
                </Link>
              ))}
              {!g.items.length && g.attente
                ? Array.from({ length: Math.min(g.attente, 9) }, (_, n) => (
                    <span key={`attente-${n}`} className="k-sl-at k-pouls" aria-hidden="true">
                      <i />
                    </span>
                  ))
                : null}
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

const THEMES: { id: Theme; texte: string; icone: string }[] = [
  { id: "sombre", texte: "Sombre", icone: "moon" },
  { id: "clair", texte: "De jour", icone: "sun" },
  { id: "systeme", texte: "Comme le système", icone: "sun-moon" },
];

function MenuCompte() {
  const { moi, deconnecter } = useSession();
  const { ouvert, setOuvert, ref } = useOuvert<HTMLSpanElement>();
  const [theme, choisir] = useTheme();
  return (
    <span ref={ref} className="k-compte">
      <button type="button" className="gx-org" aria-haspopup="menu" aria-expanded={ouvert} onClick={() => setOuvert((o) => !o)}>
        <span className="gx-av">{moi.nom.trim().charAt(0).toUpperCase()}</span>
        <b>{moi.nom}</b>
        <Icone nom="chevron-down" />
      </button>
      {ouvert ? (
        <span className="k-menu" role="menu">
          <header>
            <b>{moi.espace.slug}.kantama.app</b>
            <span>{moi.email}</span>
          </header>
          <span className="k-menu-g">Thème</span>
          {THEMES.map((t) => (
            <button key={t.id} type="button" role="menuitemradio" aria-checked={theme === t.id} onClick={() => choisir(t.id)}>
              <Icone nom={t.icone} />
              {t.texte}
              {theme === t.id ? <Icone nom="check" className="k-menu-ok" /> : null}
            </button>
          ))}
          <i className="k-menu-s" />
          <button type="button" role="menuitem" onClick={deconnecter}>
            <Icone nom="log-out" />
            Se déconnecter
          </button>
        </span>
      ) : null}
    </span>
  );
}

/** Cloche : les alertes ouvertes de l'espace, lues à l'ouverture. */
function Cloche() {
  const { alertes } = useSession();
  const { ouvert, setOuvert, ref } = useOuvert<HTMLSpanElement>();
  const [liste, setListe] = useState<AlerteVue[] | null>(null);
  useEffect(() => {
    if (ouvert) api.get<{ alertes: AlerteVue[] }>("/v1/alertes").then((r) => setListe(r.alertes.filter((a) => a.etat === "ouverte" || a.etat === "prise")), () => setListe([]));
  }, [ouvert]);
  const n = alertes?.ouvertes ?? 0;
  return (
    <span ref={ref} className="k-compte">
      <button type="button" className="gx-ic gx-cl" aria-label={`Alertes ouvertes : ${n}`} aria-haspopup="menu" aria-expanded={ouvert} onClick={() => setOuvert((o) => !o)}>
        <Icone nom="bell" />
        {n > 0 ? <b>{n}</b> : null}
      </button>
      {ouvert ? (
        <span className="k-menu k-pop" role="menu">
          <header>
            <b>Alertes</b>
            <span>{n ? `${n} ouverte${n > 1 ? "s" : ""}` : "Aucune alerte ouverte"}</span>
          </header>
          {liste === null ? <span className="k-pop-l t3">Lecture…</span> : null}
          {(liste ?? []).slice(0, 6).map((a) => (
            <Link key={a.id} className="k-pop-l" href="/alertes" onClick={() => setOuvert(false)}>
              <Point etat={a.etat === "prise" ? "alerte" : a.gravite} />
              <span>
                <b>{a.titre}</b>
                <small>
                  {a.etat === "prise" ? `prise en main${a.prise_par ? ` par ${a.prise_par}` : ""}` : "ouverte"} · {ilYA(a.ouverte_le)}
                </small>
              </span>
            </Link>
          ))}
          <Link className="k-pop-p" href="/alertes" onClick={() => setOuvert(false)}>
            Voir toutes les alertes
          </Link>
        </span>
      ) : null}
    </span>
  );
}

/** Aide : raccourcis et adresses utiles. */
function Aide({ onPalette }: { onPalette: () => void }) {
  const { moi } = useSession();
  const { ouvert, setOuvert, ref } = useOuvert<HTMLSpanElement>();
  return (
    <span ref={ref} className="k-compte">
      <button type="button" className="gx-ic" aria-label="Aide" aria-haspopup="menu" aria-expanded={ouvert} onClick={() => setOuvert((o) => !o)}>
        <Icone nom="circle-help" />
      </button>
      {ouvert ? (
        <span className="k-menu k-pop" role="menu">
          <header>
            <b>Aide</b>
            <span>Rien ne s&apos;exécute en production sans votre signature.</span>
          </header>
          <button type="button" role="menuitem" onClick={() => (setOuvert(false), onPalette())}>
            <Icone nom="search" />
            Palette de commandes
            <kbd className="k-kbd">Ctrl K</kbd>
          </button>
          <Link role="menuitem" className="k-pop-b" href={`/statut/${encodeURIComponent(moi.espace.slug)}`} target="_blank" onClick={() => setOuvert(false)}>
            <Icone nom="globe" />
            Page de statut publique
            <Icone nom="external-link" className="k-menu-ok" />
          </Link>
          <Link role="menuitem" className="k-pop-b" href="/activite" onClick={() => setOuvert(false)}>
            <Icone nom="shield-check" />
            Vérifier la chaîne du journal
          </Link>
        </span>
      ) : null}
    </span>
  );
}

/** Retours : un mot gardé dans le journal de l'espace (aucun service tiers). */
function Retours({ onFermer }: { onFermer: () => void }) {
  const [texte, setTexte] = useState("");
  const [etat, setEtat] = useState<"" | "envoi" | "ok" | string>("");
  async function envoyer() {
    setEtat("envoi");
    try {
      await api.post("/v1/retours", { texte });
      setEtat("ok");
    } catch (e) {
      setEtat(e instanceof Error ? e.message : "Envoi impossible.");
    }
  }
  return (
    <>
      <div className="vl" onClick={onFermer} />
      <div className="mo k-retours" role="dialog" aria-modal="true" aria-labelledby="k-retours-t" style={{ width: 480 }}>
        <div className="mo-h">
          <Icone nom="message-square" />
          <b id="k-retours-t">Envoyer un retour</b>
          <button type="button" className="dt-x" aria-label="Fermer" onClick={onFermer}>
            <Icone nom="x" />
          </button>
        </div>
        <div className="mo-c">
          {etat === "ok" ? (
            <p className="gc-p">Merci. Votre retour est gardé dans le journal de l&apos;espace, avec la date et votre nom.</p>
          ) : (
            <>
              <p className="gc-p">Ce qui manque, ce qui gêne, ce qui vous a surpris. Le texte est gardé dans le journal de l&apos;espace ; n&apos;y mettez aucun secret.</p>
              <textarea className="k-ta" rows={5} maxLength={2000} value={texte} onChange={(e) => setTexte(e.target.value)} aria-label="Votre retour" autoFocus />
              {etat && etat !== "envoi" ? <p className="k-err">{etat}</p> : null}
            </>
          )}
        </div>
        <div className="mo-f">
          <button type="button" className="bt sec" onClick={onFermer}>
            {etat === "ok" ? "Fermer" : "Annuler"}
          </button>
          {etat === "ok" ? null : (
            <button type="button" className="bt sec" disabled={!texte.trim() || etat === "envoi"} onClick={envoyer}>
              <Icone nom="send" />
              Envoyer
            </button>
          )}
        </div>
      </div>
    </>
  );
}

const JOUR = 86400;
/** Onglets du projet dont la page publie sa sous-liste (useSousMenu) ; clé de l'onglet d'après son adresse. Sur une
 *  autre page rangée sous l'onglet (Erreurs sous Observer…), rien n'est publié : la sous-liste est déjà complète. */
const PUBLIEES = new Set(["vue", "architecture", "observer", "journaux", "actions", "procedures", "deploiements", "variables", "derive", "sauvegardes", "reglages"]);
const cleOnglet = (href: string, base: string) => (href === base ? "vue" : href.slice(base.length + 1));

/** Planche : certains écrans posent leur contenu tel quel dans le panneau (cadre(…, brut=True)). */
const BrutCtx = createContext<(b: boolean) => void>(() => undefined);
export function useBrut(brut: boolean) {
  const poser = useContext(BrutCtx);
  // Avant la première peinture : le contenu ne s'affiche jamais d'abord dans le panneau encadré, puis à nu.
  useLayoutEffect(() => {
    poser(brut);
    return () => poser(false);
  }, [brut, poser]);
}

export function Cadre({ children }: { children: React.ReactNode }) {
  const chemin = usePathname();
  const params = useSearchParams();
  const tel = useTel();
  const { moi, projets, aSigner, alertes } = useSession();
  // Lot E : marque de l'espace (nom, logo) à la place de celle de Kantama, « propulsé par Kantama » en bas.
  const { marque } = useMarque();
  const nomMarque = marque?.nom ?? "kantama";
  const sousProjet = useSousMenuCourant();
  const projet = chemin.match(/^\/projets\/([^/]+)/)?.[1];
  const nomProjet = projet ? decodeURIComponent(projet) : null;
  const pj = nomProjet ? projets?.find((p) => p.nom === nomProjet) : undefined;
  const filtre = params.get("f") ?? "";
  const [palette, setPalette] = useState(false);
  const [retours, setRetours] = useState(false);
  const [reduit, setReduit] = useState(false);
  const [tiroir, setTiroir] = useState(false);
  const [brut, setBrut] = useState(false);
  const router = useRouter();

  // ?ordre=… : le tiroir de confiance s'ouvre par-dessus la page en cours (planche : C:relire sur la vue d'ensemble).
  const ordreId = params.get("ordre");
  const [ordreOuvert, setOrdreOuvert] = useState<OrdreVue | null>(null);
  const [ordreErreur, setOrdreErreur] = useState<string | null>(null);
  useEffect(() => {
    setOrdreErreur(null);
    if (!ordreId) {
      setOrdreOuvert(null);
      return;
    }
    api.get<OrdreVue>(`/v1/ordres/${encodeURIComponent(ordreId)}`).then(setOrdreOuvert, (e) => setOrdreErreur(e instanceof Error ? e.message : "Ordre introuvable."));
  }, [ordreId]);
  const fermerOrdre = useCallback(() => {
    const p = new URLSearchParams(params.toString());
    p.delete("ordre");
    const q = p.toString();
    router.replace(`${chemin}${q ? `?${q}` : ""}`, { scroll: false });
  }, [params, chemin, router]);

  // Back-office opérateur : le lien n'apparaît que si le central reconnaît ce compte comme opérateur (404 sinon).
  // Annonce de l'exploitant : affichée à tous en haut de la console tant qu'elle est réglée.
  const [operateur, setOperateur] = useState(false);
  const [annonce, setAnnonce] = useState<string | null>(null);
  // Changement de domaine principal : sur l'ancienne adresse, un bandeau mène à la page qui guide le déménagement.
  const [demenagement, setDemenagement] = useState<{ principal: string; url: string } | null>(null);
  const [bandeauFerme, setBandeauFerme] = useState(false);
  useEffect(() => {
    api.get<{ email: string }>("/v1/operateur/moi").then(() => setOperateur(true), () => setOperateur(false));
    api.get<{ annonce: string | null }>("/v1/plateforme/annonce").then((r) => setAnnonce(r.annonce), () => undefined);
    api
      .get<{ ancien: boolean; principal: string; url: string }>("/v1/domaine-principal/annonce")
      .then((r) => setDemenagement(r.ancien ? { principal: r.principal, url: r.url } : null), () => undefined);
  }, []);

  // Formules : avis de fin d'essai (ou de changement programmé), montré partout jusqu'à ce qu'il soit lu.
  const [avis, setAvis] = useState<FormuleVue["avis"]>(null);
  const lireFormule = useCallback(() => {
    api.get<FormuleVue>("/v1/formule").then((f) => setAvis(f.avis), () => undefined);
  }, []);
  useEffect(() => lireFormule(), [lireFormule]);
  useFlux((e) => {
    if (e.type.startsWith("formule.") || e.type.startsWith("facturation.")) lireFormule();
  });
  const lireAvis = useCallback(() => {
    setAvis(null);
    api.post("/v1/formule/avis/lu").catch(() => undefined);
  }, []);

  // Lot L : accès d'urgence en cours (bandeau rouge pendant sa durée) ou à revoir après coup.
  const [urgences, setUrgences] = useState<UrgencesVue | null>(null);
  const lireUrgences = useCallback(() => {
    api.get<UrgencesVue>("/v1/urgences").then(setUrgences, () => undefined);
  }, []);
  useEffect(() => lireUrgences(), [lireUrgences]);
  useFlux((e) => {
    if (e.type.startsWith("urgence.") || e.type === "ordre.recu_agent" || e.type === "ordre.execute" || e.type === "ordre.signe" || e.type === "ordre.retenu") lireUrgences();
  });
  useEffect(() => {
    // La fin d'une fenêtre d'urgence n'écrit rien au journal : relire à l'échéance la plus proche.
    const fins = (urgences?.en_cours ?? []).map((u) => u.fin * 1000 - Date.now()).filter((x) => x > 0);
    if (!fins.length) return;
    const i = setTimeout(lireUrgences, Math.min(...fins) + 1000);
    return () => clearTimeout(i);
  }, [urgences, lireUrgences]);
  const lienOrdre = (id: string) => {
    const p = new URLSearchParams(params.toString());
    p.set("ordre", id);
    return `${chemin}?${p.toString()}`;
  };

  // Sous-listes lues seulement quand leur section est ouverte.
  const section = chemin.startsWith("/a-signer") ? "signer" : chemin.startsWith("/agents") ? "agents" : chemin.startsWith("/appareils") ? "appareils" : chemin.startsWith("/sauvegardes") ? "sauvegardes" : "";
  const [ordres, setOrdres] = useState<OrdreVue[] | null>(null);
  const [agents, setAgents] = useState<AgentVue[] | null>(null);
  const [passkeys, setPasskeys] = useState<PasskeyVue[] | null>(null);
  const [bases, setBases] = useState<LigneSauvegardesEspace[] | null>(null);
  const lire = useCallback(() => {
    if (section === "signer") api.get<OrdreVue[]>("/v1/ordres").then(setOrdres, () => undefined);
    if (section === "agents") api.get<AgentVue[]>("/v1/agents").then(setAgents, () => undefined);
    if (section === "appareils" || tel) api.get<PasskeyVue[]>("/v1/passkeys").then(setPasskeys, () => undefined);
    if (section === "sauvegardes") api.get<SauvegardesEspace>("/v1/sauvegardes").then((s) => setBases(s.sauvegardes), () => undefined);
    if (tel) api.get<AgentVue[]>("/v1/agents").then(setAgents, () => undefined);
  }, [section, tel]);
  useEffect(() => lire(), [lire, chemin]);
  useFlux((e) => {
    if ((section === "signer" && e.type.startsWith("ordre.")) || (section === "agents" && e.type.startsWith("agent.")) || (section === "appareils" && e.type.startsWith("passkey."))) lire();
  });

  useEffect(() => {
    try {
      const r = localStorage.getItem("kantama.menu") === "reduit";
      setReduit(r);
      document.documentElement.classList.toggle("k-menu-reduit", r);
    } catch {
      /* sans stockage : menu déplié */
    }
  }, []);
  function basculerMenu() {
    setReduit((r) => {
      try {
        localStorage.setItem("kantama.menu", r ? "deplie" : "reduit");
      } catch {
        /* sans stockage */
      }
      document.documentElement.classList.toggle("k-menu-reduit", !r);
      return !r;
    });
  }

  // Ctrl K / ⌘ K : la palette, partout dans la console.
  useEffect(() => {
    const f = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => !p);
      }
    };
    const ouvrir = () => setPalette(true);
    document.addEventListener("keydown", f);
    window.addEventListener("kantama:palette", ouvrir);
    return () => {
      document.removeEventListener("keydown", f);
      window.removeEventListener("kantama:palette", ouvrir);
    };
  }, []);
  useEffect(() => setTiroir(false), [chemin]);

  const t = Date.now() / 1000;
  const compteSigner = aSigner.length ? (
    <span className="gx-c bleu">
      <Enclos part={0.77} taille={12} />
      {aSigner.length}
    </span>
  ) : null;
  // Badge rouge = alertes ouvertes (ni prises en main, ni en sommeil), comme dans la planche.
  const compteAlertes = alertes && alertes.ouvertes > 0 ? <span className="gx-c rouge">{alertes.ouvertes}</span> : null;

  const jour = (o: OrdreVue) => t - o.cree_le < JOUR;
  const sousSigner: Sous[] = [
    {
      groupe: "Filtres",
      items: [
        { nom: `En attente · ${aSigner.length}`, href: "/a-signer", actif: filtre === "" },
        { nom: `Signés aujourd'hui · ${(ordres ?? []).filter((o) => jour(o) && ["waiting", "sent", "accepted", "succeeded", "failed", "scheduled", "cancelled"].includes(o.statut)).length}`, href: "/a-signer?f=signes", actif: filtre === "signes" },
        { nom: `Refusés · ${(ordres ?? []).filter((o) => jour(o) && (o.statut === "refused" || o.statut === "abandoned")).length}`, href: "/a-signer?f=refuses", actif: filtre === "refuses" },
        { nom: `Expirés · ${(ordres ?? []).filter((o) => jour(o) && (o.statut === "expired" || (o.statut === "draft" && o.expire_le <= t))).length}`, href: "/a-signer?f=expires", actif: filtre === "expires" },
        // Lot J : ordres planifiés gardés par les agents (calendrier, compte à rebours, annulation).
        { nom: `Planifiés · ${(ordres ?? []).filter((o) => o.planifie && ["draft", "waiting", "sent", "scheduled"].includes(o.statut) && o.planifie.fin > t).length}`, href: "/planifies", actif: false },
      ],
    },
  ];
  const sousActivite: Sous[] = [
    {
      groupe: "Filtres",
      items: [
        { nom: "Tout", href: "/activite", actif: filtre === "" },
        { nom: "Ordres", href: "/activite?f=ordres", actif: filtre === "ordres" },
        { nom: "Déploiements", href: "/activite?f=deploiements", actif: filtre === "deploiements" },
        { nom: "Alertes", href: "/activite?f=alertes", actif: filtre === "alertes" },
        { nom: "Appareils", href: "/activite?f=appareils", actif: filtre === "appareils" },
        { nom: "Agents", href: "/activite?f=agents", actif: filtre === "agents" },
      ],
    },
  ];
  const sousAlertes: Sous[] = [
    {
      groupe: "État",
      items: [
        { nom: `Ouvertes · ${alertes?.ouvertes ?? 0}`, href: "/alertes", actif: chemin === "/alertes" && filtre === "" },
        { nom: `Prises en main · ${alertes?.prises ?? 0}`, href: "/alertes?f=prises", actif: filtre === "prises" },
        { nom: `En sommeil · ${alertes?.sommeil ?? 0}`, href: "/alertes?f=sommeil", actif: filtre === "sommeil" },
        { nom: "Résolues", href: "/alertes?f=resolues", actif: filtre === "resolues" },
      ],
    },
    {
      groupe: "Réglages",
      items: [
        { nom: "Entretiens planifiés", href: "/alertes/entretiens", actif: chemin === "/alertes/entretiens" },
        { nom: "Mes notifications", href: "/alertes/notifications", actif: chemin === "/alertes/notifications" },
        { nom: "Webhook et page de statut", href: "/alertes/reglages", actif: chemin === "/alertes/reglages" },
      ],
    },
  ];
  const agentSel = params.get("agent") ?? "";
  const sousAgents: Sous[] = [
    {
      groupe: "Serveurs",
      attente: agents ? 0 : 1,
      items: (agents ?? [])
        .filter((a) => a.statut === "approved")
        // Plusieurs agents sur un même serveur (un par projet) : le projet les distingue, le serveur suit.
        .map((a) => ({ nom: a.projet ? `${a.projet} · ${a.hote}` : a.hote, href: `/agents?agent=${encodeURIComponent(a.id)}`, etat: (a.connecte && !a.muet ? "ok" : a.muet ? "panne" : "alerte") as Etat, logo: "serveur", actif: agentSel === a.id })),
    },
  ];
  const pkSel = params.get("passkey") ?? "";
  const sousAppareils: Sous[] = [
    { groupe: "Passkeys", attente: passkeys ? 0 : 1, items: (passkeys ?? []).map((p) => ({ nom: p.libelle, href: `/appareils?passkey=${encodeURIComponent(p.id)}`, etat: "ok" as Etat, actif: pkSel === p.id })) },
    { groupe: "Secours", items: [{ nom: "Codes de secours", href: "/appareils#codes", actif: false }] },
  ];
  const baseSel = params.get("b") ?? "";
  const ligneBase = (b: LigneSauvegardesEspace) => {
    const cle = `${b.projet}/${b.nom}`;
    const e: Etat = b.derniere_erreur && (!b.derniere || b.derniere_erreur.at > b.derniere.at) ? "panne" : b.dernier_essai?.status === "succeeded" ? "ok" : "alerte";
    return { nom: `${b.nom} · ${b.projet}`, href: `/sauvegardes?b=${encodeURIComponent(cle)}`, etat: e, actif: baseSel === cle };
  };
  const sousSauvegardes: Sous[] = [
    { groupe: "Bases", attente: bases ? 0 : 1, items: (bases ?? []).filter((b) => b.kind === "postgres").map(ligneBase) },
    { groupe: "Fichiers", items: (bases ?? []).filter((b) => b.kind === "files").map(ligneBase) },
  ];

  const nbProjets = projets?.length ?? 0;
  const bas = (
    <div className="gx-nb">
      <Propulse marque={marque} />
      <a href="#retours" onClick={(e) => (e.preventDefault(), setRetours(true))} title="Retours">
        <Icone nom="message-square" />
        <span>Retours</span>
      </a>
      <a href="#menu" onClick={(e) => (e.preventDefault(), basculerMenu())} aria-pressed={reduit} title={reduit ? "Déplier le menu" : "Réduire le menu"}>
        <Icone nom={reduit ? "panel-left-open" : "panel-left-close"} />
        <span>{reduit ? "Déplier le menu" : "Réduire le menu"}</span>
      </a>
    </div>
  );

  // Onglets du projet ouvert : la barre de l'ordinateur et le tiroir du téléphone lisent la même liste.
  // Partie B (écrans fidèles) : les entrées de la planche ; la sous-liste de l'entrée active est publiée par sa
  // page (useSousMenu). Tâches, erreurs, coûts et activité restent dans le menu du projet, rangés sous l'entrée
  // dont ils relèvent, qui reste active sur leur page.
  const base = nomProjet ? `/projets/${encodeURIComponent(nomProjet)}` : "";
  const sur = (s: string) => chemin.startsWith(`${base}/${s}`);
  const sous = (cle: string, ...statiques: Sous[]): Sous[] => [
    ...(sousProjet?.cle === cle ? sousProjet.groupes.map((g) => (sousProjet.pret || g.items.length ? g : { ...g, attente: g.attente ?? 1 })) : []),
    ...statiques,
  ];
  const onglets: { href: string; icone: string; texte: string; actif: boolean; sous: Sous[]; pret?: boolean }[] = nomProjet
    ? [
        { href: base, icone: "layout-dashboard", texte: "Vue du projet", actif: chemin === base || sur("activite") || sur("couts"),
          sous: sous("vue", { groupe: "Suivi", items: [{ nom: "Activité", href: `${base}/activite`, actif: sur("activite") }, { nom: "Coûts", href: `${base}/couts`, actif: sur("couts") }, { nom: "Plateformes", href: `${base}#plateformes` }] }) },
        { href: `${base}/architecture`, icone: "network", texte: "Architecture", actif: sur("architecture"), sous: sous("architecture") },
        { href: `${base}/observer`, icone: "chart-line", texte: "Observer", actif: sur("observer") || sur("erreurs"),
          sous: sous("observer", { groupe: "Erreurs", items: [{ nom: "Erreurs signalées", href: `${base}/erreurs`, actif: sur("erreurs") }] }) },
        { href: `${base}/journaux`, icone: "scroll-text", texte: "Journaux", actif: sur("journaux"), sous: sous("journaux") },
        // Lot N1 : le serveur lui-même (processeur, mémoire, disques, réseau), pas seulement ses conteneurs.
        { href: `${base}/serveur`, icone: "server", texte: "Serveur", actif: sur("serveur"), sous: sous("serveur") },
        // Lot N11 : tableaux enregistrés (séries déjà gardées par le central).
        { href: `${base}/tableaux`, icone: "layout-dashboard", texte: "Tableaux", actif: sur("tableaux"), sous: sous("tableaux") },
        // Lot N10 : enregistrements DNS attendus, résolus par l'agent depuis le serveur.
        { href: `${base}/dns`, icone: "globe", texte: "DNS", actif: sur("dns"), sous: sous("dns") },
        // §67 : sondes extérieures, interrogées par le central depuis Internet (ce que voient les visiteurs).
        { href: `${base}/exterieur`, icone: "radio-tower", texte: "Vu d'Internet", actif: sur("exterieur"), sous: sous("exterieur") },
        // Lot N2 : la pile de suivi existante (Prometheus, Loki, GlitchTip, Uptime Kuma, Umami), lue par l'agent.
        { href: `${base}/suivi`, icone: "activity", texte: "Suivi", actif: sur("suivi"), sous: sous("suivi") },
        { href: `${base}/actions`, icone: "zap", texte: "Actions", actif: sur("actions"), sous: sous("actions") },
        // Lot N3 : interrupteurs signés (maintenance, coupure d'une fonction), état lu par l'agent.
        { href: `${base}/interrupteurs`, icone: "power", texte: "Interrupteurs", actif: sur("interrupteurs"), sous: sous("interrupteurs") },
        // Lot N8 : fichiers de configuration lus (masqués) par l'agent, modifiés par ordre signé, testés avant d'être gardés.
        { href: `${base}/fichiers`, icone: "file-code", texte: "Fichiers", actif: sur("fichiers"), sous: sous("fichiers") },
        { href: `${base}/procedures`, icone: "workflow", texte: "Procédures", actif: sur("procedures"), sous: sous("procedures") },
        { href: `${base}/deploiements`, icone: "rocket", texte: "Déploiements", actif: sur("deploiements"), sous: sous("deploiements") },
        { href: `${base}/variables`, icone: "braces", texte: "Variables", actif: sur("variables"), sous: sous("variables") },
        // Lot N6 : base de données en lecture seule, garantie par l'agent.
        { href: `${base}/bases`, icone: "database", texte: "Base de données", actif: sur("bases"), sous: sous("bases") },
        { href: `${base}/derive`, icone: "git-compare", texte: "Dérive", actif: sur("derive"), sous: sous("derive") },
        // SecureCode : failles des images, secrets et configurations du code, analysés par l'agent (lecture seule).
        { href: `${base}/securite`, icone: "shield-alert", texte: "Sécurité du code", actif: sur("securite"), sous: sous("securite") },
        { href: `${base}/sauvegardes`, icone: "archive", texte: "Sauvegardes", actif: sur("sauvegardes"),
          sous: sous("sauvegardes", { groupe: "Planifié", items: [{ nom: "Tâches planifiées", href: `${base}/taches`, actif: sur("taches") }] }) },
        // Entrée à part entière : rangée seulement sous Sauvegardes, elle restait introuvable.
        { href: `${base}/taches`, icone: "calendar-clock", texte: "Tâches planifiées", actif: sur("taches"), sous: sous("taches") },
        { href: `${base}/reglages`, icone: "settings", texte: "Réglages", actif: sur("reglages"), sous: sous("reglages") },
      ]
    : [];

  let nav: React.ReactNode;
  if (nomProjet) {
    nav = (
      <>
        <Link href="/" className="gx-ret" title="Tous les projets">
          <Icone nom="arrow-left" />
          <span>Tous les projets</span>
        </Link>
        <div className="gx-g">Projet</div>
        {onglets.map((o) => (
          <Lien key={o.href} {...o} pret={decodeURIComponent(chemin) === decodeURIComponent(o.href) && PUBLIEES.has(cleOnglet(o.href, base)) ? sousProjet?.cle === cleOnglet(o.href, base) && sousProjet.pret : true} />
        ))}
        <div className="gx-g">Espace</div>
        <Lien href="/a-signer" icone="pen-line" texte="À signer" actif={false} apres={compteSigner} />
        <Lien href="/alertes" icone="bell" texte="Alertes" actif={false} apres={compteAlertes} />
        {bas}
      </>
    );
  } else {
    nav = (
      <>
        <div className="gx-g">Espace</div>
        <Lien href="/" icone="layout-dashboard" texte="Vue d'ensemble" actif={chemin === "/"} />
        <Lien href="/a-signer" icone="pen-line" texte="À signer" actif={chemin.startsWith("/a-signer")} apres={compteSigner} sous={sousSigner} />
        <Lien href="/planifies" icone="calendar-clock" texte="Planifiés" actif={chemin.startsWith("/planifies")} />
        <Lien href="/activite" icone="activity" texte="Activité" actif={chemin.startsWith("/activite")} sous={sousActivite} />
        <Lien href="/alertes" icone="bell" texte="Alertes" actif={chemin.startsWith("/alertes")} apres={compteAlertes} sous={sousAlertes} />
        <Lien href="/agents" icone="server" texte="Agents" actif={chemin.startsWith("/agents")} sous={sousAgents} />
        <Lien href="/appareils" icone="key-round" texte="Appareils" actif={chemin.startsWith("/appareils")} sous={sousAppareils} />
        {/* Pendant un changement de domaine principal seulement (annonce « ancien » ou page ouverte). */}
        {demenagement || chemin.startsWith("/domaine-principal") ? (
          <Lien href="/domaine-principal" icone="globe" texte="Changement de domaine" actif={chemin.startsWith("/domaine-principal")} />
        ) : null}
        <Lien href="/membres" icone="users" texte="Membres" actif={chemin.startsWith("/membres")} />
        <Lien href="/revue-acces" icone="badge-check" texte="Revue des accès" actif={chemin.startsWith("/revue-acces")} />
        <Lien href="/politiques" icone="shield-check" texte="Politiques" actif={chemin.startsWith("/politiques")} />
        <Lien href="/conformite" icone="clipboard-check" texte="Conformité" actif={chemin.startsWith("/conformite")} />
        <Lien href="/sauvegardes" icone="archive" texte="Sauvegardes" actif={chemin.startsWith("/sauvegardes")} sous={sousSauvegardes} />
        <Lien href="/couts" icone="wallet" texte="Coûts" actif={chemin.startsWith("/couts")} />
        <Lien href="/assistants" icone="bot" texte="Assistants (MCP)" actif={chemin.startsWith("/assistants")} />
        <Lien href="/formule" icone="credit-card" texte="Formule" actif={chemin.startsWith("/formule")} />
        <Lien href="/domaine" icone="globe" texte="Domaine et marque" actif={chemin.startsWith("/domaine")} />
        <Lien href="/authentification-unique" icone="building-2" texte="Authentification unique" actif={chemin.startsWith("/authentification-unique")} />
        <Lien href="/provisionnement" icone="user-cog" texte="Provisionnement (SCIM)" actif={chemin.startsWith("/provisionnement")} />
        {operateur ? (
          <>
            <div className="gx-g">Plateforme</div>
            <Lien href="/operateur" icone="shield-alert" texte="Opérateur" actif={chemin.startsWith("/operateur")} />
          </>
        ) : null}
        <div className="gx-g">Projets</div>
        {projets === null ? <span className="gx-pj k-pouls" /> : null}
        {projets?.map((p) => (
          <Link key={p.nom} href={`/projets/${encodeURIComponent(p.nom)}`} className="gx-pj" title={p.nom}>
            <Point etat={etatProjet(p)} />
            <span>{p.nom}</span>
            <LogoPlateforme id="serveur" taille={12} />
          </Link>
        ))}
        {projets && projets.length === 0 ? (
          <Link href="/agents" className="gx-pj" title="Ajouter un serveur">
            <Icone nom="plus" />
            <span>Ajouter un serveur</span>
          </Link>
        ) : null}
        {bas}
      </>
    );
  }

  const enCoursUrgence = urgences?.en_cours[0];
  const surcouches = (
    <>
      {/* Le bandeau ne doit jamais couvrir les boutons de signature : absent sur la page du changement de domaine, et
          fermable ailleurs (le lien reste dans le menu pendant la transition). */}
      {demenagement && !bandeauFerme && !chemin.startsWith("/domaine-principal") ? (
        <div className="k-toast k-avis" role="status" data-bandeau-demenagement>
          <Icone nom="info" />
          <span>
            Kantama déménage sur <b>{demenagement.principal}</b> : ajoutez-y vos passkeys et faites accepter cette adresse à vos agents.{" "}
            <Link href="/domaine-principal">Changement de domaine</Link>
          </span>
          <button type="button" className="k-toast-x" aria-label="Fermer ce bandeau" onClick={() => setBandeauFerme(true)}>
            <Icone nom="x" />
          </button>
        </div>
      ) : null}
      {annonce ? (
        <div className="k-toast k-avis" role="status" data-bandeau-annonce>
          <Icone nom="info" />
          <span>{annonce}</span>
        </div>
      ) : null}
      {enCoursUrgence ? (
        <div className="k-toast k-avis k-urgence" role="status" data-bandeau-urgence>
          <Icone nom="shield-alert" />
          <span>
            <b>Accès d&apos;urgence en cours</b> · {enCoursUrgence.projet} ({enCoursUrgence.env}) : « {enCoursUrgence.justification} ».
            {urgences && urgences.en_cours.length > 1 ? ` ${urgences.en_cours.length} ordres d'urgence en cours.` : ""}{" "}
            <Link href={lienOrdre(enCoursUrgence.id)}>Relire l&apos;ordre</Link>
          </span>
        </div>
      ) : urgences?.a_revoir.length ? (
        <div className="k-toast k-avis k-urgence relire" role="status" data-bandeau-urgence-revoir>
          <Icone nom="shield-alert" />
          <span>
            {urgences.a_revoir.length === 1 ? "Un accès d'urgence attend" : `${urgences.a_revoir.length} accès d'urgence attendent`} sa revue après coup.{" "}
            <Link href={lienOrdre(urgences.a_revoir[0].id)}>Relire et commenter</Link>
          </span>
        </div>
      ) : null}
      {moi.resiliation ? (
        <div className="k-toast k-avis k-resil" role="status" data-bandeau-resiliation>
          <Icone nom="lock" />
          <span>
            <b>Espace résilié</b>, lecture seule jusqu&apos;au{" "}
            {new Date(moi.resiliation.lecture_jusqua * 1000).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" })}. Les agents refusent tout
            ordre. <Link href="/activite">Exporter l&apos;Activité</Link> · <Link href="/formule#resiliation">Rouvrir</Link>
          </span>
        </div>
      ) : (moi.connexion === "sso" || moi.sso?.desactive_formule) && moi.passkeys && moi.passkeys.approuvees === 0 && !chemin.startsWith("/appareils") ? (
        // Lot F (§44) : entré par le fournisseur d'identité, sans passkey approuvée : il voit, il ne signe rien.
        <div className="k-toast k-avis" role="status" data-bandeau-sso>
          <Icone nom="key-round" />
          <span>
            {moi.sso?.desactive_formule
              ? "La formule de l'espace ne comprend plus le SSO : ajoutez une passkey pour continuer à vous connecter."
              : `Connecté par ${moi.sso?.nom ?? "le fournisseur d'identité"} : seule une passkey signe.`}{" "}
            {moi.passkeys.en_attente ? "Votre appareil attend l'approbation d'un gestionnaire." : <Link href="/appareils?ajout=1">Ajouter une passkey</Link>}
          </span>
        </div>
      ) : avis && !chemin.startsWith("/formule") ? (
        <div className="k-toast k-avis" role="status">
          <Icone nom="info" />
          <span>
            {avis.genre === "essai_termine"
              ? "L'essai Équipe est terminé : l'espace est revenu à Solo."
              : avis.genre === "impaye"
                ? `Facture ${avis.facture ?? ""} à régler : l'espace garde Équipe jusqu'au ${new Date((avis.jusqua ?? 0) * 1000).toLocaleDateString("fr-FR", { day: "numeric", month: "long" })}.`
                : avis.genre === "impaye_solo"
                  ? "Facture non réglée : l'espace est revenu à Solo."
                  : "La formule de l'espace a changé."}{" "}
            Rien n&apos;est supprimé ni bloqué.{" "}
            <Link href="/formule">Voir la formule</Link>
          </span>
          <button type="button" className="dt-x" aria-label="J'ai lu" onClick={lireAvis}>
            <Icone nom="x" />
          </button>
        </div>
      ) : null}
      {palette ? <Palette onFermer={() => setPalette(false)} /> : null}
      {retours ? <Retours onFermer={() => setRetours(false)} /> : null}
      {ordreOuvert && ordreOuvert.id === ordreId ? <TiroirOrdre key={ordreOuvert.id} ordre={ordreOuvert} onFermer={fermerOrdre} onChange={setOrdreOuvert} /> : null}
      {ordreErreur ? (
        <div className="k-toast k-err" role="alert">
          <Icone nom="alert-triangle" />
          {ordreErreur}
          <button type="button" className="dt-x" aria-label="Fermer" onClick={fermerOrdre}>
            <Icone nom="x" />
          </button>
        </div>
      ) : null}
    </>
  );

  if (tel) {
    const titres: Record<string, string> = { "/": "Production", "/a-signer": "À signer", "/activite": "Activité", "/alertes": "Alertes", "/agents": "Agents", "/appareils": "Appareils",
      "/sauvegardes": "Sauvegardes", "/couts": "Coûts", "/assistants": "Assistants (MCP)", "/planifies": "Planifiés" };
    const titre = nomProjet ?? titres[chemin] ?? "";
    const cetAppareil = passkeys?.find((p) => p.cet_appareil);
    const actifs = (agents ?? []).filter((a) => a.statut === "approved").length;
    return (
      <div className="ec ct-tel k-tel">
        <header className="cth">
          <button type="button" className="k-nu" aria-label="Ouvrir la navigation" aria-expanded={tiroir} onClick={() => setTiroir(true)}>
            <Icone nom="menu" />
          </button>
          <Link href="/" className="cth-m" aria-label={`${marque?.nom ?? "Kantama"}, vue d'ensemble`}>
            <LogoMarque marque={marque} />
          </Link>
          <button type="button" className="cth-f k-nu" onClick={() => setPalette(true)} aria-label="Changer de projet">
            {nomProjet ? `${nomProjet} · ${pj?.environnements[0] ?? ""}` : `${moi.nom} · ${nbProjets} projet${nbProjets > 1 ? "s" : ""}`}
            <Icone nom="chevrons-up-down" />
          </button>
          {aSigner.length ? (
            <Link href="/a-signer" className="cth-s" aria-label={`${aSigner.length} ordre(s) à signer`}>
              <Enclos part={0.77} taille={14} />
              {aSigner.length}
            </Link>
          ) : null}
        </header>
        {titre ? (
          <div className="cth-t">
            <h1>{titre}</h1>
          </div>
        ) : null}
        <BrutCtx.Provider value={setBrut}>
          {/* T:projet-vue : la vue du projet a sa mise en page téléphone (les autres pages du projet gardent la leur). */}
          <div className="ctt">{nomProjet && chemin === `/projets/${projet}` ? <VueProjetTel nom={nomProjet} /> : children}</div>
        </BrutCtx.Provider>
        {tiroir ? (
          <>
            <div className="vl" onClick={() => setTiroir(false)} />
            <aside className="gc-tn" aria-label="Navigation de la console">
              <div className="gc-tn-h">
                <span className="gc-tn-m">
                  <LogoMarque marque={marque} />
                </span>
                <b>{nomMarque}</b>
                <button type="button" className="k-nu" aria-label="Fermer la navigation" onClick={() => setTiroir(false)}>
                  <Icone nom="x" />
                </button>
              </div>
              <button type="button" className="sl" onClick={() => (setTiroir(false), setPalette(true))}>
                <Icone nom="layers" />
                <span>
                  <small>Espace</small>
                  {moi.nom} · {nbProjets} projet{nbProjets > 1 ? "s" : ""}
                </span>
                <Icone nom="chevrons-up-down" />
              </button>
              <nav>
                <Link href="/a-signer" className={chemin.startsWith("/a-signer") ? "on" : ""}>
                  <Icone nom="pen-line" />
                  <span>À signer</span>
                  {aSigner.length ? (
                    <em>
                      <Enclos part={0.77} taille={12} />
                      {aSigner.length}
                    </em>
                  ) : null}
                </Link>
                <Link href="/" className={chemin === "/" ? "on" : ""}>
                  <Icone nom="house" />
                  <span>Production</span>
                </Link>
                <Link href="/activite" className={chemin.startsWith("/activite") ? "on" : ""}>
                  <Icone nom="activity" />
                  <span>Activité</span>
                </Link>
                <Link href="/alertes" className={chemin.startsWith("/alertes") ? "on" : ""}>
                  <Icone nom="bell" />
                  <span>Alertes</span>
                  {alertes?.ouvertes ? <em className="r">{alertes.ouvertes}</em> : null}
                </Link>
                <div className="mu-g">Projets</div>
                {(projets ?? []).map((p) => (
                  <Link key={p.nom} href={`/projets/${encodeURIComponent(p.nom)}`} className={`pj${nomProjet === p.nom ? " on" : ""}`}>
                    <Point etat={etatProjet(p)} />
                    <span>{p.nom}</span>
                    <LogoPlateforme id="serveur" taille={12} />
                  </Link>
                ))}
                {/* Dans un projet : ses onglets, comme dans la barre de l'ordinateur (sans quoi le téléphone ne
                    pouvait pas passer d'un onglet à l'autre). */}
                {nomProjet ? (
                  <>
                    <div className="mu-g">{nomProjet}</div>
                    {onglets.map((o) => (
                      <Link key={o.href} href={o.href} className={o.actif ? "on" : ""} aria-current={o.actif ? "page" : undefined}>
                        <Icone nom={o.icone} />
                        <span>{o.texte}</span>
                      </Link>
                    ))}
                  </>
                ) : null}
                <div className="mu-g">Sécurité</div>
                <Link href="/agents" className={chemin.startsWith("/agents") ? "on" : ""}>
                  <Icone nom="server" />
                  <span>Agents</span>
                  <em className="n">{agents ? actifs : ""}</em>
                </Link>
                <Link href="/appareils" className={chemin.startsWith("/appareils") ? "on" : ""}>
                  <Icone nom="key-round" />
                  <span>Appareils</span>
                  <em className="n">{passkeys ? passkeys.length : ""}</em>
                </Link>
                <Link href="/membres" className={chemin.startsWith("/membres") ? "on" : ""}>
                  <Icone nom="users" />
                  <span>Membres</span>
                </Link>
                <Link href="/revue-acces" className={chemin.startsWith("/revue-acces") ? "on" : ""}>
                  <Icone nom="badge-check" />
                  <span>Revue des accès</span>
                </Link>
                <Link href="/politiques" className={chemin.startsWith("/politiques") ? "on" : ""}>
                  <Icone nom="shield-check" />
                  <span>Politiques</span>
                </Link>
                <Link href="/planifies" className={chemin.startsWith("/planifies") ? "on" : ""}>
                  <Icone nom="calendar-clock" />
                  <span>Planifiés</span>
                </Link>
                <Link href="/formule" className={chemin.startsWith("/formule") ? "on" : ""}>
                  <Icone nom="credit-card" />
                  <span>Formule</span>
                </Link>
                <Link href="/domaine" className={chemin.startsWith("/domaine") ? "on" : ""}>
                  <Icone nom="globe" />
                  <span>Domaine et marque</span>
                </Link>
                <Link href="/authentification-unique" className={chemin.startsWith("/authentification-unique") ? "on" : ""}>
                  <Icone nom="building-2" />
                  <span>Authentification unique</span>
                </Link>
                <Link href="/provisionnement" className={chemin.startsWith("/provisionnement") ? "on" : ""}>
                  <Icone nom="user-cog" />
                  <span>Provisionnement (SCIM)</span>
                </Link>
              </nav>
              <Propulse marque={marque} />
              <div className="gc-tn-b">
                <span className="av">
                  {moi.nom
                    .split(/\s+/)
                    .map((x) => x.charAt(0))
                    .join("")
                    .replace(/[^A-Za-zÀ-ÿ]/g, "")
                    .slice(0, 2)
                    .toUpperCase()}
                </span>
                <div>
                  <b>{moi.nom}</b>
                  <small>{cetAppareil?.libelle ?? moi.email}</small>
                </div>
              </div>
            </aside>
          </>
        ) : null}
        {surcouches}
      </div>
    );
  }

  return (
    <div className={`gx app${reduit ? " k-reduit" : ""}`}>
      <header className="gx-h br7">
        <Link href="/" className="gx-lg" aria-label={`${marque?.nom ?? "Kantama"}, vue d'ensemble`}>
          <LogoMarque marque={marque} />
          <b data-nom-marque>{nomMarque}</b>
        </Link>
        {nomProjet ? (
          <span className="gx-fs">
            <b>{nomProjet}</b>
            {pj ? <span className="of">{pj.environnements.join(" · ")}</span> : null}
          </span>
        ) : null}
        <button type="button" className="gx-sr" onClick={() => setPalette(true)} aria-keyshortcuts="Control+K" aria-label="Rechercher (Ctrl K)">
          <Icone nom="search" />
          <span>Rechercher…</span>
          <kbd>Ctrl K</kbd>
        </button>
        <span className="gx-hd">
          <a href="#retours" onClick={(e) => (e.preventDefault(), setRetours(true))}>
            Retours
          </a>
          <Aide onPalette={() => setPalette(true)} />
          <Cloche />
          <MenuCompte />
        </span>
      </header>
      <nav className="gx-n" aria-label="Navigation de la console">
        {nav}
      </nav>
      <main className="gx-m">
        <BrutCtx.Provider value={setBrut}>
          <div className={brut ? "gx-pn" : "gx-pn gx-pc"}>
            <div className={brut ? "k-brut" : "ct gx-ct"}>{children}</div>
          </div>
        </BrutCtx.Provider>
      </main>
      {surcouches}
    </div>
  );
}
