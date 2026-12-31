"use client";
// Briques de la planche v8 (docs/ecrans/v5/generer.py et v8/commun.py), à l'identique : même balisage,
// mêmes classes, pour que kantama.css (généré depuis la planche) s'applique tel quel.

import { useEffect, useState } from "react";
import { Icone } from "./Icone";

/** panneau(titre, contenu, unite, droite, cls) */
export function Panneau({ titre, unite, droite, cls, children, id }: { titre: React.ReactNode; unite?: React.ReactNode; droite?: React.ReactNode; cls?: string; children: React.ReactNode; id?: string }) {
  return (
    <section className={`pn${cls ? ` ${cls}` : ""}`} id={id}>
      <header className="pn-t">
        <b>{titre}</b>
        {unite ? <span className="pn-u">{unite}</span> : null}
        {droite ? <span className="pn-d">{droite}</span> : null}
      </header>
      <div className="pn-c">{children}</div>
    </section>
  );
}

/** kpi(libellé, valeur, unité, note, ton, sp) — version v6 de la planche : tuile Grafana, aire sous la valeur. */
export function Kpi({ lib, val, unite, note, ton = "", sp, titre }: { lib: string; val: React.ReactNode; unite?: string; note?: React.ReactNode; ton?: string; sp?: number[] | null; titre?: string }) {
  const c = ({ rouge: "#F2495C", ambre: "#FF9830", bleu: "#8C9BFF" } as Record<string, string>)[ton] ?? "#73BF69";
  return (
    <div className={`kpi st-${ton || "ok"}`} title={titre}>
      <span className="kpi-l">{lib}</span>
      <span className="kpi-v">
        <b>{val}</b>
        {unite ? <span>{unite}</span> : null}
      </span>
      {note ? <span className="kpi-n">{note}</span> : sp && sp.length > 1 ? <Aire vals={sp} c={c} /> : null}
    </div>
  );
}

