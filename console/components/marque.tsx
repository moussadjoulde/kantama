"use client";
// Signes de la marque, repris à l'identique de docs/ecrans (v2 et v5) : le signe, l'enclos
// (compte à rebours d'un ordre), l'empreinte du bouton de signature et le sceau de l'ordre.

import { useEffect, useId, useState } from "react";
import { bitsSceau } from "@/lib/ordre";

const ENCLOS = "M86,39 L86,36 A22,22 0 0 0 64,14 L36,14 A22,22 0 0 0 14,36 L14,64 A22,22 0 0 0 36,86 L64,86 A22,22 0 0 0 86,64 L86,61";

export function Signe() {
  return (
    <svg className="signe" viewBox="4 4 104 92" aria-hidden="true">
      <path d={ENCLOS} fill="none" stroke="#ECEDEF" strokeWidth="15" />
      <ellipse cx="86" cy="50" rx="12.5" ry="19" fill="#7489FF" />
    </svg>
  );
}

export function Empreinte() {
  return (
    <svg className="emp" viewBox="4 4 104 92" aria-hidden="true">
      <path d={ENCLOS} fill="none" stroke="currentColor" strokeWidth="13" />
      <ellipse cx="86" cy="50" rx="12.5" ry="19" fill="currentColor" />
    </svg>
  );
}

export type EtatEnclos = "attente" | "vous" | "signe" | "expire";

/** part : 0..1 du trait ; etat : attente (empreinte en pointillé), vous, signe, expire. */
export function Enclos({ part = 1, taille = 16, etat = "attente", temps }: { part?: number; taille?: number; etat?: EtatEnclos; temps?: string }) {
  let corps: React.ReactNode;
  if (etat === "expire") {
    corps = (
      <>
        <path d={ENCLOS} fill="none" stroke="var(--t5)" strokeWidth="11" strokeDasharray="14 10" />
        <ellipse cx="86" cy="50" rx="10" ry="16" fill="none" stroke="var(--t5)" strokeWidth="5" strokeDasharray="5 6" />
      </>
    );
  } else {
    const trait = etat === "signe" ? "var(--t2)" : "var(--bleu)";
    corps = (
      <>
        <path d={ENCLOS} fill="none" stroke="var(--t5)" strokeWidth="11" />
        <path d={ENCLOS} pathLength={100} fill="none" stroke={trait} strokeWidth="11" strokeDasharray={`${(Math.max(0, Math.min(1, part)) * 100).toFixed(1)} 100`} />
        {etat === "attente" && <ellipse cx="86" cy="50" rx="10" ry="16" fill="none" stroke="var(--bleu)" strokeWidth="5" strokeDasharray="5 6" />}
        {etat === "vous" && <ellipse cx="86" cy="50" rx="10" ry="16" fill="none" stroke="var(--bleu)" strokeWidth="6" />}
        {etat === "signe" && <ellipse cx="86" cy="50" rx="12.5" ry="19" fill="var(--t2)" />}
      </>
    );
  }
  return (
    <span className={`en en-${etat}`} style={{ ["--s" as string]: `${taille}px` }}>
      <svg viewBox="4 4 104 92" aria-hidden="true">{corps}</svg>
      {temps ? <b className="en-t">{temps}</b> : null}
    </span>
  );
}

/** Sceau : 16 secteurs d'une ellipse allumés selon SHA-256(id de l'ordre). Identique sur chaque appareil. */
export function Sceau({ id, taille = 40 }: { id: string; taille?: number }) {
  const [bits, setBits] = useState<string | null>(null);
  const clip = useId().replace(/:/g, "");
  useEffect(() => {
    let vivant = true;
    bitsSceau(id).then((b) => vivant && setBits(b));
    return () => {
      vivant = false;
    };
  }, [id]);
  const secteurs = [];
  for (let i = 0; i < 16; i++) {
    const a0 = (i / 16) * 2 * Math.PI;
    const a1 = ((i + 1) / 16) * 2 * Math.PI;
    const on = bits?.[i] === "1";
    secteurs.push(
      <path key={i} d={`M50,50 L${(50 + 60 * Math.cos(a0)).toFixed(1)},${(50 + 60 * Math.sin(a0)).toFixed(1)} L${(50 + 60 * Math.cos(a1)).toFixed(1)},${(50 + 60 * Math.sin(a1)).toFixed(1)} Z`}
        fill={on ? "var(--t1)" : "var(--t5)"} opacity={on ? 0.9 : 0.5} />,
    );
  }
  return (
    <svg className="sceau" viewBox="0 0 100 100" style={{ width: Math.round(taille * 0.72), height: taille }} role="img" aria-label={`Sceau de l'ordre ${id}`}>
      <defs>
        <clipPath id={clip}>
          <ellipse cx="50" cy="50" rx="34" ry="48" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clip})`}>{bits ? secteurs : null}</g>
      <ellipse cx="50" cy="50" rx="34" ry="48" fill="none" stroke="var(--b2)" strokeWidth="2" />
      <g stroke="var(--n1)" strokeWidth="2">
        {Array.from({ length: 16 }, (_, i) => (
          <line key={i} x1="50" y1="50" x2={(50 + 60 * Math.cos((i / 16) * 2 * Math.PI)).toFixed(1)} y2={(50 + 60 * Math.sin((i / 16) * 2 * Math.PI)).toFixed(1)} />
        ))}
      </g>
    </svg>
  );
}

/** Pastille d'état de production : point vert / ambre / rouge. */
export function Point({ etat }: { etat: "ok" | "alerte" | "panne" | "" }) {
  return <i className={`d ${etat}`} aria-hidden="true" />;
}
