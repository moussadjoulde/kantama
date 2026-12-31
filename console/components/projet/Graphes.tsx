"use client";
// Primitives des tableaux (planche v8, reprises de docs/ecrans/v6 : graphe, kpi, panneau, periode) :
// mêmes classes, mêmes mesures (600 × 156, palette Grafana sans son bleu, réservé à la signature).

import { useEffect, useRef, useState } from "react";
import { Icone } from "@/components/Icone";
import { Enclos } from "@/components/marque";
import { FENETRES, graduation, libelleFenetre, pasRond } from "@/lib/observation";

export const PAL = ["#73BF69", "#FADE2A", "#B877D9", "#FF9830", "#4FC4CF", "#8AB8FF"];
const SENS: Record<string, string> = { ambre: "#FF9830", rouge: "#F2495C" };
export const couleur = (i: number, ton?: string) => (ton && SENS[ton]) || PAL[i % PAL.length];

export type SerieGraphe = { nom: string; ton?: "ambre" | "rouge"; valeurs: (number | null)[] };
export type Annotation = { pos: number; libelle: string; etat?: "signe" | "attente" };

const L = 600;

/** Tracé en segments : une case vide (null) coupe la courbe — on ne dessine pas ce qu'on n'a pas mesuré. */
function segments(valeurs: (number | null)[], haut: number, h: number): string[] {
  const n = valeurs.length;
  const segs: string[] = [];
  let cur: string[] = [];
  valeurs.forEach((v, i) => {
    if (v === null) {
      if (cur.length) segs.push(cur.join(" L"));
      cur = [];
      return;
    }
    cur.push(`${((i * L) / Math.max(n - 1, 1)).toFixed(1)},${(h - (v / haut) * h).toFixed(1)}`);
  });
  if (cur.length) segs.push(cur.join(" L"));
  return segs;
}

export function Graphe({
  series, h = 156, unite = "", barres = false, seuil, annotations = [], xs, maxi, legende = true,
}: {
  series: SerieGraphe[]; h?: number; unite?: string; barres?: boolean; seuil?: number; annotations?: Annotation[]; xs: string[]; maxi?: number; legende?: boolean;
}) {
  const n = Math.max(1, ...series.map((s) => s.valeurs.length));
  const vals = series.flatMap((s) => s.valeurs.filter((v): v is number => v !== null));
  const m = maxi ?? (barres ? Math.max(0, ...Array.from({ length: n }, (_, i) => series.reduce((a, s) => a + (s.valeurs[i] ?? 0), 0))) : Math.max(0, ...vals));
  // Sans aucune valeur (chargement, fenêtre vide) : échelle 0 → 1, pas de graduations fractionnaires (« 0,8 »)
  // plus larges que leur colonne.
  const pas = m > 0 ? pasRond(m) : 1;
  const haut = pas * Math.max(1, Math.ceil((m || 1) / pas));
  const ticks = Array.from({ length: Math.round(haut / pas) + 1 }, (_, k) => haut - k * pas);
  const u = unite && !["nombre", "tâches"].includes(unite) ? ` ${unite}` : "";
  const cumul = new Array<number>(n).fill(0);
  const bw = L / n;
  return (
    <>
      <div className="gr">
        <div className="gr-y" style={{ height: h }}>
          {ticks.map((t) => (
            <span key={t}>{`${graduation(t)}${u}`}</span>
          ))}
        </div>
        <div className="gr-z">
          <svg viewBox={`0 0 ${L} ${h}`} preserveAspectRatio="none" style={{ height: h }}>
            <g className="grille">
              {ticks.map((t) => (
                <line key={`h${t}`} x1="0" x2={L} y1={(h - (t / haut) * h).toFixed(1)} y2={(h - (t / haut) * h).toFixed(1)} />
              ))}
              {xs.map((_, k) => (
                <line key={`v${k}`} y1="0" y2={h} x1={((k * L) / Math.max(xs.length - 1, 1)).toFixed(1)} x2={((k * L) / Math.max(xs.length - 1, 1)).toFixed(1)} />
              ))}
            </g>
            {barres
              ? series.map((s, j) =>
                  s.valeurs.map((v, i) => {
                    if (!v) return null;
                    const y = h - ((cumul[i] + v) / haut) * h;
                    cumul[i] += v;
                    return <rect key={`${j}-${i}`} x={(i * bw + 1).toFixed(1)} y={y.toFixed(1)} width={Math.max(bw - 2, 0.5).toFixed(1)} height={((v / haut) * h).toFixed(1)} fill={couleur(j, s.ton)} fillOpacity=".85" />;
                  }),
                )
              : series.map((s, j) =>
                  segments(s.valeurs, haut, h).map((d, k) => {
                    const c = couleur(j, s.ton);
                    const premier = d.split(" L")[0].split(",")[0];
                    const dernier = d.split(" L").at(-1)!.split(",")[0];
                    return (
                      <g key={`${j}-${k}`}>
                        <path className="aire" d={`M${d} L${dernier},${h} L${premier},${h} Z`} fill={c} />
                        <path className="ligne" d={`M${d}`} stroke={c} />
                      </g>
                    );
                  }),
                )}
            {seuil !== undefined ? <line className="seuil" x1="0" x2={L} y1={(h - (seuil / haut) * h).toFixed(1)} y2={(h - (seuil / haut) * h).toFixed(1)} /> : null}
          </svg>
          {annotations.map((a, i) => (
            <span key={i} className={`ann${a.pos > 0.5 ? " g" : ""}`} style={{ left: `${(a.pos * 100).toFixed(1)}%` }}>
              <Enclos part={a.etat === "attente" ? 0.5 : 1} taille={10} etat={a.etat ?? "signe"} />
              <span className="ann-l">{a.libelle}</span>
            </span>
          ))}
          <div className="gr-x">
            {xs.map((x, i) => (
              <span key={i}>{x}</span>
            ))}
          </div>
        </div>
      </div>
      {legende ? (
        <div className="gr-leg">
          {series.map((s, j) => (
            <span key={s.nom}>
              <i style={{ "--c": couleur(j, s.ton) } as React.CSSProperties} />
              {s.nom}
            </span>
          ))}
        </div>
      ) : null}
    </>
  );
}

