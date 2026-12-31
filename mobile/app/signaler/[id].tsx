// « Je n'ai pas demandé cela » — planche M:signaler, puis M:refuse-signale.
// Refuse l'ordre, ouvre une alerte « panne » (webhook de l'espace, téléphones liés) et, si l'interrupteur
// est laissé actif, SUSPEND au central chaque passkey qui l'avait déjà signé : elle n'ouvre plus de session
// et ses signatures ne sont plus relayées, jusqu'à ce que deux autres appareils de confiance la réactivent.
// Il n'y a ni SMS ni e-mail : l'alerte part par les canaux qui existent (D26).

import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { TextInput } from "react-native";
import { ANDROID, Ecran } from "@/components/Ecran";
import { BoutonA, BoutonIOS, Erreur, Etapes, Groupe, Heros, Interrupteur, Intro, Note, RondIssue, TitreGroupe } from "@/components/Pieces";
import { police, useJetons } from "@/components/theme";
import { useSession } from "@/etat/session";
import { hms } from "@/lib/format.ts";
import { idCourt } from "@/lib/ordre.ts";
import type { OrdreVue, RefusVue } from "@/lib/types.ts";

export default function Signaler() {
  const j = useJetons();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { appel, utilisateur, memoire } = useSession();
  const [ordre, setOrdre] = useState<OrdreVue | null>(null);
  const [suspendre, setSuspendre] = useState(true);
  const [remarque, setRemarque] = useState("");
  const [fait, setFait] = useState<RefusVue | null>(null);
  const [enCours, setEnCours] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);

  useEffect(() => {
    appel((c) => c.ordre(id)).then(setOrdre, (e) => setErreur(e instanceof Error ? e.message : "Lecture impossible."));
  }, [appel, id]);

  const proprietaire = fait?.proprietaire ?? utilisateur?.nom ?? memoire.nom ?? "Le propriétaire";
  const signataires = (ordre?.signataires ?? []).filter((s) => !s.moi);
  const nomSignataire = signataires.map((s) => s.libelle ?? "un appareil").join(", ");

  if (fait) {
    const suspendues = fait.suspendues;
    const pied = ANDROID ? (
      <>
        <BoutonA texte="Voir les appareils" niveau="tonal" icone="key-round" onPress={() => router.replace("/appareils")} />
        <BoutonA texte="Fermer" niveau="refus" onPress={() => router.replace("/")} />
      </>
    ) : (
      <>
        <BoutonIOS texte="Voir les appareils" niveau="gris" icone="key-round" onPress={() => router.replace("/appareils")} />
        <BoutonIOS texte="Fermer" niveau="texte" onPress={() => router.replace("/")} />
      </>
    );
    return (
      <Ecran titreAndroid="Refusé et signalé" pied={pied}>
        <Heros
          glyphe={<RondIssue ton="r" />}
          titre="Refusé et signalé"
          texte={
            suspendues.length
              ? `Le propriétaire est alerté et la passkey ${suspendues.length > 1 ? "des appareils" : "du"} ${suspendues.map((x) => x.libelle).join(", ")} est suspendue. Aucun ordre ne peut plus en partir.`
              : "Le propriétaire est alerté. Aucune passkey n'a été suspendue."
          }
        />
        <Etapes
          items={[
            { etat: "ok", titre: "Ordre refusé", sous: `${idCourt(fait.id)} · ${hms(fait.refus?.at)}` },
            { etat: "ok", titre: `${proprietaire} alerté`, sous: "alerte ouverte · webhook de l'espace et téléphones liés" },
            ...suspendues.map((x) => ({ etat: "alerte" as const, titre: `Passkey « ${x.libelle} » suspendue`, sous: "réactivation : deux appareils de confiance" })),
            { etat: "ok", titre: "Inscrit dans l'activité", sous: `chaîne vérifiable${fait.bloc ? ` · bloc ${fait.bloc}` : ""}` },
          ]}
        />
      </Ecran>
    );
  }

  const envoyer = async () => {
    setEnCours(true);
    setErreur(null);
    try {
      setFait(await appel((c) => c.refuser(id, { signaler: true, suspendre: suspendre && signataires.length > 0, remarque })));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Signalement impossible.");
    } finally {
      setEnCours(false);
    }
  };
  const pied = ANDROID ? (
    <>
      <BoutonA texte="Refuser et signaler" niveau="tonal" icone="shield-alert" onPress={envoyer} enCours={enCours} desactive={!ordre || ordre.statut !== "draft"} />
      <BoutonA texte="Annuler" niveau="refus" onPress={() => router.back()} />
    </>
  ) : (
    <>
      <BoutonIOS texte="Refuser et signaler" niveau="danger" icone="shield-alert" onPress={envoyer} enCours={enCours} desactive={!ordre || ordre.statut !== "draft"} />
      <BoutonIOS texte="Annuler" niveau="texte" onPress={() => router.back()} />
    </>
  );
  return (
    <Ecran titre="Je n'ai pas demandé cela" titreAndroid="Je n'ai pas demandé cela" retour={{ texte: "Ordre" }} pied={pied}>
      <Intro>
        {signataires.length
          ? `Si vous n'êtes pas à l'origine de cet ordre, quelqu'un a peut-être accès ${signataires.length > 1 ? "à ces appareils" : `au ${nomSignataire}`}. Kantama va :`
          : "Si vous n'êtes pas à l'origine de cet ordre, quelqu'un a peut-être accès à votre compte. Kantama va :"}
      </Intro>
      <Groupe
        titre="Ce qui va se passer"
        lignes={[
          { glyphe: "circle-x", titre: "Refuser l'ordre", sous: "Il ne pourra plus être signé" },
          { glyphe: "bell-ring", titre: "Alerter le propriétaire", sous: `${proprietaire} · alerte, webhook et téléphones liés` },
          ...(signataires.length
            ? [
                {
                  glyphe: "circle-pause",
                  titre: `Suspendre la passkey ${signataires.length > 1 ? "des appareils" : "du"} ${nomSignataire}`,
                  sous: "Aucun ordre n'en part plus",
                  droite: <Interrupteur actif={suspendre} onChange={setSuspendre} libelle="Suspendre la passkey" />,
                },
              ]
            : []),
        ]}
      />
      <TitreGroupe>Ce que vous avez remarqué (facultatif)</TitreGroupe>
      <TextInput
        value={remarque}
        onChangeText={setRemarque}
        multiline
        maxLength={500}
        placeholder="Par exemple : je n'étais pas devant l'ordinateur."
        placeholderTextColor={j.t4}
        accessibilityLabel="Ce que vous avez remarqué"
        style={[police(400, 15, { interligne: 1.4 }), { minHeight: 72, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 12, backgroundColor: j.n1, color: j.t1, textAlignVertical: "top" }]}
      />
      {signataires.length ? <Note>La passkey reste suspendue jusqu&apos;à ce que deux appareils de confiance la réactivent.</Note> : null}
      {ordre && ordre.statut !== "draft" ? <Erreur texte="Cet ordre n'attend plus de signature : il ne peut plus être refusé." /> : null}
      {erreur ? <Erreur texte={erreur} /> : null}
    </Ecran>
  );
}
