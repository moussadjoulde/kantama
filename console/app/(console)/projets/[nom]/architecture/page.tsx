"use client";
// Architecture (planche v8 : C:projet-architecture). Le canevas est tiré de l'inventaire RÉEL de l'agent :
// le serveur (docker info), les services des fichiers compose déclarés et leurs depends_on, les services
// « app » derrière kamal-proxy, les plateformes lues par l'agent (connecteurs). Rien n'est dessiné à la main.

import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Icone } from "@/components/Icone";
import { Enclos, Point } from "@/components/marque";
import { useSousMenu } from "@/components/projet/SousMenu";
import { api, ErreurApi, type OrdreVue, type ProjetVue } from "@/lib/api";
import { derniere, type Mesures, nombre, octets } from "@/lib/observation";
import { decoderOrdre, ilYA } from "@/lib/ordre";
import "../projet.css";

type Noeud = { id: string; nom: string; image: string; depend: string[]; externe?: boolean; icone: string; etat: "ok" | "alerte" | "panne" | ""; mesure: string; x: number; y: number };

const COL = [56, 308, 560];
const LIGNE0 = 104;
const PAS_Y = 128;
// Zoom du canevas : bornes, pas, et marge laissée sous la carte pour les commandes posées en bas du cadre.
const ZOOM_MIN = 0.3;
const ZOOM_MAX = 2;
const PAS_ZOOM = 0.1;
const MARGE_BAS = 64;
const borner = (z: number) => Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z)) * 100) / 100;

function iconeImage(image: string, nom: string): string {
  const x = `${image} ${nom}`.toLowerCase();
  if (/postgres|mysql|mariadb|mongo|sqlite|\bdb\b|base/.test(x)) return "database";
  if (/redis|valkey|memcache/.test(x)) return "layers";
  if (/nginx|proxy|traefik|caddy|haproxy/.test(x)) return "network";
  if (/worker|celery|queue|cron/.test(x)) return "workflow";
  return "box";
}

/** Rangs : un service que personne n'appelle est en haut ; chacun descend sous ce qui dépend de lui. */
function disposer(noms: string[], depend: Record<string, string[]>, haut: string[]): Record<string, { x: number; y: number }> {
  const rang: Record<string, number> = {};
  const calc = (n: string, pile: Set<string>): number => {
    if (rang[n] !== undefined) return rang[n];
    if (pile.has(n)) return 0;
    pile.add(n);
    const parents = noms.filter((p) => (depend[p] ?? []).includes(n));
    const r = parents.length ? Math.max(...parents.map((p) => calc(p, pile) + 1)) : haut.includes(n) ? 0 : haut.length ? 1 : 0;
    pile.delete(n);
    rang[n] = r;
    return r;
  };
  noms.forEach((n) => calc(n, new Set()));
  const pos: Record<string, { x: number; y: number }> = {};
  let y = LIGNE0;
  const maxi = Math.max(0, ...Object.values(rang));
  for (let r = 0; r <= maxi; r++) {
    const ici = noms.filter((n) => rang[n] === r).sort();
    for (let i = 0; i < ici.length; i += 3) {
      const bloc = ici.slice(i, i + 3);
      const depart = bloc.length === 1 ? 1 : bloc.length === 2 ? 0 : 0;
      bloc.forEach((n, k) => (pos[n] = { x: COL[bloc.length === 2 ? k * 2 : depart + k], y }));
      y += PAS_Y;
    }
  }
  return pos;
}

function chemin(a: { x: number; y: number }, b: { x: number; y: number }, tous: { x: number; y: number }[] = []): string {
  const x1 = a.x + 110, y1 = a.y + 64, x2 = b.x + 110, y2 = b.y, ym = Math.round((y1 + y2) / 2);
  if (x1 !== x2) return `M${x1},${y1} V${ym} H${x2} V${y2}`;
  // Même colonne avec un nœud entre les deux : le lien passe à côté, pas derrière lui.
  const entre = tous.some((n) => n.x + 110 === x1 && n.y > a.y && n.y < b.y);
  return entre ? `M${x1 + 70},${y1} V${y2}` : `M${x1},${y1} V${y2}`;
}

