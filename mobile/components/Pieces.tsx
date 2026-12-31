// Pièces de la planche v8 (docs/ecrans/v8/commun.py, ecrans_d.py, commun.css, ecrans_d.css), une par
// classe : mêmes tailles, rayons, espacements et couleurs. Les noms de classe sont rappelés en commentaire.

import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { Icone } from "./Icone";
import { Enclos, Sceau, type EtatEnclos } from "./Marque";
import { police, useJetons, type Jetons } from "./theme";

// ── Texte ───────────────────────────────────────────────────────────────────
export function T({ children, style, lignes, selectable }: { children: ReactNode; style?: object | object[]; lignes?: number; selectable?: boolean }) {
  return (
    <Text style={style} numberOfLines={lignes} selectable={selectable}>
      {children}
    </Text>
  );
}

/** .d : point d'état de production (pastille + libellé, jamais la couleur seule). */
export function Point({ etat }: { etat: "ok" | "alerte" | "panne" | "" }) {
  const j = useJetons();
  const c = etat === "ok" ? j.vert : etat === "alerte" ? j.ambre : etat === "panne" ? j.rouge : j.t4;
  return (
    <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: c, ...(etat === "panne" ? { shadowColor: j.rouge, shadowOpacity: 0.16, shadowRadius: 3, shadowOffset: { width: 0, height: 0 } } : {}) }} />
  );
}

/** .pa : pastille (projet, environnement + cadenas). */
export function Pastille({ texte, icone }: { texte: string; icone?: string }) {
  const j = useJetons();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4, height: 22, paddingHorizontal: 7, borderWidth: 1, borderColor: j.b2, borderRadius: 4 }}>
      {icone ? <Icone nom={icone} taille={12} couleur={j.t4} /> : null}
      <Text style={[police(450, 12), { color: j.t2 }]}>{texte}</Text>
    </View>
  );
}

export function Pastilles({ children }: { children: ReactNode }) {
  return <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>{children}</View>;
}

// ── Listes groupées iOS (.gl-t, .gl, .gl-l) ──────────────────────────────────
export function TitreGroupe({ children }: { children: string }) {
  const j = useJetons();
  return <Text style={[police(400, 13, { espacement: 0.02 }), { color: j.t4, textTransform: "uppercase", paddingTop: 14, paddingHorizontal: 4, paddingBottom: 6 }]}>{children}</Text>;
}

export type Ligne = { glyphe?: ReactNode | string; titre: ReactNode; sous?: ReactNode; droite?: ReactNode; onPress?: () => void; cle?: string; libelle?: string };

export function Groupe({ lignes, titre }: { lignes: Ligne[]; titre?: string }) {
  const j = useJetons();
  return (
    <View>
      {titre ? <TitreGroupe>{titre}</TitreGroupe> : null}
      <View style={{ borderRadius: 12, backgroundColor: j.n1, overflow: "hidden" }}>
        {lignes.map((l, i) => {
          const contenu = (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 12, minHeight: 52, paddingVertical: 8, paddingHorizontal: 14, borderBottomWidth: i < lignes.length - 1 ? 1 : 0, borderBottomColor: j.b1 }}>
              {l.glyphe ? (
                <View style={{ width: 30, height: 30, borderRadius: 8, backgroundColor: j.n3, alignItems: "center", justifyContent: "center" }}>
                  {typeof l.glyphe === "string" ? <Icone nom={l.glyphe} taille={17} couleur={j.t2} /> : l.glyphe}
                </View>
              ) : null}
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                {typeof l.titre === "string" ? (
                  <Text style={[police(500, 16), { color: j.t1 }]} numberOfLines={2}>
                    {l.titre}
                  </Text>
                ) : (
                  l.titre
                )}
                {l.sous ? typeof l.sous === "string" ? <Text style={[police(400, 13), { color: j.t3 }]}>{l.sous}</Text> : l.sous : null}
              </View>
              {l.droite !== undefined ? <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>{l.droite}</View> : null}
            </View>
          );
          return l.onPress ? (
            <Pressable key={l.cle ?? i} onPress={l.onPress} accessibilityRole="button" accessibilityLabel={l.libelle} style={({ pressed }) => (pressed ? { backgroundColor: j.n2 } : null)}>
              {contenu}
            </Pressable>
          ) : (
            <View key={l.cle ?? i}>{contenu}</View>
          );
        })}
      </View>
    </View>
  );
}

