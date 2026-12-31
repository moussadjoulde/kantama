// Barre d'onglets de la planche : À signer, Alertes, Projets, Appareils (.tb-i iOS, .nb-a Android).
// Le compteur de « À signer » est le nombre d'ordres qui attendent la signature de CE téléphone.

import { Tabs, type BottomTabBarProps } from "expo-router/js-tabs";

import { useCallback, useEffect, useState } from "react";
import { AppState, Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ANDROID } from "@/components/Ecran";
import { Icone } from "@/components/Icone";
import { police, useJetons } from "@/components/theme";
import { useSession } from "@/etat/session";
import { aSigner } from "@/etat/ordres";

const ONGLETS = [
  { nom: "index", icone: "pen-line", texte: "À signer" },
  { nom: "alertes", icone: "bell", texte: "Alertes" },
  { nom: "projets", icone: "layout-grid", texte: "Projets" },
  { nom: "appareils", icone: "key-round", texte: "Appareils" },
];

function Barre({ state, navigateToTab, compte }: BottomTabBarProps & { compte: number }) {
  const j = useJetons();
  const bord = useSafeAreaInsets();
  const actif = state.routes[state.index]?.name;
  return (
    <View
      accessibilityRole="tablist"
      style={
        ANDROID
          ? { flexDirection: "row", height: 80 + bord.bottom, paddingTop: 12, paddingBottom: bord.bottom, backgroundColor: j.n1 }
          : { flexDirection: "row", height: 50 + Math.max(bord.bottom, 34), paddingTop: 8, paddingHorizontal: 8, borderTopWidth: 1, borderTopColor: j.b1, backgroundColor: j.barre }
      }
    >
      {ONGLETS.map((o) => {
        const on = o.nom === actif;
        const badge = o.nom === "index" && compte > 0 ? String(compte) : null;
        return (
          <Pressable
            key={o.nom}
            onPress={() => {
              const r = state.routes.find((x) => x.name === o.nom);
              if (r) navigateToTab(r.key);
            }}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            accessibilityLabel={badge ? `${o.texte}, ${badge} en attente` : o.texte}
            style={{ flex: 1, alignItems: "center", gap: ANDROID ? 4 : 3 }}
          >
            {ANDROID ? (
              <View style={{ width: 64, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center", backgroundColor: on ? j.ongletActif : "transparent" }}>
                <Icone nom={o.icone} taille={22} couleur={on ? j.bleuT : j.t3} />
                {badge ? (
                  <View style={{ position: "absolute", top: -2, right: 10, minWidth: 16, height: 16, paddingHorizontal: 4, borderRadius: 8, backgroundColor: j.compteur, alignItems: "center", justifyContent: "center" }}>
                    <Text style={[police(600, 10), { color: j.blanc }]}>{badge}</Text>
                  </View>
                ) : null}
              </View>
            ) : (
              <View>
                <Icone nom={o.icone} taille={24} couleur={on ? j.bleuT : j.t4} />
                {badge ? (
                  <View style={{ position: "absolute", top: -2, left: 13, minWidth: 17, height: 17, paddingHorizontal: 4, borderRadius: 9, backgroundColor: j.compteur, alignItems: "center", justifyContent: "center" }}>
                    <Text style={[police(600, 11), { color: j.blanc }]}>{badge}</Text>
                  </View>
                ) : null}
              </View>
            )}
            <Text style={ANDROID ? [police(on ? 600 : 500, 12), { color: on ? j.t1 : j.t3 }] : [police(500, 10.5), { color: on ? j.bleuT : j.t4 }]}>{o.texte}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export default function Onglets() {
  const { etat, appel } = useSession();
  const [compte, setCompte] = useState(0);
  const lire = useCallback(() => {
    if (etat !== "ouvert") return;
    appel((c) => c.ordres("draft"))
      .then((l) => setCompte(aSigner(l).length))
      .catch(() => undefined);
  }, [etat, appel]);
  useEffect(() => {
    lire();
    const i = setInterval(lire, 15000);
    const a = AppState.addEventListener("change", (s) => s === "active" && lire());
    return () => (clearInterval(i), a.remove());
  }, [lire]);
  return (
    <Tabs screenOptions={{ headerShown: false }} tabBar={(p) => <Barre {...p} compte={etat === "ouvert" ? compte : 0} />}>
      {ONGLETS.map((o) => (
        <Tabs.Screen key={o.nom} name={o.nom} options={{ title: o.texte }} />
      ))}
    </Tabs>
  );
}