/** Petite courbe à aire sous l'indicateur (v6 : aire 200 × 40). */
export function Aire({ valeurs, ton }: { valeurs: (number | null)[]; ton?: string }) {
  const c = { rouge: "#F2495C", ambre: "#FF9830", bleu: "#8C9BFF" }[ton ?? ""] ?? "#73BF69";
  // Les cases vides du début et de la fin (avant la première mesure) ne sont pas dessinées comme des zéros.
  const debut = valeurs.findIndex((x) => x !== null);
  const fin = valeurs.length - [...valeurs].reverse().findIndex((x) => x !== null);
  const v = debut < 0 ? [] : valeurs.slice(debut, fin).map((x) => x ?? 0);
  if (v.length < 2) return <svg className="st-a" viewBox="0 0 200 40" preserveAspectRatio="none" />;
  const m = Math.max(...v, 0.0001) * 1.15;
  const pts = v.map((x, i) => `${((i * 200) / (v.length - 1)).toFixed(1)},${(40 - (x / m) * 40).toFixed(1)}`).join(" L");
  return (
    <svg className="st-a" viewBox="0 0 200 40" preserveAspectRatio="none">
      <path d={`M${pts} L200,40 L0,40 Z`} fill={c} fillOpacity=".14" />
      <path d={`M${pts}`} fill="none" stroke={c} strokeWidth="1.25" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export function Kpi({ lib, val, unite, note, ton, sp }: { lib: string; val: string; unite?: string; note?: React.ReactNode; ton?: "" | "ambre" | "rouge" | "bleu"; sp?: (number | null)[] }) {
  return (
    <div className={`kpi st-${ton || "ok"}`}>
      <span className="kpi-l">{lib}</span>
      <span className="kpi-v">
        <b>{val}</b>
        {unite ? <span>{unite}</span> : null}
      </span>
      {note ? <span className="kpi-n">{note}</span> : <Aire valeurs={sp ?? []} ton={ton || undefined} />}
    </div>
  );
}

export function Panneau({ titre, unite, droite, coeur, cls = "", children }: { titre: React.ReactNode; unite?: string; droite?: React.ReactNode; coeur?: boolean; cls?: string; children: React.ReactNode }) {
  return (
    <section className={`pn ${cls}`}>
      <header className="pn-t">
        <b>{titre}</b>
        {coeur ? (
          <span className="cr">
            <Icone nom="heart" />
          </span>
        ) : null}
        {unite ? <span className="pn-u">{unite}</span> : null}
        {droite ? <span className="pn-d">{droite}</span> : null}
      </header>
      <div className="pn-c">{children}</div>
    </section>
  );
}

const SANS_REPERES = [" ", " ", " ", " ", " "];
const serieVide = (): SerieGraphe => ({ nom: " ", valeurs: [0, 0] });

/** État vide d'un panneau, au même emplacement ET À LA MÊME HAUTEUR que le graphique qu'il remplace (axes et
 *  légende compris) : un graphe invisible donne la hauteur, le cadre en pointillés s'y pose. Un panneau qui passe
 *  du vide au graphe (ou l'inverse) ne pousse plus ceux d'en dessous. */
export function PanneauVide({ texte, h = 156 }: { texte: React.ReactNode; h?: number }) {
  return (
    <div className="k-pvide-g">
      <div className="k-pvide-f" aria-hidden="true">
        <Graphe h={h} xs={SANS_REPERES} series={[serieVide()]} />
      </div>
      <div className="k-pvide">
        <span>{texte}</span>
      </div>
    </div>
  );
}

/** Graphe en attente de ses séries : le même graphe (axes, hauteur, légende), sans valeurs. */
export function GrapheAttente({ h = 156, unite = "", series = 1 }: { h?: number; unite?: string; series?: number }) {
  return (
    <div className="k-pouls" aria-hidden="true">
      <Graphe h={h} unite={unite} xs={SANS_REPERES} series={Array.from({ length: series }, serieVide)} />
    </div>
  );
}

const INTERVALLES = [0, 10, 30, 60, 300];
const libIntervalle = (s: number) => (s === 0 ? "arrêt" : s < 60 ? `${s} s` : `${s / 60} min`);

/** Barre de temps Grafana : précédent / fenêtre / suivant, élargir, actualiser + intervalle. */
export function Periode({
  fenetre, decalage, onFenetre, onDecalage, intervalle, onIntervalle, onActualiser,
}: {
  fenetre: number; decalage: number; onFenetre: (s: number) => void; onDecalage: (s: number) => void;
  intervalle: number; onIntervalle: (s: number) => void; onActualiser: () => void;
}) {
  const [menu, setMenu] = useState<"" | "fenetre" | "intervalle">("");
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const fermer = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setMenu("");
    };
    document.addEventListener("mousedown", fermer);
    document.addEventListener("keydown", fermer);
    return () => {
      document.removeEventListener("mousedown", fermer);
      document.removeEventListener("keydown", fermer);
    };
  }, [menu]);
  const i = FENETRES.findIndex((f) => f.s === fenetre);
  return (
    <div className="tp k-tp" ref={ref}>
      <span className="tp-g">
        <button type="button" aria-label="Fenêtre précédente" onClick={() => onDecalage(decalage + fenetre / 2)}>
          <Icone nom="chevron-left" />
        </button>
        <button type="button" className="tp-l" aria-haspopup="menu" aria-expanded={menu === "fenetre"} onClick={() => setMenu(menu === "fenetre" ? "" : "fenetre")}>
          <Icone nom="clock-3" />
          {decalage > 0 ? `${libelleFenetre(fenetre)} · décalée` : libelleFenetre(fenetre)}
          <Icone nom="chevron-down" />
        </button>
        <button type="button" aria-label="Fenêtre suivante" disabled={decalage <= 0} onClick={() => onDecalage(Math.max(0, decalage - fenetre / 2))}>
          <Icone nom="chevron-right" />
        </button>
      </span>
      <button type="button" className="tp-b" aria-label="Élargir la fenêtre" disabled={i === FENETRES.length - 1} onClick={() => i < FENETRES.length - 1 && onFenetre(FENETRES[i + 1].s)}>
        <Icone nom="zoom-out" />
      </button>
      <span className="tp-g">
        <button type="button" className="tp-l" onClick={onActualiser}>
          <Icone nom="refresh-cw" />
          Actualiser
        </button>
        <button type="button" className="tp-l" aria-haspopup="menu" aria-expanded={menu === "intervalle"} onClick={() => setMenu(menu === "intervalle" ? "" : "intervalle")}>
          {libIntervalle(intervalle)}
          <Icone nom="chevron-down" />
        </button>
      </span>
      {menu ? (
        <span className="k-menu k-tp-m" role="menu" style={menu === "intervalle" ? { right: 0 } : { left: 0, right: "auto" }}>
          {menu === "fenetre"
            ? FENETRES.map((f) => (
                <button key={f.s} type="button" role="menuitemradio" aria-checked={f.s === fenetre && !decalage} onClick={() => (onFenetre(f.s), onDecalage(0), setMenu(""))}>
                  {f.long}
                </button>
              ))
            : INTERVALLES.map((s) => (
                <button key={s} type="button" role="menuitemradio" aria-checked={s === intervalle} onClick={() => (onIntervalle(s), setMenu(""))}>
                  {s === 0 ? "Ne pas actualiser" : `Toutes les ${libIntervalle(s)}`}
                </button>
              ))}
        </span>
      ) : null}
    </div>
  );
}

/** Actualisation périodique (0 : jamais) ; renvoie un compteur qui change à chaque tour. */
export function useMinuterie(intervalle: number): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!intervalle) return;
    const id = setInterval(() => setN((x) => x + 1), intervalle * 1000);
    return () => clearInterval(id);
  }, [intervalle]);
  return n;
}