/** Zone droite d'une ligne (.gl-d) : texte 15 t3, chevron 16 t5. */
export function Droite({ texte, chevron, mono, couleur }: { texte?: string; chevron?: boolean; mono?: boolean; couleur?: string }) {
  const j = useJetons();
  return (
    <>
      {texte ? <Text style={[police(400, mono ? 13 : 15, { mono }), { color: couleur ?? (mono ? j.t2 : j.t3) }]}>{texte}</Text> : null}
      {chevron ? <Icone nom="chevron-right" taille={16} couleur={j.t5} /> : null}
    </>
  );
}

/** .gd-ok-t : statut écrit (vert = exécuté, état de production) ; neutre en t4. */
export function Statut({ texte, ton }: { texte: string; ton: "ok" | "neutre" | "rouge" }) {
  const j = useJetons();
  return <Text style={[police(500, 13), { color: ton === "ok" ? j.vert : ton === "rouge" ? j.rouge : j.t4 }]}>{texte}</Text>;
}

// ── Boutons ─────────────────────────────────────────────────────────────────
export type NiveauIOS = "plein" | "gris" | "texte" | "danger" | "inactif";

/** .bi : bouton iOS. « plein » (bleu) est réservé à la signature. */
export function BoutonIOS({ texte, niveau = "gris", icone, onPress, desactive, enCours, libelle }: { texte: string; niveau?: NiveauIOS; icone?: string; onPress?: () => void; desactive?: boolean; enCours?: boolean; libelle?: string }) {
  const j = useJetons();
  const fond = { plein: j.bleuB, gris: j.n3, texte: "transparent", danger: j.dangerFond, inactif: j.n2 }[niveau];
  const couleur = { plein: j.blanc, gris: j.t1, texte: j.t2, danger: j.dangerTexte, inactif: j.t4 }[niveau];
  const inactif = desactive || niveau === "inactif" || enCours;
  return (
    <Pressable
      onPress={inactif ? undefined : onPress}
      disabled={inactif}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!inactif, busy: !!enCours }}
      accessibilityLabel={libelle ?? texte}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, width: "100%", height: niveau === "texte" ? 44 : 52, borderRadius: 14, backgroundColor: fond, opacity: pressed && !inactif ? 0.7 : 1 })}
    >
      {enCours ? <ActivityIndicator color={couleur} /> : icone ? <Icone nom={icone} taille={20} couleur={couleur} /> : null}
      <Text style={[police(600, 17), { color: couleur }]}>{texte}</Text>
    </Pressable>
  );
}

export type NiveauA = "plein" | "tonal" | "contour" | "texte" | "refus" | "off";

/** .ba : bouton Material 3. « refus » = .ba-texte.gd-ref, « off » = .ba-tonal.gd-off. */
export function BoutonA({ texte, niveau = "tonal", icone, onPress, desactive, enCours, libelle }: { texte: string; niveau?: NiveauA; icone?: string; onPress?: () => void; desactive?: boolean; enCours?: boolean; libelle?: string }) {
  const j = useJetons();
  const fond = { plein: j.bleuB, tonal: j.n3, contour: "transparent", texte: "transparent", refus: "transparent", off: j.n2 }[niveau];
  const couleur = { plein: j.blanc, tonal: j.t1, contour: j.t1, texte: j.bleuT, refus: j.t2, off: j.t4 }[niveau];
  const inactif = desactive || niveau === "off" || enCours;
  return (
    <Pressable
      onPress={inactif ? undefined : onPress}
      disabled={inactif}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!inactif, busy: !!enCours }}
      accessibilityLabel={libelle ?? texte}
      android_ripple={{ color: j.b2 }}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
        width: "100%",
        height: niveau === "texte" || niveau === "refus" ? 40 : 48,
        borderRadius: 24,
        backgroundColor: fond,
        borderWidth: niveau === "contour" ? 1 : 0,
        borderColor: j.b2,
        overflow: "hidden",
      }}
    >
      {enCours ? <ActivityIndicator color={couleur} /> : icone ? <Icone nom={icone} taille={18} couleur={couleur} /> : null}
      <Text style={[police(500, 15), { color: couleur }]}>{texte}</Text>
    </Pressable>
  );
}

