// Lier ce téléphone — planche M:lier (↔ console C:appareil-ajout, « Lier un téléphone »).
//   1. scanner le QR de la console (kantama://lier?c=<central>&t=<ticket>), ou saisir le code à la main ;
//   2. le central renvoie un code d'appairage : le MÊME doit s'afficher dans la console ; on y approuve
//      avec la passkey de l'ordinateur ;
//   3. alors seulement le téléphone crée SA passkey (Face ID, empreinte), liée au compte ;
//   4. rappel : les agents ne la connaissent qu'après l'ordre core.trust.add, signé par deux appareils.

import { CameraView, useCameraPermissions } from "expo-camera";
import * as Device from "expo-device";
import { router } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Modal, Pressable, Text, TextInput, View } from "react-native";
import { ANDROID, Ecran } from "@/components/Ecran";
import { BoutonA, BoutonIOS, Erreur, Etapes, Heros, Note, RondIssue, type Etape } from "@/components/Pieces";
import { police, useJetons } from "@/components/theme";
import { CONFIG } from "@/etat/config";
import { activer } from "@/etat/notifications";
import { PasskeyAnnulee } from "@/etat/passkey";
import { useSession } from "@/etat/session";
import { ErreurApi } from "@/lib/client.ts";
import { codeAppairage } from "@/lib/format.ts";
import { centralAccepte, lireLien, normaliserTicket, type Lien } from "@/lib/lien.ts";
import type { Scan } from "@/lib/types.ts";

type Etat = { phase: "camera" } | { phase: "scanne"; scan: Scan; approuvee: boolean } | { phase: "fait"; notif: string } | { phase: "erreur"; message: string };

function Coins() {
  const j = useJetons();
  const c = { position: "absolute" as const, width: 38, height: 38, borderColor: j.blanc };
  return (
    <>
      <View style={[c, { top: 0, left: 0, borderTopWidth: 4, borderLeftWidth: 4, borderTopLeftRadius: 12 }]} />
      <View style={[c, { top: 0, right: 0, borderTopWidth: 4, borderRightWidth: 4, borderTopRightRadius: 12 }]} />
      <View style={[c, { bottom: 0, left: 0, borderBottomWidth: 4, borderLeftWidth: 4, borderBottomLeftRadius: 12 }]} />
      <View style={[c, { bottom: 0, right: 0, borderBottomWidth: 4, borderRightWidth: 4, borderBottomRightRadius: 12 }]} />
    </>
  );
}

