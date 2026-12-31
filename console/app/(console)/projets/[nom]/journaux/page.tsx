"use client";
// Journaux en direct (planche v8 : C:projet-observer, aussi de jour). Explorateur à la Supabase/Grafana :
// l'agent lit `docker logs` de SES conteneurs À LA DEMANDE, masque les secrets avant l'envoi, filtre (niveau,
// texte) et compte le volume ; le central relaie sans rien garder. Détail JSON avec les valeurs masquées.

import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icone } from "@/components/Icone";
import { Enclos } from "@/components/marque";
import { Periode, useMinuterie } from "@/components/projet/Graphes";
import { useSousMenu } from "@/components/projet/SousMenu";
import { api, type Declaration, ErreurApi, type ProjetVue } from "@/lib/api";
import { type Journaux, type LigneJournal, type Mesures, nombre, reperes } from "@/lib/observation";
import "../projet.css";

// Balises du détail JSON de la planche (.js k / v / n / m) : clé, valeur, nombre, valeur masquée.
declare module "react" {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      k: React.HTMLAttributes<HTMLElement>;
      v: React.HTMLAttributes<HTMLElement>;
      n: React.HTMLAttributes<HTMLElement>;
      m: React.HTMLAttributes<HTMLElement>;
    }
  }
}

const NIVEAUX = ["", "info", "warn", "error"] as const;
const MASQUE = "••••";

const horodatage = (ms: number) => {
  const d = new Date(ms);
  return `${d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}.${String(d.getMilliseconds()).padStart(3, "0")}`;
};
/** Le message d'une ligne : champ « message » d'un JSON, ou le texte sans son niveau en tête. */
function message(texte: string): string {
  try {
    const o = JSON.parse(texte);
    const m = o && typeof o === "object" ? o.message ?? o.msg ?? o.event : null;
    if (typeof m === "string") return m;
  } catch {
    /* texte libre */
  }
  return texte.replace(/^\s*\[?(DEBUG|INFO|NOTICE|WARN(ING)?|ERROR|ERR|CRITICAL|FATAL)\]?[:\s]+/, "");
}
const duree = (ms?: number) => (ms === undefined ? "" : ms >= 10000 ? `${nombre(ms / 1000, 1)} s` : `${nombre(ms, 0)} ms`);

/** Texte où « •••• » (valeur masquée par l'agent) est mis en évidence. */
function Masque({ texte }: { texte: string }) {
  const morceaux = texte.split(MASQUE);
  return (
    <>
      {morceaux.map((m, i) => (
        <span key={i}>
          {m}
          {i < morceaux.length - 1 ? <m title="masqué par l'agent avant de quitter le serveur">{MASQUE}</m> : null}
        </span>
      ))}
    </>
  );
}

function Json({ texte }: { texte: string }) {
  let objet: Record<string, unknown> | null = null;
  try {
    const o = JSON.parse(texte);
    if (o && typeof o === "object" && !Array.isArray(o)) objet = o;
  } catch {
    objet = null;
  }
  if (!objet) {
    return (
      <pre className="js">
        <Masque texte={texte} />
      </pre>
    );
  }
  const cles = Object.keys(objet);
  return (
    <pre className="js">
      {"{\n"}
      {cles.map((k, i) => {
        const v = objet![k];
        return (
          <span key={k}>
            {"  "}
            <k>&quot;{k}&quot;</k>:{" "}
            {typeof v === "number" ? <n>{v}</n> : <v><Masque texte={JSON.stringify(v)} /></v>}
            {i < cles.length - 1 ? ",\n" : "\n"}
          </span>
        );
      })}
      {"}"}
    </pre>
  );
}

/** Une valeur de la ligne qui correspond au motif d'un paramètre déclaré (ex. PAY-1038) : action préparable. */
function preparable(ligne: string, actions: Declaration[]): { decl: Declaration; param: string; valeur: string } | null {
  for (const d of actions) {
    if (d.id.startsWith("core.")) continue;
    for (const p of d.params) {
      if (p.type !== "string" || !p.pattern) continue;
      try {
        const m = ligne.match(new RegExp(`(?:^|[^A-Za-z0-9_-])(${p.pattern})(?![A-Za-z0-9_-])`));
        if (m && d.params.filter((x) => x.required).length === 1) return { decl: d, param: p.name, valeur: m[1] };
      } catch {
        /* motif non transposable en JavaScript : rien à proposer */
      }
    }
  }
  return null;
}