/** .ca : carte Material (Android). */
export function CarteA({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const j = useJetons();
  return <View style={[{ borderRadius: 16, backgroundColor: j.n2, padding: 16 }, style]}>{children}</View>;
}

/** .gd-cl : intitulé de section Android. */
export function TitreA({ children }: { children: string }) {
  const j = useJetons();
  return <Text style={[police(500, 14), { color: j.t3, paddingTop: 10, paddingHorizontal: 4 }]}>{children}</Text>;
}

// ── États ───────────────────────────────────────────────────────────────────
export type Etape = { etat: EtatEnclos | "ok" | "cours" | "alerte" | "vide"; titre: string; sous: string };

/** .gd-et : étapes d'un parcours (signatures, transmission, exécution, reçu). */
export function Etapes({ items }: { items: Etape[] }) {
  const j = useJetons();
  return (
    <View style={{ borderRadius: 12, backgroundColor: j.n1, paddingVertical: 4, paddingHorizontal: 14 }}>
      {items.map((e, i) => (
        <View
          key={i}
          style={{ flexDirection: "row", alignItems: "center", gap: 12, minHeight: 52, borderBottomWidth: i < items.length - 1 ? 1 : 0, borderBottomColor: j.b1 }}
          accessible
          accessibilityLabel={`${e.titre}, ${e.sous}`}
        >
          <View style={{ width: 22, alignItems: "center", justifyContent: "center" }}>
            {e.etat === "signe" || e.etat === "vous" || e.etat === "attente" || e.etat === "expire" ? (
              <Enclos part={e.etat === "signe" ? 1 : e.etat === "expire" ? 0 : 0.6} taille={20} etat={e.etat} />
            ) : e.etat === "ok" ? (
              <Icone nom="check" taille={18} couleur={j.vert} />
            ) : e.etat === "cours" ? (
              <Icone nom="loader-circle" taille={18} couleur={j.t2} />
            ) : e.etat === "alerte" ? (
              <Icone nom="shield-alert" taille={18} couleur={j.rouge} />
            ) : (
              <View style={{ width: 14, height: 14, borderWidth: 1.5, borderStyle: "dashed", borderColor: j.t5, borderRadius: 7 }} />
            )}
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2, paddingVertical: 6 }}>
            <Text style={[police(500, 14), { color: e.etat === "vide" ? j.t4 : j.t1 }]}>{e.titre}</Text>
            <Text style={[police(400, 12), { color: j.t3 }]}>{e.sous}</Text>
          </View>
        </View>
      ))}
    </View>
  );
}

/** .gd-hero : grand état (exécuté, expiré, refusé…). */
export function Heros({ glyphe, titre, texte }: { glyphe: ReactNode; titre: string; texte: string }) {
  const j = useJetons();
  return (
    <View style={{ alignItems: "center", gap: 10, paddingTop: 18, paddingHorizontal: 8, paddingBottom: 6 }}>
      {glyphe}
      <Text accessibilityRole="header" style={[police(600, 26, { espacement: -0.015 }), { color: j.t1, marginTop: 6, textAlign: "center" }]}>
        {titre}
      </Text>
      <Text style={[police(400, 15, { interligne: 1.45 }), { color: j.t3, maxWidth: 310, textAlign: "center" }]}>{texte}</Text>
    </View>
  );
}