/** aire(valeurs, couleur) : la courbe sous la valeur d'une tuile. */
export function Aire({ vals, c, w = 200, h = 40 }: { vals: number[]; c: string; w?: number; h?: number }) {
  const m = Math.max(...vals, 1e-9) * 1.15;
  const d = "M" + vals.map((v, i) => `${((i * w) / (vals.length - 1)).toFixed(1)},${(h - (v / m) * h).toFixed(1)}`).join(" L");
  return (
    <svg className="st-a" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <path d={`${d} L${w},${h} L0,${h} Z`} fill={c} fillOpacity=".14" />
      <path d={d} fill="none" stroke={c} strokeWidth="1.25" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** spark(valeurs, w, h) */
export function Spark({ vals, w = 120, h = 24 }: { vals: number[]; w?: number; h?: number }) {
  const m = Math.max(...vals, 1e-9) * 1.1;
  const d = "M" + vals.map((v, i) => `${((i * w) / (vals.length - 1)).toFixed(1)},${(h - (v / m) * h).toFixed(1)}`).join(" L");
  return (
    <svg className="sp" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

const PAL = ["#73BF69", "#FADE2A", "#B877D9", "#FF9830", "#4FC4CF", "#8AB8FF"];
const SENS: Record<string, string> = { ambre: "#FF9830", rouge: "#F2495C" };
export const couleurSerie = (i: number, ton?: string) => (ton && SENS[ton]) || PAL[i % PAL.length];

function pasRond(maxi: number, n = 4): number {
  const brut = Math.max(maxi, 1e-9) / n;
  const p = 10 ** Math.floor(Math.log10(brut));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= brut) return m * p;
  return 10 * p;
}
export function fmtAxe(v: number): string {
  if (v >= 1000) {
    const k = v / 1000;
    return (k === Math.round(k) ? `${k}` : k.toFixed(1).replace(".", ",")) + " k";
  }
  return v === Math.round(v) ? `${v}` : v.toFixed(1).replace(".", ",");
}

export type Serie = { nom: string; ton?: string; vals: number[] };

/** graphe(series, h, seuil, barres, xs, maxi) — version v6 de la planche (tableaux Grafana). */
export function Graphe({ series, h = 120, barres = false, xs, maxi, seuil, unite }: { series: Serie[]; h?: number; barres?: boolean; xs: string[]; maxi?: number; seuil?: number; unite?: string }) {
  const w = 600;
  const n = series[0]?.vals.length ?? 0;
  if (!n) return null;
  const m = maxi ?? (barres ? Math.max(...Array.from({ length: n }, (_, i) => series.reduce((a, s) => a + (s.vals[i] ?? 0), 0))) : Math.max(...series.flatMap((s) => s.vals)));
  // Sans aucune valeur (chargement, fenêtre vide) : échelle 0 → 1, sans graduations fractionnaires (« 0,8 »)
  // plus larges que leur colonne (comme components/projet/Graphes.tsx).
  const pas = m > 0 ? pasRond(m) : 1;
  const haut = pas * Math.max(1, Math.ceil((m || 1) / pas));
  const ticks = Array.from({ length: Math.round(haut / pas) + 1 }, (_, k) => haut - k * pas);
  const y = (v: number) => h - (v / haut) * h;
  const traces: React.ReactNode[] = [];
  if (barres) {
    const bw = w / n;
    const cumul = new Array<number>(n).fill(0);
    series.forEach((s, j) => {
      const c = couleurSerie(j, s.ton);
      s.vals.forEach((v, i) => {
        if (v > 0) traces.push(<rect key={`${j}-${i}`} x={(i * bw + 1).toFixed(1)} y={y(cumul[i] + v).toFixed(1)} width={Math.max(0, bw - 2).toFixed(1)} height={((v / haut) * h).toFixed(1)} fill={c} fillOpacity=".85" />);
        cumul[i] += v;
      });
    });
  } else {
    series.forEach((s, j) => {
      const c = couleurSerie(j, s.ton);
      const d = "M" + s.vals.map((v, i) => `${((i * w) / Math.max(1, n - 1)).toFixed(1)},${y(v).toFixed(1)}`).join(" L");
      traces.push(<path key={`a${j}`} className="aire" d={`${d} L${w},${h} L0,${h} Z`} fill={c} />, <path key={`l${j}`} className="ligne" d={d} stroke={c} />);
    });
  }
  return (
    <>
      <div className="gr">
        <div className="gr-y" style={{ height: h }}>
          {ticks.map((t) => (
            <span key={t}>
              {fmtAxe(t)}
              {unite ? ` ${unite}` : ""}
            </span>
          ))}
        </div>
        <div className="gr-z">
          <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" style={{ height: h }} aria-hidden="true">
            <g className="grille">
              {ticks.map((t) => (
                <line key={`h${t}`} x1="0" x2={w} y1={y(t).toFixed(1)} y2={y(t).toFixed(1)} />
              ))}
              {xs.map((_, k) => (
                <line key={`v${k}`} y1="0" y2={h} x1={((k * w) / Math.max(1, xs.length - 1)).toFixed(1)} x2={((k * w) / Math.max(1, xs.length - 1)).toFixed(1)} />
              ))}
            </g>
            {traces}
            {seuil !== undefined ? <line className="seuil" x1="0" x2={w} y1={y(seuil).toFixed(1)} y2={y(seuil).toFixed(1)} /> : null}
          </svg>
          <div className="gr-x">
            {xs.map((x, i) => (
              <span key={i}>{x}</span>
            ))}
          </div>
        </div>
      </div>
      <div className="gr-leg">
        {series.map((s, j) => (
          <span key={`${j}-${s.nom}`}>
            <i style={{ ["--c" as string]: couleurSerie(j, s.ton) }} />
            {s.nom}
          </span>
        ))}
      </div>
    </>
  );
}

/** pastille(texte, icone) */
export function Pastille({ icone, mono, children }: { icone?: string; mono?: boolean; children: React.ReactNode }) {
  return (
    <span className={`pa${mono ? " mono" : ""}`}>
      {icone ? <Icone nom={icone} /> : null}
      {children}
    </span>
  );
}

/** titre(h1, sous, droite) */
export function Titre({ h1, sous, droite }: { h1: React.ReactNode; sous?: React.ReactNode; droite?: React.ReactNode }) {
  return (
    <div className="tt">
      <div>
        <h1>{h1}</h1>
        {sous ? <p>{sous}</p> : null}
      </div>
      {droite ? <div className="tt-d">{droite}</div> : null}
    </div>
  );
}

/** etat(texte, ton) : puce d'état texte. */
export function Etat({ ton = "ok", children }: { ton?: "ok" | "alerte" | "panne" | "bleu" | ""; children: React.ReactNode }) {
  return (
    <span className={`et et-${ton || "n"}`}>
      <i className={`d ${ton}`} />
      {children}
    </span>
  );
}

/** vide(icone, titre, texte, action) : état vide centré. */
export function Vide({ icone, titre, texte, children }: { icone: string; titre: string; texte: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="vd">
      <span className="vd-i">
        <Icone nom={icone} />
      </span>
      <b>{titre}</b>
      <p>{texte}</p>
      {children}
    </div>
  );
}

/** squelette(n, h) */
export function Squelette({ n = 5, h = 14, gap, pouls }: { n?: number; h?: number; gap?: number; pouls?: boolean }) {
  return (
    <div className={pouls ? "sq k-pouls" : "sq"} style={gap !== undefined ? { gap } : undefined}>
      {[92, 76, 84, 60, 88, 70, 80].slice(0, n).map((w, i) => (
        <i key={i} style={{ height: h, width: `${w}%` }} />
      ))}
    </div>
  );
}

/** Panneau en attente de ses données : le cadre du panneau chargé (même en-tête, connu d'avance) et un corps de
 *  barres « squelette » de la hauteur du contenu attendu. Un nœud à part (jamais réutilisé par le contenu) : à
 *  l'arrivée des données, il est remplacé à la même place, sans rien pousser. */
export function PanneauAttente({ titre, icone, droite, cls, h, lignes = 3, children }: {
  titre: React.ReactNode; icone?: string; droite?: React.ReactNode; cls?: string; h?: number | string; lignes?: number; children?: React.ReactNode;
}) {
  return (
    <section className={`pn${cls ? ` ${cls}` : ""}`} aria-busy="true">
      <header className="pn-t">
        {icone ? <Icone nom={icone} /> : null}
        <b>{titre}</b>
        {droite ? <span className="pn-d">{droite}</span> : null}
      </header>
      <div className="pn-c k-attente k-pouls" style={h !== undefined ? { height: h } : undefined}>
        {children ?? <Squelette n={lignes} />}
      </div>
    </section>
  );
}

/** Texte « fantôme » : le texte attendu (ou un texte de même longueur), invisible sous une barre de squelette. Il
 *  passe à la ligne comme le vrai : la ligne garde sa hauteur à l'arrivée de la valeur. */
export function Fantome({ children }: { children: React.ReactNode }) {
  return (
    <span className="k-fantome k-pouls" aria-hidden="true">
      {children}
    </span>
  );
}

/** Tableau en attente : les vrais en-têtes, et `lignes` rangées fantômes de la hauteur d'une vraie rangée. */
export function TableauAttente({ entetes, lignes = 1, cls = "tb" }: { entetes: string[]; lignes?: number; cls?: string }) {
  return (
    <table className={cls} aria-busy="true">
      <thead>
        <tr>
          {entetes.map((t, i) => (
            <th key={i}>{t}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {Array.from({ length: Math.max(1, lignes) }, (_, i) => (
          <tr key={i}>
            <td colSpan={entetes.length}>
              <Fantome>{"appareil · type · ajouté · dernier usage".slice(0, 30 + ((i * 7) % 12))}</Fantome>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Graphe en attente : le même graphe (axes, hauteur, légende), sans valeurs, à la hauteur exacte du graphe chargé. */
export function GrapheAttente({ h = 120, series = 1, unite }: { h?: number; series?: number; unite?: string }) {
  return (
    <div className="k-pouls" aria-hidden="true">
      <Graphe h={h} unite={unite} xs={[" ", " ", " ", " ", " "]} series={Array.from({ length: series }, () => ({ nom: " ", vals: [0, 0] }))} />
    </div>
  );
}

const LIBELLES_PERIODE: Record<string, string> = { "1 h": "Dernière heure", "6 h": "Dernières 6 heures", "24 h": "Dernières 24 heures", "7 j": "7 derniers jours", "30 j": "30 derniers jours" };
const INTERVALLES: [string, number][] = [["Arrêt", 0], ["10 s", 10], ["30 s", 30], ["1 min", 60]];

/** periode(actif) — version v6 de la planche : sélecteur de temps Grafana (‹ fenêtre › · zoom · Actualiser · intervalle).
 *  onDecaler absent : la fenêtre ne se déplace pas (flèches désactivées) ; onActualiser absent : pas d'actualisation. */
export function Periode({ choix = ["1 h", "6 h", "24 h", "7 j"], actif, onChoix, onActualiser, decalage = 0, onDecaler }: {
  choix?: string[]; actif: string; onChoix?: (p: string) => void; onActualiser?: () => void; decalage?: number; onDecaler?: (d: number) => void; direct?: boolean;
}) {
  const [menu, setMenu] = useState<"" | "periode" | "intervalle">("");
  const [intervalle, setIntervalle] = useState(30);
  useEffect(() => {
    if (!onActualiser || !intervalle) return;
    const i = setInterval(onActualiser, intervalle * 1000);
    return () => clearInterval(i);
  }, [onActualiser, intervalle]);
  const i = choix.indexOf(actif);
  return (
    <div className="tp k-tp">
      <span className="tp-g">
        <button type="button" aria-label="Fenêtre précédente" disabled={!onDecaler} onClick={() => onDecaler?.(decalage + 1)}>
          <Icone nom="chevron-left" />
        </button>
        <button type="button" className="tp-l" aria-haspopup="listbox" aria-expanded={menu === "periode"} onClick={() => setMenu((m) => (m === "periode" ? "" : "periode"))}>
          <Icone nom="clock" />
          {LIBELLES_PERIODE[actif] ?? actif}
          {decalage ? ` · −${decalage}` : ""}
          <Icone nom="chevron-down" />
        </button>
        <button type="button" aria-label="Fenêtre suivante" disabled={!onDecaler || decalage <= 0} onClick={() => onDecaler?.(Math.max(0, decalage - 1))}>
          <Icone nom="chevron-right" />
        </button>
      </span>
      <button type="button" className="tp-b" aria-label="Élargir la fenêtre" disabled={i < 0 || i >= choix.length - 1 || !onChoix} onClick={() => onChoix?.(choix[i + 1])}>
        <Icone nom="zoom-out" />
      </button>
      <span className="tp-g">
        <button type="button" className="tp-l" onClick={onActualiser} disabled={!onActualiser}>
          <Icone nom="refresh-cw" />
          Actualiser
        </button>
        <button type="button" className="tp-l" aria-haspopup="listbox" aria-expanded={menu === "intervalle"} disabled={!onActualiser} onClick={() => setMenu((m) => (m === "intervalle" ? "" : "intervalle"))}>
          {INTERVALLES.find((x) => x[1] === intervalle)?.[0] ?? "Arrêt"}
          <Icone nom="chevron-down" />
        </button>
      </span>
      {menu ? (
        <span className={`k-menu k-tp-m${menu === "intervalle" ? " d" : ""}`} role="listbox">
          {menu === "periode"
            ? choix.map((p) => (
                <button key={p} type="button" role="option" aria-selected={p === actif} onClick={() => (onChoix?.(p), onDecaler?.(0), setMenu(""))}>
                  {LIBELLES_PERIODE[p] ?? p}
                  {p === actif ? <Icone nom="check" className="k-menu-ok" /> : null}
                </button>
              ))
            : INTERVALLES.map(([l, v]) => (
                <button key={l} type="button" role="option" aria-selected={v === intervalle} onClick={() => (setIntervalle(v), setMenu(""))}>
                  {l}
                  {v === intervalle ? <Icone nom="check" className="k-menu-ok" /> : null}
                </button>
              ))}
        </span>
      ) : null}
    </div>
  );
}

/** Nombre à la française : 1 234,5 */
export function nombre(n: number, decimales = 0): string {
  return n.toLocaleString("fr-FR", { minimumFractionDigits: decimales, maximumFractionDigits: decimales }).replace(/ /g, " ");
}
