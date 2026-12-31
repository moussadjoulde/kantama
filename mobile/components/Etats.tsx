// États de session communs aux onglets : téléphone pas encore lié, session fermée, et le menu « ⋮ ».
import { router } from "expo-router";
import { useState } from "react";
import { ActionSheetIOS, Alert, Platform } from "react-native";
import { ErreurApi } from "@/lib/client.ts";
import { PasskeyAnnulee } from "@/etat/passkey";
import { useSession } from "@/etat/session";
import { ANDROID } from "./Ecran";
import { BoutonA, BoutonIOS, Erreur, Vide } from "./Pieces";

export function NonLie() {
  const lier = () => router.push("/lier");
  return (
    <Vide
      icone="smartphone"
      titre="Ce téléphone n'est pas lié"
      texte="Dans la console, sur l'ordinateur : Appareils › Ajouter un appareil › Lier un téléphone. Puis scannez le code avec ce téléphone."
      action={ANDROID ? <BoutonA texte="Lier ce téléphone" niveau="contour" icone="qr-code" onPress={lier} /> : <BoutonIOS texte="Lier ce téléphone" niveau="gris" icone="qr-code" onPress={lier} />}
    />
  );
}

export function SessionFermee() {
  const { ouvrir, memoire } = useSession();
  const [enCours, setEnCours] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);
  const ouvrirSession = async () => {
    setEnCours(true);
    setErreur(null);
    try {
      await ouvrir();
    } catch (e) {
      setErreur(e instanceof PasskeyAnnulee ? "Ouverture annulée." : e instanceof ErreurApi || e instanceof Error ? e.message : "Ouverture impossible.");
    } finally {
      setEnCours(false);
    }
  };
  const texte = enCours ? "En attente du téléphone…" : "Ouvrir avec ma passkey";
  return (
    <>
      <Vide
        icone="key-round"
        titre="Session fermée"
        texte={`Ce téléphone est lié${memoire.nom ? ` au compte de ${memoire.nom}` : ""}. Ouvrez la session avec sa passkey pour voir les ordres et les alertes.`}
        action={
          ANDROID ? (
            <BoutonA texte={texte} niveau="tonal" icone="key-round" enCours={enCours} onPress={ouvrirSession} />
          ) : (
            <BoutonIOS texte={texte} niveau="gris" icone="key-round" enCours={enCours} onPress={ouvrirSession} />
          )
        }
      />
      {erreur ? <Erreur texte={erreur} /> : null}
    </>
  );
}

/** Menu « ⋮ » de la barre : fermer la session de ce téléphone (la passkey reste liée). */
export function useMenuSession(): () => void {
  const { fermer, memoire, etat } = useSession();
  return () => {
    const titre = memoire.nom ? `${memoire.nom}${memoire.espace ? ` · ${memoire.espace}` : ""}` : "Kantama";
    if (etat !== "ouvert") return;
    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions(
        { title: titre, message: "La passkey de ce téléphone reste liée ; vous rouvrirez la session avec elle.", options: ["Fermer la session", "Annuler"], destructiveButtonIndex: 0, cancelButtonIndex: 1 },
        (i) => i === 0 && fermer(),
      );
    } else {
      Alert.alert(titre, "La passkey de ce téléphone reste liée ; vous rouvrirez la session avec elle.", [
        { text: "Annuler", style: "cancel" },
        { text: "Fermer la session", style: "destructive", onPress: () => fermer() },
      ]);
    }
  };
}