export default function Lier() {
  const j = useJetons();
  const { lier, client, etat: session } = useSession();
  const [permission, demander] = useCameraPermissions();
  const [etat, setEtat] = useState<Etat>({ phase: "camera" });
  const [main, setMain] = useState(false);
  const [central, setCentral] = useState(CONFIG.central);
  const [code, setCode] = useState("");
  const [erreurSaisie, setErreurSaisie] = useState<string | null>(null);
  const occupe = useRef(false);
  const abandon = useRef(false);
  useEffect(() => () => void (abandon.current = true), []);

  const libelle = `${Device.modelName ?? (ANDROID ? "Téléphone Android" : "iPhone")}`.slice(0, 80);

  const commencer = async (lien: Lien) => {
    if (occupe.current) return;
    occupe.current = true;
    try {
      await lier(lien, libelle, {
        surCode: (scan) => setEtat({ phase: "scanne", scan, approuvee: false }),
        surEtat: (e) => e.etat === "approuvee" && setEtat((x) => (x.phase === "scanne" ? { ...x, approuvee: true } : x)),
        abandon: () => abandon.current,
      });
      setEtat({ phase: "fait", notif: "activation…" });
    } catch (e) {
      const m = e instanceof PasskeyAnnulee ? "Création de la passkey annulée : le téléphone n'est pas lié. Affichez un nouveau code dans la console." : e instanceof ErreurApi || e instanceof Error ? e.message : "Liaison impossible.";
      setEtat({ phase: "erreur", message: m });
    } finally {
      occupe.current = false;
    }
  };

  // Une fois lié : notifications (jeton Expo enregistré au central, attaché à la passkey du téléphone).
  useEffect(() => {
    if (etat.phase !== "fait" || etat.notif !== "activation…" || session !== "ouvert" || !client) return;
    activer(client)
      .then((r) => setEtat({ phase: "fait", notif: r.actives ? "activées" : (r.raison ?? "non activées") }))
      .catch((e) => setEtat({ phase: "fait", notif: e instanceof Error ? e.message : "non activées" }));
  }, [etat, session, client]);

  const scanner = ({ data }: { data: string }) => {
    if (etat.phase !== "camera" || occupe.current) return;
    const lien = lireLien(data, CONFIG.domaine, CONFIG.httpLocal);
    if (!lien) return setEtat({ phase: "erreur", message: CONFIG.domaine ? `Ce code n'est pas un code de liaison Kantama pour ${CONFIG.domaine}.` : "Ce code n'est pas un code de liaison Kantama." });
    commencer(lien);
  };

  const valider = () => {
    const c = centralAccepte(central, CONFIG.domaine, CONFIG.httpLocal);
    const t = normaliserTicket(code);
    if (!c) return setErreurSaisie(CONFIG.domaine ? `Adresse attendue : https://${CONFIG.domaine}` : "Adresse attendue : https://…");
    if (!t) return setErreurSaisie("Code attendu : 12 caractères, comme XXXX-XXXX-XXXX.");
    setErreurSaisie(null);
    setMain(false);
    commencer({ central: c, ticket: t });
  };

  const etapes: Etape[] =
    etat.phase === "scanne"
      ? [
          { etat: "ok", titre: "Code scanné", sous: `${etat.scan.nom ?? "compte"}${etat.scan.espace ? ` · espace ${etat.scan.espace}` : ""}` },
          etat.approuvee
            ? { etat: "ok", titre: "Approuvé dans la console", sous: "création de la passkey de ce téléphone" }
            : { etat: "cours", titre: "Approuvez dans la console", sous: `le code ${codeAppairage(etat.scan.code)} doit s'y afficher` },
          { etat: etat.approuvee ? "cours" : "vide", titre: "Passkey de ce téléphone", sous: ANDROID ? "empreinte ou code du téléphone" : "Face ID ou code du téléphone" },
          { etat: "vide", titre: "Deux appareils de confiance signent l'ajout", sous: "chez chaque agent (core.trust.add)" },
        ]
      : [
          { etat: "ok", titre: "Ouvrez la console sur l'ordinateur", sous: "Appareils › Ajouter un appareil" },
          { etat: "cours", titre: "Scannez le code", sous: "il expire 5 minutes après son affichage" },
          { etat: "vide", titre: "Deux appareils de confiance signent l'ajout", sous: "chez chaque agent (core.trust.add)" },
        ];

  const fermer = () => (router.canGoBack() ? router.back() : router.replace("/"));

  if (etat.phase === "fait") {
    return (
      <Ecran titre="Téléphone lié" titreAndroid="Téléphone lié" pied={ANDROID ? <BoutonA texte="Terminé" niveau="tonal" onPress={() => router.replace("/")} /> : <BoutonIOS texte="Terminé" niveau="gris" onPress={() => router.replace("/")} />}>
        <Heros glyphe={<RondIssue ton="ok" />} titre="Téléphone lié" texte="Sa passkey est enregistrée au compte. Elle ne quitte jamais ce téléphone." />
        <Etapes
          items={[
            { etat: "ok", titre: "Passkey de ce téléphone", sous: "créée et vérifiée par le central" },
            { etat: etat.notif === "activées" ? "ok" : "vide", titre: "Notifications", sous: etat.notif },
            { etat: "vide", titre: "Deux appareils de confiance signent l'ajout", sous: "chez chaque agent (core.trust.add)" },
          ]}
        />
        <Note icone="shield">
          Les agents ne connaissent pas encore ce téléphone. Dans la console : Appareils › Préparer l&apos;ajout chez les agents ; deux appareils qu&apos;ils connaissent déjà signent l&apos;ordre core.trust.add. Ensuite seulement, ce téléphone pourra signer.
        </Note>
      </Ecran>
    );
  }

  return (
    <Ecran
      titre="Lier ce téléphone"
      titreAndroid="Lier ce téléphone"
      retour={{ texte: "Appareils", onPress: fermer }}
      pied={
        etat.phase === "camera" ? (
          ANDROID ? (
            <BoutonA texte="Saisir le code à la main" niveau="refus" icone="keyboard" onPress={() => setMain(true)} />
          ) : (
            <BoutonIOS texte="Saisir le code à la main" niveau="texte" onPress={() => setMain(true)} />
          )
        ) : etat.phase === "erreur" ? (
          ANDROID ? (
            <BoutonA texte="Réessayer" niveau="tonal" onPress={() => setEtat({ phase: "camera" })} />
          ) : (
            <BoutonIOS texte="Réessayer" niveau="gris" onPress={() => setEtat({ phase: "camera" })} />
          )
        ) : undefined
      }
      dessus={
        <Modal visible={main} transparent animationType="fade" onRequestClose={() => setMain(false)}>
          <View style={{ flex: 1, backgroundColor: j.voile, justifyContent: "center", padding: 16 }}>
            <View style={{ gap: 10, padding: 16, borderRadius: 14, backgroundColor: j.n1 }}>
              <Text style={[police(600, 17), { color: j.t1 }]}>Saisir le code à la main</Text>
              <Text style={[police(400, 13), { color: j.t3 }]}>Adresse de Kantama</Text>
              <TextInput value={central} onChangeText={setCentral} autoCapitalize="none" autoCorrect={false} keyboardType="url" accessibilityLabel="Adresse de Kantama" placeholder="https://…" placeholderTextColor={j.t4} style={[police(400, 15, { mono: true }), { height: 44, paddingHorizontal: 12, borderRadius: 10, backgroundColor: j.n2, color: j.t1 }]} />
              <Text style={[police(400, 13), { color: j.t3 }]}>Code affiché sous le QR</Text>
              <TextInput value={code} onChangeText={setCode} autoCapitalize="characters" autoCorrect={false} accessibilityLabel="Code de liaison" placeholder="XXXX-XXXX-XXXX" placeholderTextColor={j.t4} style={[police(500, 17, { mono: true }), { height: 44, paddingHorizontal: 12, borderRadius: 10, backgroundColor: j.n2, color: j.t1 }]} />
              {erreurSaisie ? <Erreur texte={erreurSaisie} /> : null}
              <View style={{ flexDirection: "row", gap: 8, marginTop: 4 }}>
                <Pressable onPress={() => setMain(false)} accessibilityRole="button" style={{ flex: 1, height: 44, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: j.n3 }}>
                  <Text style={[police(600, 15), { color: j.t1 }]}>Annuler</Text>
                </Pressable>
                <Pressable onPress={valider} accessibilityRole="button" style={{ flex: 1, height: 44, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: j.n3 }}>
                  <Text style={[police(600, 15), { color: j.t1 }]}>Continuer</Text>
                </Pressable>
              </View>
            </View>
          </View>
        </Modal>
      }
    >
      <View style={{ alignItems: "center", gap: 12, padding: 20, borderRadius: 16, backgroundColor: j.camFond }}>
        {etat.phase === "scanne" ? (
          <View style={{ width: 230, height: 230, alignItems: "center", justifyContent: "center", gap: 10 }} accessibilityLiveRegion="polite">
            <Text style={[police(400, 14), { color: j.camTexte }]}>Code d&apos;appairage</Text>
            <Text style={[police(560, 40, { mono: true }), { color: j.blanc }]} selectable accessibilityLabel={`Code d'appairage ${etat.scan.code.split("").join(" ")}`}>
              {codeAppairage(etat.scan.code)}
            </Text>
          </View>
        ) : (
          <View style={{ width: 230, height: 230, alignItems: "center", justifyContent: "center" }}>
            {permission?.granted && etat.phase === "camera" ? (
              <CameraView style={{ position: "absolute", left: 10, top: 10, right: 10, bottom: 10, borderRadius: 8 }} facing="back" barcodeScannerSettings={{ barcodeTypes: ["qr"] }} onBarcodeScanned={scanner} />
            ) : permission && !permission.granted ? (
              <Pressable onPress={demander} accessibilityRole="button" style={{ padding: 12 }}>
                <Text style={[police(500, 15), { color: j.blanc, textAlign: "center" }]}>{permission.canAskAgain ? "Autoriser la caméra" : "Caméra refusée : autorisez-la dans les réglages, ou saisissez le code à la main."}</Text>
              </Pressable>
            ) : null}
            <Coins />
          </View>
        )}
        <Text style={[police(400, 14), { color: j.camTexte, textAlign: "center" }]}>
          {etat.phase === "scanne" ? "Le même code doit s'afficher dans la console : approuvez-y avec la passkey de l'ordinateur." : "Visez le code affiché par la console"}
        </Text>
      </View>
      {etat.phase === "erreur" ? <Erreur texte={etat.message} /> : null}
      <Etapes items={etapes} />
    </Ecran>
  );
}