/** .gd-ok-g / .gd-x-g / .gd-r-g : rond de 76 px avec l'icône de l'issue. */
export function RondIssue({ ton }: { ton: "ok" | "x" | "r" }) {
  const j = useJetons();
  const fond = ton === "ok" ? j.okHalo : ton === "x" ? j.n3 : j.rougeHalo;
  const c = ton === "ok" ? j.vert : ton === "x" ? j.t2 : j.rouge;
  return (
    <View style={{ width: 76, height: 76, borderRadius: 38, backgroundColor: fond, alignItems: "center", justifyContent: "center" }}>
      <Icone nom={ton === "ok" ? "check" : ton === "x" ? "x" : "shield-alert"} taille={38} couleur={c} epaisseur={2} />
    </View>
  );
}

/** .gd-sc : carte du sceau de l'ordre. */
export function CarteSceau({ id, titre, sous, gris }: { id: string; titre: string; sous: string; gris?: boolean }) {
  const j = useJetons();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, paddingHorizontal: 14, borderWidth: 1, borderColor: j.b1, borderRadius: 12, backgroundColor: j.n1, opacity: gris ? 0.6 : 1 }}>
      <Sceau id={id} taille={40} />
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <Text style={[police(500, 14), { color: j.t1 }]}>{titre}</Text>
        <Text style={[police(400, 12, { mono: true }), { color: j.t3 }]} selectable>
          {sous}
        </Text>
      </View>
    </View>
  );
}

/** .vd : état vide (Supabase). */
export function Vide({ icone, titre, texte, action }: { icone: string; titre: string; texte: string; action?: ReactNode }) {
  const j = useJetons();
  return (
    <View style={{ alignItems: "center", justifyContent: "center", gap: 8, paddingVertical: 48, paddingHorizontal: 24 }}>
      <View style={{ width: 44, height: 44, borderRadius: 10, borderWidth: 1, borderColor: j.b2, backgroundColor: j.n2, alignItems: "center", justifyContent: "center", marginBottom: 6 }}>
        <Icone nom={icone} taille={20} couleur={j.t3} />
      </View>
      <Text style={[police(500, 15), { color: j.t1, textAlign: "center" }]}>{titre}</Text>
      <Text style={[police(400, 13, { interligne: 1.55 }), { color: j.t3, textAlign: "center", maxWidth: 420, marginBottom: 8 }]}>{texte}</Text>
      {action}
    </View>
  );
}

/** .gd-note : note en bas d'écran. */
export function Note({ icone = "info", children }: { icone?: string; children: ReactNode }) {
  const j = useJetons();
  return (
    <View style={{ flexDirection: "row", gap: 8, marginTop: 2, marginHorizontal: 4 }}>
      <View style={{ marginTop: 2 }}>
        <Icone nom={icone} taille={15} couleur={j.t4} />
      </View>
      <Text style={[police(400, 13, { interligne: 1.45 }), { color: j.t4, flex: 1 }]}>{children}</Text>
    </View>
  );
}

/** .gd-intro */
export function Intro({ children }: { children: ReactNode }) {
  const j = useJetons();
  return <Text style={[police(400, 15, { interligne: 1.45 }), { color: j.t2, marginHorizontal: 4 }]}>{children}</Text>;
}

/** .gd-sw : interrupteur iOS (vert quand actif : état, pas signature). */
export function Interrupteur({ actif, onChange, libelle }: { actif: boolean; onChange: (v: boolean) => void; libelle: string }) {
  const j = useJetons();
  return (
    <Pressable onPress={() => onChange(!actif)} accessibilityRole="switch" accessibilityState={{ checked: actif }} accessibilityLabel={libelle}>
      <View style={{ width: 51, height: 31, borderRadius: 16, backgroundColor: actif ? j.vert : j.n3 }}>
        <View style={{ position: "absolute", top: 2, left: actif ? 22 : 2, width: 27, height: 27, borderRadius: 14, backgroundColor: j.blanc }} />
      </View>
    </Pressable>
  );
}

