// Signes de la marque, tracés comme la planche (docs/ecrans/v5/generer.py : enclos(), sceau()).
//   Enclos : compte à rebours dessiné comme le signe ; l'enclos se vide avec le temps, l'empreinte attend
//            (bleue creuse : « vous » ; en pointillé : « attente » ; pleine grise : « signé » ; enclos coupé : « expiré »).
//   Sceau  : 16 secteurs d'une ellipse, allumés selon les 16 premiers bits de SHA-256(id) : le même sur chaque appareil.

import { memo } from "react";
import { Text, View } from "react-native";
import Svg, { ClipPath, Defs, Ellipse, G, Line, Path } from "react-native-svg";
import { bitsSceau } from "@/lib/ordre.ts";
import { police, useJetons } from "./theme";

export const ENCLOS = "M86,39 L86,36 A22,22 0 0 0 64,14 L36,14 A22,22 0 0 0 14,36 L14,64 A22,22 0 0 0 36,86 L64,86 A22,22 0 0 0 86,64 L86,61";
/** Longueur du tracé de l'enclos dans le repère 100 (pour dessiner une part, comme pathLength="100"). */
const LONGUEUR = 3 * 28 + 2 * 3 + 2 * Math.PI * 22; // trois côtés droits, deux amorces de 3, quatre quarts de cercle

export type EtatEnclos = "attente" | "vous" | "signe" | "expire";

export const Enclos = memo(function Enclos({ part = 1, taille = 16, etat = "attente", temps, tailleTemps = 13, blanc }: { part?: number; taille?: number; etat?: EtatEnclos; temps?: string; tailleTemps?: number; blanc?: boolean }) {
  const j = useJetons();
  const piste = blanc ? "rgba(255,255,255,.3)" : j.t5;
  const trait = blanc ? j.blanc : etat === "signe" ? j.t2 : j.bleu;
  const emp = blanc ? j.blanc : j.bleu;
  const h = taille * 0.885;
  const dash = `${(part * LONGUEUR).toFixed(1)} ${LONGUEUR.toFixed(1)}`;
  return (
    <View style={{ width: taille, height: h, alignItems: "center", justifyContent: "center" }}>
      <Svg width={taille} height={h} viewBox="4 4 104 92">
        {etat === "expire" ? (
          <>
            <Path d={ENCLOS} fill="none" stroke={j.t5} strokeWidth={11} strokeDasharray="14 10" />
            <Ellipse cx={86} cy={50} rx={10} ry={16} fill="none" stroke={j.t5} strokeWidth={5} strokeDasharray="5 6" />
          </>
        ) : (
          <>
            <Path d={ENCLOS} fill="none" stroke={piste} strokeWidth={11} />
            {part > 0 ? <Path d={ENCLOS} fill="none" stroke={trait} strokeWidth={11} strokeDasharray={dash} /> : null}
            {etat === "attente" ? <Ellipse cx={86} cy={50} rx={10} ry={16} fill="none" stroke={emp} strokeWidth={5} strokeDasharray="5 6" /> : null}
            {etat === "vous" ? <Ellipse cx={86} cy={50} rx={10} ry={16} fill="none" stroke={emp} strokeWidth={6} /> : null}
            {etat === "signe" ? <Ellipse cx={86} cy={50} rx={12.5} ry={19} fill={j.t2} /> : null}
          </>
        )}
      </Svg>
      {temps ? (
        <View style={{ position: "absolute", left: 0, right: "10%", top: 0, bottom: 0, alignItems: "center", justifyContent: "center" }}>
          <Text style={[police(560, tailleTemps, { mono: true }), { color: etat === "expire" ? j.t4 : j.t1 }]}>{temps}</Text>
        </View>
      ) : null}
    </View>
  );
});

export const Sceau = memo(function Sceau({ id, taille = 40 }: { id: string; taille?: number }) {
  const j = useJetons();
  const bits = bitsSceau(id);
  const secteurs = [...bits].map((b, i) => {
    const a0 = (i / 16) * 2 * Math.PI;
    const a1 = ((i + 1) / 16) * 2 * Math.PI;
    const d = `M50,50 L${(50 + 60 * Math.cos(a0)).toFixed(1)},${(50 + 60 * Math.sin(a0)).toFixed(1)} L${(50 + 60 * Math.cos(a1)).toFixed(1)},${(50 + 60 * Math.sin(a1)).toFixed(1)} Z`;
    return <Path key={i} d={d} fill={b === "1" ? j.t1 : j.t5} opacity={b === "1" ? 0.9 : 0.5} />;
  });
  const cid = `s${id.slice(-6).replace(/[^A-Za-z0-9]/g, "")}`;
  return (
    <Svg width={Math.round(taille * 0.72)} height={taille} viewBox="0 0 100 100" accessibilityLabel="Sceau de l'ordre">
      <Defs>
        <ClipPath id={cid}>
          <Ellipse cx={50} cy={50} rx={34} ry={48} />
        </ClipPath>
      </Defs>
      <G clipPath={`url(#${cid})`}>{secteurs}</G>
      <Ellipse cx={50} cy={50} rx={34} ry={48} fill="none" stroke={j.b2} strokeWidth={2} />
      <G stroke={j.n1} strokeWidth={2}>
        {Array.from({ length: 16 }, (_, i) => (
          <Line key={i} x1={50} y1={50} x2={50 + 60 * Math.cos((i / 16) * 2 * Math.PI)} y2={50 + 60 * Math.sin((i / 16) * 2 * Math.PI)} />
        ))}
      </G>
    </Svg>
  );
});

/** Petite courbe (spark de la planche) : valeurs → tracé. */
export function Courbe({ valeurs, largeur, hauteur, couleur }: { valeurs: number[]; largeur: number; hauteur: number; couleur: string }) {
  if (valeurs.length < 2) return <View style={{ width: largeur, height: hauteur }} />;
  const max = Math.max(...valeurs, 1);
  const pas = largeur / (valeurs.length - 1);
  const d = valeurs.map((v, i) => `${i ? "L" : "M"}${(i * pas).toFixed(1)},${(hauteur - (v / max) * (hauteur - 2) - 1).toFixed(1)}`).join(" ");
  return (
    <Svg width={largeur} height={hauteur}>
      <Path d={d} fill="none" stroke={couleur} strokeWidth={1.5} />
    </Svg>
  );
}