function Explorateur() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const base = `/projets/${encodeURIComponent(nom)}`;
  const q = useSearchParams();
  const routeur = useRouter();
  const sources = useMemo(() => (q.get("services") ?? "").split(",").filter(Boolean), [q]);
  const niveau = (q.get("niveau") ?? "") as (typeof NIVEAUX)[number];
  const [texte, setTexte] = useState(q.get("q") ?? "");
  const [texteApplique, setTexteApplique] = useState(texte);
  const [p, setP] = useState<ProjetVue | null>(null);
  const [j, setJ] = useState<Journaux | null>(null);
  const [ordres, setOrdres] = useState<Mesures["ordres"]>([]);
  const [erreur, setErreur] = useState<string | null>(null);
  const [chargement, setChargement] = useState(false);
  const [fenetre, setFenetre] = useState(3600);
  const [decalage, setDecalage] = useState(0);
  const [intervalle, setIntervalle] = useState(30);
  const [force, setForce] = useState(0);
  const [choisie, setChoisie] = useState<LigneJournal | null>(null);
  const [copie, setCopie] = useState(false);
  const tic = useMinuterie(decalage ? 0 : intervalle);
  const tempo = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    api.get<ProjetVue>(`/v1/projets/${encodeURIComponent(nom)}`).then(setP, (e) => setErreur(e instanceof ErreurApi && e.statut === 404 ? "Projet inconnu." : String(e.message)));
  }, [nom]);

  const changer = (cle: string, valeur: string) => {
    const n = new URLSearchParams(q.toString());
    if (valeur) n.set(cle, valeur);
    else n.delete(cle);
    routeur.replace(`${base}/journaux${n.size ? `?${n}` : ""}`, { scroll: false });
  };

  const charger = useCallback(async () => {
    setChargement(true);
    try {
      const jusqua = Date.now() - decalage * 1000;
      const params = new URLSearchParams({ depuis: String(jusqua - fenetre * 1000), jusqua: String(jusqua), limite: "500" });
      if (sources.length) params.set("services", sources.join(","));
      if (niveau) params.set("niveau", niveau);
      if (texteApplique) params.set("texte", texteApplique);
      const enc = encodeURIComponent(nom);
      const [jv, mv] = await Promise.all([
        api.get<Journaux>(`/v1/projets/${enc}/journaux?${params}`),
        api.get<Mesures>(`/v1/projets/${enc}/mesures?fenetre=${Math.max(900, fenetre)}${decalage ? `&fin=${Math.floor(jusqua / 1000)}` : ""}`).catch(() => null),
      ]);
      setJ(jv);
      setOrdres(mv?.ordres ?? []);
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Journaux illisibles.");
    } finally {
      setChargement(false);
    }
  }, [nom, fenetre, decalage, sources, niveau, texteApplique]);
  useEffect(() => {
    charger();
  }, [charger, tic, force]);

  // Le texte s'applique 400 ms après la dernière frappe (l'agent filtre APRÈS masquage).
  const saisir = (v: string) => {
    setTexte(v);
    if (tempo.current) clearTimeout(tempo.current);
    tempo.current = setTimeout(() => setTexteApplique(v.trim()), 400);
  };

  const services = useMemo(() => {
    const s = new Set<string>();
    for (const x of p?.topologie?.containers ?? []) s.add(x.service);
    for (const x of p?.services ?? []) if (x.name) s.add(x.name);
    return [...s].sort();
  }, [p]);
  const actifs = new Set((p?.topologie?.containers ?? []).filter((c) => c.state === "running").map((c) => c.service));

  useSousMenu("journaux", [
    {
      groupe: "Sources",
      items: (p?.topologie ? [...new Set(p.topologie.containers.map((c) => c.service))].sort() : services).map((s) => {
        const n = sources.includes(s) ? sources.filter((x) => x !== s) : [...sources, s];
        const u = new URLSearchParams(q.toString());
        if (n.length) u.set("services", n.join(","));
        else u.delete("services");
        return { nom: s, href: `${base}/journaux${u.size ? `?${u}` : ""}`, etat: actifs.has(s) ? "ok" : "", actif: sources.includes(s) };
      }),
    },
    {
      groupe: "Requêtes enregistrées",
      items: [
        { nom: "Erreurs seulement", href: `${base}/journaux?niveau=error`, actif: niveau === "error" && !sources.length && !texteApplique },
        { nom: "Avertissements et erreurs", href: `${base}/journaux?niveau=warn`, actif: niveau === "warn" && !sources.length && !texteApplique },
      ],
    },
  ], !!p);

  const lignes = j?.lines ?? [];
  const h = j?.histogram;
  const maxH = Math.max(1, ...(h?.counts ?? [0]));
  const d0 = (j?.since ?? Date.now() - fenetre * 1000) / 1000;
  const d1 = (j?.until ?? Date.now()) / 1000;
  const sel = choisie && lignes.find((l) => l.at === choisie.at && l.text === choisie.text) ? choisie : null;
  const prep = sel ? preparable(sel.text, p?.actions ?? []) : null;
  const dernierOrdre = ordres.filter((o) => o.at >= d0 && o.at <= d1).at(-1);

  return (
    <>
      <div className="tt">
        <div>
          <h1>Journaux</h1>
          <p>Masqués par l&apos;agent avant de quitter le serveur</p>
        </div>
        <Periode fenetre={fenetre} decalage={decalage} onFenetre={setFenetre} onDecalage={setDecalage} intervalle={intervalle} onIntervalle={setIntervalle} onActualiser={() => setForce((x) => x + 1)} />
      </div>
      <div className="rq">
        <Icone nom="search" />
        {sources.length ? (
          <span className="tk">
            service : {sources.join(", ")}
            <button type="button" aria-label="Retirer le filtre de service" onClick={() => changer("services", "")}>
              <Icone nom="x" />
            </button>
          </span>
        ) : null}
        <span className="tk">
          <button type="button" className="k-tk-b" title="Changer le niveau minimal" onClick={() => changer("niveau", NIVEAUX[(NIVEAUX.indexOf(niveau) + 1) % NIVEAUX.length])}>
            {niveau ? `niveau ≥ ${niveau}` : "tous les niveaux"}
          </button>
          {niveau ? (
            <button type="button" aria-label="Retirer le filtre de niveau" onClick={() => changer("niveau", "")}>
              <Icone nom="x" />
            </button>
          ) : null}
        </span>
        <input className="rq-p k-rq" value={texte} onChange={(e) => saisir(e.target.value)} placeholder="Filtrer par texte, identifiant, PAY-…" aria-label="Filtrer par texte" />
        {chargement ? <span className="k-rq-c k-pouls">lecture…</span> : j ? <span className="k-rq-c">{j.truncated ? `${nombre(j.lines.length, 0)} plus récentes sur ${nombre(j.total, 0)}` : `${nombre(j.total, 0)} lignes`}</span> : null}
      </div>
      <div className="hs">
        <svg viewBox="0 0 600 44" preserveAspectRatio="none">
          {(h?.counts ?? []).map((v, i, t) => {
            const w = 600 / t.length;
            const e = h!.errors[i];
            return (
              <g key={i}>
                {v ? <rect x={(i * w + 0.6).toFixed(1)} y={(44 - (v / maxH) * 44).toFixed(1)} width={(w - 1.2).toFixed(1)} height={((v / maxH) * 44).toFixed(1)} className="h-v" /> : null}
                {e ? <rect x={(i * w + 0.6).toFixed(1)} y={(44 - Math.min(44, (e / maxH) * 44 + 3)).toFixed(1)} width={(w - 1.2).toFixed(1)} height={Math.min(44, (e / maxH) * 44 + 3).toFixed(1)} className="h-e" /> : null}
              </g>
            );
          })}
        </svg>
        {dernierOrdre ? (
          <span className={`ann${(dernierOrdre.at - d0) / (d1 - d0) > 0.5 ? " g" : ""}`} style={{ left: `${(((dernierOrdre.at - d0) / (d1 - d0)) * 100).toFixed(1)}%` }}>
            <Enclos part={1} taille={10} etat="signe" />
            <span className="ann-l">
              {new Date(dernierOrdre.at * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })} · {dernierOrdre.libelle}
            </span>
          </span>
        ) : null}
        <div className="gr-x">
          {reperes(d0, d1, 5).map((x, i) => (
            <span key={i}>{x}</span>
          ))}
        </div>
      </div>
      <div className="lj k-haut">
        <div className="lj-t">
          <table className="tb tl">
            <thead>
              <tr>
                <th>Horodatage</th>
                <th>Niveau</th>
                <th>Service</th>
                <th>Message</th>
                <th className="num">Durée</th>
              </tr>
            </thead>
            <tbody>
              {lignes.map((l, i) => {
                const pr = l.level === "error" ? preparable(l.text, p?.actions ?? []) : null;
                return (
                  <tr key={`${l.at}-${i}`} className={sel && sel.at === l.at && sel.text === l.text ? "sel" : ""} onClick={() => setChoisie(l)} tabIndex={0} onKeyDown={(e) => e.key === "Enter" && setChoisie(l)}>
                    <td className="mono t4">{horodatage(l.at)}</td>
                    <td className={`nv-${l.level === "debug" ? "info" : l.level} mono`}>{l.level.toUpperCase()}</td>
                    <td className="mono t3">{l.service}</td>
                    <td className="msg" title={l.text}>
                      <Masque texte={message(l.text)} />
                      {pr ? (
                        <span className="pr-o" title={`Préparable : ${pr.decl.label}`}>
                          <Enclos part={1} taille={12} etat="vous" />
                        </span>
                      ) : null}
                    </td>
                    <td className="num mono t4">{duree(l.duration_ms)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {j && lignes.length === 0 ? <p className="k-lj-vide">Aucune ligne sur cette fenêtre avec ces filtres ({nombre(j.read, 0)} lues par l&apos;agent).</p> : null}
          {erreur ? <p className="k-err">{erreur}</p> : null}
        </div>
        <aside className="dt">
          {sel ? (
            <>
              <div className="dt-t">
                <b>{horodatage(sel.at)}</b>
                <span className={`nv-${sel.level === "debug" ? "info" : sel.level} mono`}>{sel.level.toUpperCase()}</span>
                <button type="button" className="dt-x" aria-label="Fermer le détail" onClick={() => setChoisie(null)}>
                  <Icone nom="x" />
                </button>
              </div>
              <Json texte={sel.text} />
              <p className="dt-m">
                <Icone nom="eye-off" />
                {sel.masked
                  ? `${sel.masked} valeur${sel.masked > 1 ? "s masquées" : " masquée"} par l'agent `
                  : "Aucune valeur masquée dans cette ligne ; l'agent masque les secrets qu'il connaît et les motifs évidents par "}
                <span className="mono">{j ? `${j.agent.empreinte.slice(0, 4)}…${j.agent.empreinte.slice(-4)}` : ""}</span> avant de quitter le serveur.
              </p>
              <p className="dt-m k-dt-s">
                {sel.service} · {sel.container} · {sel.stream}
              </p>
              <div className="dt-a">
                {prep ? (
                  <Link className="bt sec-bleu grand" href={`${base}/actions?preparer=${encodeURIComponent(prep.decl.id)}&${encodeURIComponent(prep.param)}=${encodeURIComponent(prep.valeur)}`}>
                    <Enclos part={1} taille={14} etat="vous" />
                    Préparer « {prep.decl.label} {prep.valeur} »
                  </Link>
                ) : null}
                <button
                  type="button"
                  className="bt disc"
                  onClick={async () => {
                    const u = new URL(window.location.href);
                    u.searchParams.set("q", sel.text.slice(0, 80));
                    await navigator.clipboard?.writeText(u.toString()).catch(() => undefined);
                    setCopie(true);
                    setTimeout(() => setCopie(false), 1500);
                  }}
                >
                  <Icone nom="link" />
                  {copie ? "Lien copié" : "Copier le lien"}
                </button>
              </div>
            </>
          ) : (
            <p className="k-in-vide">
              Choisissez une ligne pour son détail. Rien n&apos;est gardé par le central : chaque lecture est demandée à l&apos;agent, qui lit les journaux de Docker sur le serveur.
            </p>
          )}
        </aside>
      </div>
    </>
  );
}

export default function PageJournaux() {
  return (
    <Suspense>
      <Explorateur />
    </Suspense>
  );
}
