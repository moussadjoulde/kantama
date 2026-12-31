// Feuilles d'actions : iOS natif (ActionSheetIOS, comme .gd-as de la planche M:refuser), Android en
// feuille du bas Material (.gd-bp : rayon 28, poignée, fond n2).

import { ActionSheetIOS, Modal, Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { police, useJetons } from "./theme";

export type Choix = { texte: string; destructif?: boolean; cle: string };

/** iOS : feuille native ; renvoie la clé choisie (ou null : Annuler). */
export function feuilleIOS(titre: string, message: string, choix: Choix[]): Promise<string | null> {
  return new Promise((ok) => {
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: titre,
        message,
        options: [...choix.map((c) => c.texte), "Annuler"],
        destructiveButtonIndex: choix.map((c, i) => (c.destructif ? i : -1)).filter((i) => i >= 0),
        cancelButtonIndex: choix.length,
      },
      (i) => ok(i < choix.length ? choix[i].cle : null),
    );
  });
}

/** Android : feuille du bas. */
export function FeuilleA({ visible, titre, message, choix, onChoix }: { visible: boolean; titre: string; message: string; choix: Choix[]; onChoix: (cle: string | null) => void }) {
  const j = useJetons();
  const bord = useSafeAreaInsets();
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={() => onChoix(null)} statusBarTranslucent>
      <Pressable style={{ flex: 1, backgroundColor: j.voile }} onPress={() => onChoix(null)} accessibilityLabel="Fermer" />
      <View style={{ position: "absolute", left: 0, right: 0, bottom: 0, paddingTop: 12, paddingHorizontal: 24, paddingBottom: 24 + bord.bottom, borderTopLeftRadius: 28, borderTopRightRadius: 28, backgroundColor: j.n2, gap: 6 }}>
        <View style={{ alignSelf: "center", width: 32, height: 4, borderRadius: 2, backgroundColor: j.t5, marginBottom: 14 }} />
        <Text style={[police(400, 22), { color: j.t1 }]}>{titre}</Text>
        <Text style={[police(400, 14, { interligne: 1.4 }), { color: j.t2, marginBottom: 10 }]}>{message}</Text>
        {choix.map((c) => (
          <Pressable key={c.cle} onPress={() => onChoix(c.cle)} accessibilityRole="button" android_ripple={{ color: j.b2 }} style={{ height: 48, justifyContent: "center" }}>
            <Text style={[police(500, 15), { color: c.destructif ? j.rouge : j.t1 }]}>{c.texte}</Text>
          </Pressable>
        ))}
        <Pressable onPress={() => onChoix(null)} accessibilityRole="button" style={{ height: 40, justifyContent: "center", alignSelf: "flex-start", marginTop: 8 }}>
          <Text style={[police(500, 14), { color: j.t2 }]}>Annuler</Text>
        </Pressable>
      </View>
    </Modal>
  );
}
