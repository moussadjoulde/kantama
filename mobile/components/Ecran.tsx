// Cadres d'écran de la planche : ios() (barre de navigation, grand titre, contenu, pied) et android()
// (barre d'application Material 3, contenu, pied). La barre d'état et l'indicateur d'accueil sont ceux du système.

import { router } from "expo-router";
import type { ComponentRef, ReactNode, RefObject } from "react";
import { Platform, Pressable, RefreshControl, ScrollView, Text, View, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Icone } from "./Icone";
import { police, useJetons } from "./theme";

export const ANDROID = Platform.OS === "android";

export type PropsEcran = {
  /** Grand titre iOS (.in-t) et titre de la barre Android (.ab h1). */
  titre?: string;
  /** Titre Android seulement, quand il diffère (ex. « Ordre à signer »). */
  titreAndroid?: string;
  /** Retour iOS (.in-n gauche : chevron + texte) ; Android : flèche de la barre. */
  retour?: { texte: string; onPress?: () => void };
  /** Zone droite de la barre (iOS .in-n droite, Android .ab-a). */
  droite?: ReactNode;
  /** En-tête posé au début du contenu (ex. .gd-h d'un ordre sur iOS). */
  tete?: ReactNode;
  /** Pied fixe (.in-p / .an-p) : boutons d'action. */
  pied?: ReactNode;
  /** L'écran a une barre d'onglets : pied moins haut. */
  onglets?: boolean;
  children: ReactNode;
  rafraichir?: { actif: boolean; onRefresh: () => void };
  surDefilement?: (e: NativeSyntheticEvent<NativeScrollEvent>) => void;
  /** Hauteur du contenu et de la zone visible (« lire l'ordre jusqu'au bout »). */
  surTailles?: (contenu: number | null, vue: number | null) => void;
  defilement?: RefObject<ComponentRef<typeof ScrollView> | null>;
  /** Couche par-dessus l'écran (voile + feuille). */
  dessus?: ReactNode;
};

export function Ecran(p: PropsEcran) {
  return ANDROID ? <EcranAndroid {...p} /> : <EcranIOS {...p} />;
}

function Contenu({ defilement, surDefilement, surTailles, rafraichir, children, style }: Pick<PropsEcran, "defilement" | "surDefilement" | "surTailles" | "rafraichir" | "children"> & { style: object }) {
  const j = useJetons();
  return (
    <ScrollView
      ref={defilement}
      style={{ flex: 1 }}
      contentContainerStyle={style}
      onScroll={surDefilement}
      scrollEventThrottle={64}
      onContentSizeChange={surTailles ? (_, h) => surTailles(h, null) : undefined}
      onLayout={surTailles ? (e) => surTailles(null, e.nativeEvent.layout.height) : undefined}
      refreshControl={rafraichir ? <RefreshControl refreshing={rafraichir.actif} onRefresh={rafraichir.onRefresh} tintColor={j.t3} colors={[j.t3]} /> : undefined}
    >
      {children}
    </ScrollView>
  );
}

function EcranIOS(p: PropsEcran) {
  const j = useJetons();
  const bord = useSafeAreaInsets();
  return (
    <View style={{ flex: 1, backgroundColor: j.n0, paddingTop: bord.top }}>
      {p.retour || p.droite ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", height: 44, paddingHorizontal: 16 }}>
          {p.retour ? (
            <Pressable onPress={p.retour.onPress ?? (() => router.back())} accessibilityRole="button" accessibilityLabel={`Retour : ${p.retour.texte}`} style={{ flexDirection: "row", alignItems: "center", gap: 4 }} hitSlop={8}>
              <Icone nom="chevron-left" taille={22} couleur={j.bleuT} />
              <Text style={[police(400, 17), { color: j.bleuT }]}>{p.retour.texte}</Text>
            </Pressable>
          ) : (
            <View />
          )}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>{p.droite}</View>
        </View>
      ) : null}
      {p.titre ? (
        <Text accessibilityRole="header" style={[police(700, 34, { interligne: 1.15, espacement: -0.02 }), { color: j.t1, marginTop: 2, paddingHorizontal: 20, paddingBottom: 8 }]}>
          {p.titre}
        </Text>
      ) : null}
      {p.tete ? <View style={{ paddingHorizontal: 16 }}>{p.tete}</View> : null}
      <Contenu defilement={p.defilement} surDefilement={p.surDefilement} surTailles={p.surTailles} rafraichir={p.rafraichir} style={{ gap: 12, paddingTop: 8, paddingHorizontal: 16, paddingBottom: 16 }}>
        {p.children}
      </Contenu>
      {p.pied ? <View style={{ gap: 8, paddingTop: 12, paddingHorizontal: 16, paddingBottom: p.onglets ? 12 : Math.max(bord.bottom, 12) + 8 }}>{p.pied}</View> : null}
      {p.dessus}
    </View>
  );
}

function EcranAndroid(p: PropsEcran) {
  const j = useJetons();
  const bord = useSafeAreaInsets();
  return (
    <View style={{ flex: 1, backgroundColor: j.n0, paddingTop: bord.top }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 16, height: 64, paddingHorizontal: 16 }}>
        {p.retour ? (
          <Pressable onPress={p.retour.onPress ?? (() => router.back())} accessibilityRole="button" accessibilityLabel={`Retour : ${p.retour.texte}`} hitSlop={12}>
            <Icone nom="arrow-left" taille={24} couleur={j.t1} />
          </Pressable>
        ) : null}
        <Text accessibilityRole="header" style={[police(400, 22), { color: j.t1, flex: 1 }]} numberOfLines={1}>
          {p.titreAndroid ?? p.titre ?? ""}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 16 }}>{p.droite}</View>
      </View>
      <Contenu defilement={p.defilement} surDefilement={p.surDefilement} surTailles={p.surTailles} rafraichir={p.rafraichir} style={{ gap: 12, paddingTop: 4, paddingHorizontal: 16, paddingBottom: 16 }}>
        {p.children}
      </Contenu>
      {p.pied ? <View style={{ gap: 8, paddingTop: 12, paddingHorizontal: 16, paddingBottom: p.onglets ? 16 : Math.max(bord.bottom, 16) }}>{p.pied}</View> : null}
      {p.dessus}
    </View>
  );
}

/** Bouton d'icône de barre (ellipsis, etc.), iOS : bleu de la barre ; Android : t2. */
export function BoutonBarre({ icone, libelle, onPress }: { icone: string; libelle: string; onPress: () => void }) {
  const j = useJetons();
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={libelle} hitSlop={10}>
      <Icone nom={icone} taille={22} couleur={ANDROID ? j.t2 : j.bleuT} />
    </Pressable>
  );
}