function Architecture() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const base = `/projets/${encodeURIComponent(nom)}`;
  const choisi = useSearchParams().get("service");
  const [p, setP] = useState<ProjetVue | null>(null);
  const [m, setM] = useState<Mesures | null>(null);
  const [ordres, setOrdres] = useState<OrdreVue[]>([]);
  const [erreur, setErreur] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  // Canevas : la carte entière défile dans son cadre (barres, molette, doigt) et se déplace à la souris.
  const defil = useRef<HTMLDivElement>(null);
  const centre = useRef<{ x: number; y: number } | null>(null);
  const glisse = useRef<{ x: number; y: number; l: number; t: number } | null>(null);
  const zoomRef = useRef(zoom);
  useEffect(() => {
    zoomRef.current = zoom;
  }, [zoom]);
  /** Change le zoom en gardant le même point de la carte au centre du cadre. */
  const zoomer = useCallback((z: number) => {
    const el = defil.current;
    const avant = zoomRef.current;
    if (el) centre.current = { x: (el.scrollLeft + el.clientWidth / 2) / avant, y: (el.scrollTop + el.clientHeight / 2) / avant };
    setZoom(borner(z));
  }, []);
  useLayoutEffect(() => {
    const el = defil.current;
    const c = centre.current;
    if (!el || !c) return;
    centre.current = null;
    el.scrollLeft = c.x * zoom - el.clientWidth / 2;
    el.scrollTop = c.y * zoom - el.clientHeight / 2;
  }, [zoom]);
  // Ctrl + molette (ou pincement du pavé tactile) : zoom ; la molette seule fait défiler.
  const avecCarte = p !== null;
  useEffect(() => {
    const el = defil.current;
    if (!el) return;
    const roue = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      zoomer(zoomRef.current * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
    };
    el.addEventListener("wheel", roue, { passive: false });
    return () => el.removeEventListener("wheel", roue);
  }, [avecCarte, zoomer]);

  const charger = useCallback(async () => {
    try {
      const enc = encodeURIComponent(nom);
      const [pv, mv, ov] = await Promise.all([
        api.get<ProjetVue>(`/v1/projets/${enc}`),
        api.get<Mesures>(`/v1/projets/${enc}/mesures?fenetre=86400`),
        api.get<OrdreVue[]>("/v1/ordres"),
      ]);
      setP(pv);
      setM(mv);
      setOrdres(ov.filter((o) => o.projet === nom));
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof ErreurApi && e.statut === 404 ? "Projet inconnu." : e instanceof Error ? e.message : "Carte illisible.");
    }
  }, [nom]);
  useEffect(() => {
    charger();
    const id = setInterval(charger, 30000);
    return () => clearInterval(id);
  }, [charger]);

  const topo = p?.topologie ?? null;
  const declares = useMemo(() => new Set((p?.actions ?? []).flatMap((d) => (d.id === "core.service.restart" ? d.params[0]?.choices ?? [] : []))), [p]);

  // Valeurs les plus récentes par service : processeur, mémoire, latence de sonde, requêtes.
  const dernieres = useMemo(() => {
    const r: Record<string, { cpu?: number; mem?: number; lat?: number; rs?: number; p95?: number; err?: number; req?: number }> = {};
    for (const s of m?.series ?? []) {
      const x = (r[s.service] ??= {});
      if (s.cle === "cpu") x.cpu = (x.cpu ?? 0) + (derniere(s.moy) ?? 0);
      if (s.cle === "mem") x.mem = (x.mem ?? 0) + (derniere(s.moy) ?? 0);
      if (s.cle === "sonde") {
        x.lat = derniere(s.moy) ?? x.lat;
        const v = s.p95.filter((y): y is number => y !== null);
        if (v.length) x.p95 = Math.max(...v);
      }
      if (s.cle === "req") {
        x.req = s.somme.reduce<number>((a, b) => a + (b ?? 0), 0);
        x.rs = (derniere(s.somme) ?? 0) / (m!.pas || 1);
      }
      if (s.cle === "err") x.err = s.somme.reduce<number>((a, b) => a + (b ?? 0), 0);
    }
    return r;
  }, [m]);

  const sondes = p?.sondes ?? [];
  const etatDe = (svc: string): "ok" | "alerte" | "panne" | "" => {
    const c = (topo?.containers ?? []).filter((x) => x.service === svc);
    const s = sondes.filter((x) => x.service === svc);
    if (s.some((x) => !x.ok && !x.perimee)) return "panne";
    if (c.length === 0) return (p?.services ?? []).some((x) => x.name === svc) ? "ok" : "panne";
    return c.every((x) => x.state === "running") ? "ok" : "alerte";
  };
  const mesureDe = (svc: string, image: string): string => {
    const d = dernieres[svc] ?? {};
    const parts: string[] = [];
    if (d.lat !== undefined) parts.push(`${nombre(d.lat, 0)} ms`);
    if (d.rs !== undefined && d.req) parts.push(`${nombre(d.rs, 1)} r/s`);
    if (d.cpu !== undefined) parts.push(`${nombre(d.cpu, 1)} %`);
    if (d.mem !== undefined && parts.length < 2) parts.push(octets(d.mem));
    return parts.slice(0, 2).join(" · ") || (image ? image.split("/").at(-1)! : "aucune mesure");
  };

  // Nœuds : services compose (+ ceux de kantama.yaml sans fichier lisible), services « app », proxy.
  const noeuds: Noeud[] = useMemo(() => {
    if (!p) return [];
    const depend: Record<string, string[]> = {};
    const images: Record<string, string> = {};
    for (const c of topo?.compose ?? []) {
      depend[c.service] = c.depends_on;
      images[c.service] = c.image;
    }
    for (const c of topo?.containers ?? []) images[c.service] ??= c.image;
    const apps = [...new Set((p.deploiements ?? []).map((d) => d.service))];
    for (const a of apps) depend[a] ??= [];
    const declaresSeuls = [...declares].filter((s) => !(s in depend));
    for (const s of declaresSeuls) depend[s] = [];
    const proxy = apps.length ? topo?.proxy || "kamal-proxy" : "";
    if (proxy) {
      depend[proxy] = apps;
      images[proxy] = "basecamp/kamal-proxy";
    }
    const noms = Object.keys(depend);
    const pos = disposer(noms, depend, proxy ? [proxy] : []);
    return noms.map((n) => ({
      id: n, nom: n, image: images[n] ?? "", depend: depend[n].filter((d) => d in depend), icone: n === proxy ? "network" : iconeImage(images[n] ?? "", n),
      etat: n === proxy ? "ok" : etatDe(n), mesure: n === proxy ? `${apps.length} service${apps.length > 1 ? "s" : ""} · kamal-proxy` : mesureDe(n, images[n] ?? ""), ...pos[n],
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p, topo, declares, dernieres]);

  const basInterne = Math.max(LIGNE0 + 64, ...noeuds.map((n) => n.y + 64));
  const hautGrp = basInterne - 56 + 40;
  const yExt = 56 + hautGrp + 116;
  const externes: Noeud[] = (p?.connecteurs ?? []).slice(0, 3).map((c, i) => ({
    id: `ext:${c.name}`, nom: c.label || c.name, image: c.provider, depend: [], externe: true, icone: "cloud",
    etat: c.status, mesure: `${c.provider} · ${c.summary || c.env}`.slice(0, 34), x: COL[i], y: yExt,
  }));
  const par = Object.fromEntries(noeuds.map((n) => [n.id, n]));
  const liens = noeuds.flatMap((n) => n.depend.map((d) => chemin(n, par[d], noeuds)));
  const centreGrp = { x: 418 - 110, y: 56 + hautGrp - 64 };
  const liensExt = externes.map((e) => chemin(centreGrp, e));
  // Taille réelle de la carte : le cadre défile jusqu'à son dernier nœud, commandes du bas comprises.
  const largeurCarte = Math.max(24 + 788, ...[...noeuds, ...externes].map((n) => n.x + 220)) + 32;
  const hauteurCarte = Math.max(56 + hautGrp, ...[...noeuds, ...externes].map((n) => n.y + 64)) + MARGE_BAS;
  const ajuster = () => {
    const el = defil.current;
    if (!el) return;
    centre.current = null;
    setZoom(borner(Math.min(1, (el.clientWidth - 8) / largeurCarte, (el.clientHeight - 8) / hauteurCarte)));
    el.scrollTo({ left: 0, top: 0 });
  };

  const sel = choisi && par[choisi] ? par[choisi] : noeuds.find((n) => declares.has(n.id)) ?? noeuds[0];
  const conteneurs = (topo?.containers ?? []).filter((c) => c.service === sel?.id);
  const fichiers = (p?.variables ?? []).filter((f) => f.service === sel?.id);
  const nbVariables = fichiers.reduce((a, f) => a + f.variables.length, 0);
  const actionsSel = (p?.actions ?? []).filter((d) => d.service === sel?.id && !d.id.startsWith("core."));
  // Lot N7 : arrêter, démarrer, mettre à l'échelle s'ajoutent au redémarrage (gestes du socle, signés).
  const GESTES: Record<string, string> = { "core.service.restart": "Redémarrer", "core.service.stop": "Arrêter", "core.service.start": "Démarrer", "core.service.scale": "Mettre à l'échelle", "core.service.recreate": "Recréer (nouvelle image)" };
  const socleSel = (p?.actions ?? []).filter((d) => d.id in GESTES && (d.params[0]?.choices ?? []).includes(sel?.id ?? ""));
  const inspecte = conteneurs.find((c) => c.ports || c.mounts || c.env_names);
  const dernierOrdre = ordres.find((o) => {
    try {
      const c = decoderOrdre(o.octets);
      return c.params.service === sel?.id || (p?.actions ?? []).find((d) => d.id === o.action)?.service === sel?.id;
    } catch {
      return false;
    }
  });
  const d = sel ? dernieres[sel.id] ?? {} : {};
  const production = (p?.environnements ?? []).find((e) => e.startsWith("prod")) ?? p?.environnements[0] ?? "";
  const a = p?.agent;

  useSousMenu("architecture", [
    { groupe: "Serveurs gardés", items: a ? [{ nom: a.hote, href: `${base}/architecture`, etat: a.statut === "approved" ? "ok" : "alerte" }] : [] },
    { groupe: "Services", items: noeuds.filter((n) => !n.externe).map((n) => ({ nom: n.nom, href: `${base}/architecture?service=${encodeURIComponent(n.id)}`, etat: n.etat, actif: n.id === sel?.id })) },
    ...(externes.length ? [{ groupe: "Plateformes", items: externes.map((e) => ({ nom: e.nom, href: `${base}/architecture`, etat: e.etat })) }] : []),
  ], !!p);

  if (erreur && !p) return <p className="k-err">{erreur}</p>;
  if (!p) return <div className="tt"><div><h1>Architecture</h1><p className="k-pouls">Lecture de l&apos;inventaire…</p></div></div>;

  const machine = topo?.machine;
  return (
    <>
      <div className="tt">
        <div>
          <h1>Architecture</h1>
          <p className="mono">
            {a ? `agent ${a.empreinte.slice(0, 4)}…${a.empreinte.slice(-4)} · ${a.version ?? "?"} · battement ${ilYA(a.dernier_signe)} · connexion sortante` : "aucun agent"}
          </p>
        </div>
        {production ? (
          <span className="pa">
            {production.startsWith("prod") ? <Icone nom="lock" /> : null}
            {production}
            {production.startsWith("prod") ? " · protégé" : ""}
          </span>
        ) : null}
      </div>
      <div className="ar k-haut">
        <div className="cv">
          <div className="cv-o">
            <span className="cv-z">
              <button type="button" aria-label="Agrandir" title="Agrandir (Ctrl + molette)" disabled={zoom >= ZOOM_MAX} onClick={() => zoomer(zoom + PAS_ZOOM)}>
                <Icone nom="plus" />
              </button>
              <button type="button" aria-label="Réduire" title="Réduire (Ctrl + molette)" disabled={zoom <= ZOOM_MIN} onClick={() => zoomer(zoom - PAS_ZOOM)}>
                <Icone nom="minus" />
              </button>
              <button type="button" aria-label="Taille réelle" title="Taille réelle" onClick={() => zoomer(1)}>
                <Icone nom="scan" />
              </button>
              <button type="button" aria-label="Ajuster au cadre" title="Ajuster : toute la carte dans le cadre" onClick={ajuster} data-ajuster>
                <Icone nom="maximize-2" />
              </button>
              <span className="k-cv-pc" aria-live="polite">
                {Math.round(zoom * 100)} %
              </span>
            </span>
            <span className="cv-l">
              <span>
                <i className="cl-s" />
                serveur gardé par l&apos;agent
              </span>
              <span>
                <i className="cl-e" />
                plateforme externe
              </span>
            </span>
          </div>
          <div
            ref={defil}
            className="k-cv-defil"
            tabIndex={0}
            role="region"
            aria-label="Carte de l'architecture : faites-la défiler, ou glissez pour la déplacer"
            data-carte
            onPointerDown={(e) => {
              if (e.pointerType !== "mouse" || e.button !== 0 || (e.target as HTMLElement).closest(".nd, button, a")) return;
              const el = e.currentTarget;
              glisse.current = { x: e.clientX, y: e.clientY, l: el.scrollLeft, t: el.scrollTop };
              el.setPointerCapture(e.pointerId);
              el.classList.add("k-tire");
            }}
            onPointerMove={(e) => {
              const g = glisse.current;
              if (!g) return;
              e.currentTarget.scrollLeft = g.l - (e.clientX - g.x);
              e.currentTarget.scrollTop = g.t - (e.clientY - g.y);
            }}
            onPointerUp={(e) => {
              glisse.current = null;
              e.currentTarget.classList.remove("k-tire");
            }}
            onPointerCancel={(e) => {
              glisse.current = null;
              e.currentTarget.classList.remove("k-tire");
            }}
          >
          <div className="k-cv-taille" style={{ width: Math.ceil(largeurCarte * zoom), height: Math.ceil(hauteurCarte * zoom) }}>
          <div className="k-cv-zone" style={{ width: largeurCarte, height: hauteurCarte, transform: `scale(${zoom})` }}>
            <div className="grp" style={{ height: hautGrp }}>
              <div className="grp-t">
                <Icone nom="server" />
                <b>{a?.hote ?? "serveur"}</b>
                <span>{machine ? `${machine.os} · ${machine.cpus} vCPU · ${nombre(machine.memory / 2 ** 30, 0)} Go` : "machine non relevée"}</span>
              </div>
            </div>
            {externes.length ? (
              <div className="ext-t" style={{ top: yExt - 84 }}>
                Plateformes externes · lues par l&apos;agent avec un jeton qu&apos;il est seul à connaître
              </div>
            ) : null}
            <svg className="lk" viewBox={`0 0 ${largeurCarte} ${hauteurCarte}`} style={{ width: largeurCarte, height: hauteurCarte }}>
              {liens.map((dd, i) => (
                <path key={i} d={dd} />
              ))}
              {liensExt.map((dd, i) => (
                <path key={`e${i}`} className="ex" d={dd} />
              ))}
            </svg>
            {[...noeuds, ...externes].map((n) => (
              <Link
                key={n.id}
                href={n.externe ? `${base}#plateformes` : `${base}/architecture?service=${encodeURIComponent(n.id)}`}
                className={`nd${n.externe ? " ext" : ""}${n.id === sel?.id ? " sel" : ""}`}
                style={{ left: n.x, top: n.y }}
                scroll={false}
              >
                <span className="nd-i">
                  <Icone nom={n.icone} />
                </span>
                <div>
                  <b>{n.nom}</b>
                  <span className="mono">{n.mesure}</span>
                </div>
                <Point etat={n.etat} />
              </Link>
            ))}
            {noeuds.length === 0 ? (
              <div className="k-cv-vide">L&apos;agent n&apos;a encore envoyé aucune carte (fichier compose illisible ou agent antérieur à cette version).</div>
            ) : null}
          </div>
          </div>
          </div>
        </div>
        <aside className="in">
          {sel ? (
            <>
              <div className="in-t">
                <span className="nd-i grand">
                  <Icone nom={sel.icone} />
                </span>
                <div>
                  <b>{sel.nom}</b>
                  <span className="mono">{sel.image || "image inconnue"}</span>
                </div>
              </div>
              <dl className="pr">
                <div>
                  <dt>État</dt>
                  <dd>
                    <Point etat={sel.etat} />
                    {conteneurs.length ? (conteneurs.every((c) => c.state === "running") ? "En ligne" : conteneurs[0].state) : sel.etat === "ok" ? "En ligne" : "Aucun conteneur en marche"}
                  </dd>
                </div>
                <div>
                  <dt>Réponse p95</dt>
                  <dd className="mono">{d.p95 !== undefined ? `${nombre(d.p95, 0)} ms` : "—"}</dd>
                </div>
                <div>
                  <dt>Erreurs · 24 h</dt>
                  <dd className="mono">{d.req ? `${nombre(((d.err ?? 0) / d.req) * 100, 1)} %` : "—"}</dd>
                </div>
                <div>
                  <dt>Répliques</dt>
                  <dd className="mono">{conteneurs.length}</dd>
                </div>
                <div>
                  <dt>Variables</dt>
                  <dd>{nbVariables ? `${nbVariables}, chiffrées pour l'agent` : "aucune gérée par Kantama"}</dd>
                </div>
                {inspecte ? (
                  <>
                    <div>
                      <dt>Ports</dt>
                      <dd className="mono">{inspecte.ports?.length ? inspecte.ports.join(" · ") : "aucun publié"}</dd>
                    </div>
                    <div>
                      <dt>Volumes</dt>
                      <dd className="mono k-arch-liste">{inspecte.mounts?.length ? inspecte.mounts.join(" · ") : "aucun"}</dd>
                    </div>
                    <div>
                      <dt>Variables du conteneur</dt>
                      <dd className="mono k-arch-liste" title="noms seulement, lus par l'agent ; jamais les valeurs">
                        {inspecte.env_names?.length ? `${inspecte.env_names.length} : ${inspecte.env_names.join(", ")}` : "aucune"}
                      </dd>
                    </div>
                  </>
                ) : null}
                <div>
                  <dt>Dernier ordre</dt>
                  <dd className="mono">{dernierOrdre ? `${dernierOrdre.action} · ${ilYA(dernierOrdre.cree_le)}` : "aucun"}</dd>
                </div>
              </dl>
              <div className="in-g">Actions déclarées · kantama.yaml</div>
              {actionsSel.length === 0 ? <p className="k-in-vide">Aucune action déclarée sur ce service.</p> : null}
              {actionsSel.map((x) => (
                <div className="ac" key={x.id}>
                  <div>
                    <b>{x.label}</b>
                    <span className="mono">{x.id}</span>
                  </div>
                  <span className="ac-s">
                    {Array.from({ length: x.level === "double" ? 2 : 1 }, (_, i) => (
                      <Enclos key={i} part={1} taille={12} etat="vous" />
                    ))}
                  </span>
                  <Link className="bt sec" href={`${base}/actions?preparer=${encodeURIComponent(x.id)}`}>
                    Préparer
                  </Link>
                </div>
              ))}
              {socleSel.length ? <div className="in-g">Socle</div> : null}
              {socleSel.map((x) => (
                <div className="ac" key={x.id}>
                  <div>
                    <b>{GESTES[x.id]} {sel.nom}</b>
                    <span className="mono">{x.id}</span>
                  </div>
                  <span className="ac-s">
                    <Enclos part={1} taille={12} etat="vous" />
                  </span>
                  <Link className="bt sec" href={`${base}/actions?preparer=${encodeURIComponent(x.id)}&service=${encodeURIComponent(sel.id)}`}>
                    Préparer
                  </Link>
                </div>
              ))}
            </>
          ) : (
            <p className="k-in-vide">Choisissez un service sur la carte.</p>
          )}
        </aside>
      </div>
    </>
  );
}

export default function PageArchitecture() {
  return (
    <Suspense>
      <Architecture />
    </Suspense>
  );
}