/** .gd-seg : contrôle segmenté iOS. */
export function Segment({ options, actif, onChange }: { options: { cle: string; texte: string }[]; actif: string; onChange: (c: string) => void }) {
  const j = useJetons();
  return (
    <View style={{ flexDirection: "row", padding: 2, borderRadius: 9, backgroundColor: j.n2 }} accessibilityRole="tablist">
      {options.map((o) => (
        <Pressable
          key={o.cle}
          onPress={() => onChange(o.cle)}
          accessibilityRole="tab"
          accessibilityState={{ selected: o.cle === actif }}
          style={{ flex: 1, height: 30, borderRadius: 7, alignItems: "center", justifyContent: "center", backgroundColor: o.cle === actif ? j.n3 : "transparent" }}
        >
          <Text style={[police(500, 13), { color: o.cle === actif ? j.t1 : j.t3 }]}>{o.texte}</Text>
        </Pressable>
      ))}
    </View>
  );
}

/** .gd-chips : filtres Material (Android). */
export function Puces({ options, actif, onChange }: { options: { cle: string; texte: string }[]; actif: string; onChange: (c: string) => void }) {
  const j = useJetons();
  return (
    <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }} accessibilityRole="tablist">
      {options.map((o) => {
        const on = o.cle === actif;
        return (
          <Pressable
            key={o.cle}
            onPress={() => onChange(o.cle)}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            style={{ flexDirection: "row", alignItems: "center", gap: 6, height: 32, paddingHorizontal: 14, borderWidth: 1, borderColor: on ? "transparent" : j.b2, borderRadius: 8, backgroundColor: on ? j.n3 : "transparent" }}
          >
            {on ? <Icone nom="check" taille={16} couleur={j.t1} /> : null}
            <Text style={[police(500, 13), { color: on ? j.t1 : j.t2 }]}>{o.texte}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** .gd-ale : ligne d'alerte, bordée à gauche par la couleur d'état. */
export function LigneAlerte({ gravite, titre, sous, droite, onPress, carte }: { gravite: "panne" | "alerte"; titre: string; sous: string; droite: ReactNode; onPress?: () => void; carte?: boolean }) {
  const j = useJetons();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${gravite === "panne" ? "Panne" : "Alerte"} : ${titre}. ${sous}`}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingVertical: carte ? 14 : 12,
        paddingHorizontal: carte ? 16 : 14,
        borderRadius: carte ? 0 : 12,
        backgroundColor: carte ? "transparent" : pressed ? j.n2 : j.n1,
        borderLeftWidth: 3,
        borderLeftColor: gravite === "panne" ? j.rouge : j.ambre,
      })}
    >
      <Point etat={gravite} />
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <Text style={[police(500, 15), { color: j.t1 }]}>{titre}</Text>
        <Text style={[police(400, 13), { color: j.t3 }]}>{sous}</Text>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center" }}>{droite}</View>
    </Pressable>
  );
}

/** .gd-al-l : ligne de liste Android. */
export function LigneA({ glyphe, titre, sous, droite, onPress }: { glyphe: ReactNode; titre: string; sous: string; droite?: ReactNode; onPress?: () => void }) {
  const j = useJetons();
  return (
    <Pressable onPress={onPress} disabled={!onPress} accessibilityRole={onPress ? "button" : undefined} style={{ flexDirection: "row", alignItems: "center", gap: 14, minHeight: 56, paddingVertical: 6, paddingHorizontal: 4 }}>
      {glyphe}
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={[police(500, 15), { color: j.t1 }]}>{titre}</Text>
        <Text style={[police(400, 13), { color: j.t3 }]}>{sous}</Text>
      </View>
      {droite}
    </Pressable>
  );
}

/** Message d'erreur d'un écran (jamais une donnée de remplacement). */
export function Erreur({ texte }: { texte: string }) {
  const j = useJetons();
  return (
    <View accessibilityRole="alert" style={{ flexDirection: "row", gap: 7, alignItems: "flex-start" }}>
      <Icone nom="circle-x" taille={16} couleur={j.rouge} />
      <Text style={[police(400, 13, { interligne: 1.4 }), { color: j.rouge, flex: 1 }]}>{texte}</Text>
    </View>
  );
}

export function couleurEtat(j: Jetons, e: "ok" | "alerte" | "panne" | "") {
  return e === "panne" ? j.rouge : e === "alerte" ? j.ambre : j.t3;
}

export { Enclos, Sceau };
