// Alertes — planche M:alertes (iOS) et M:android-alertes. États lus au central (D25) : ouverte, prise en
// main, en sommeil, résolue. Prendre en main ne lance rien : corriger demande toujours un ordre signé.

import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { ANDROID, Ecran } from "@/components/Ecran";
import { NonLie, SessionFermee } from "@/components/Etats";
import { Icone } from "@/components/Icone";
import { CarteA, Erreur, LigneAlerte, Note, Puces, Segment, TitreA, TitreGroupe, Vide } from "@/components/Pieces";
import { police, useJetons } from "@/components/theme";
import { useLecture } from "@/etat/ordres";
import { useSession } from "@/etat/session";
import { duree, hm, quand } from "@/lib/format.ts";
import type { AlerteVue } from "@/lib/types.ts";

export default function Alertes() {
  const j = useJetons();
  const { etat, utilisateur } = useSession();
  const { projet } = useLocalSearchParams<{ projet?: string }>();
  const [vue, setVue] = useState("ouvertes");
  const actives = useLecture((c) => c.alertes(), 15000);
  const resolues = useLecture((c) => (vue === "resolues" ? c.alertes("resolues") : Promise.resolve(null)), 0);
  const relireResolues = resolues.relire;
  useEffect(() => {
    if (vue === "resolues") relireResolues();
  }, [vue, relireResolues]);

  const ouvrir = (a: AlerteVue) => router.push({ pathname: "/alerte/[id]", params: { id: a.id } });
  const parQui = (a: AlerteVue) => (a.prise_par && a.prise_par === utilisateur?.nom ? "vous" : (a.prise_par ?? "un membre"));
  const sous = (a: AlerteVue) => {
    if (a.etat === "prise") return `Prise en main par ${parQui(a)} · ${hm(a.maj_le)}`;
    if (a.etat === "sommeil") return a.sommeil_jusqua ? `réveil ${quand(a.sommeil_jusqua)}, ou si elle s'aggrave` : "réveil si elle s'aggrave";
    if (a.etat === "resolue") return `résolue ${quand(a.resolue_le)}${a.cause === "manuelle" ? " à la main" : ""}`;
    return ANDROID ? `Depuis ${hm(a.ouverte_le)}` : `Depuis ${hm(a.ouverte_le)} · ${duree(a.ouverte_le)}`;
  };
  const droite = (a: AlerteVue) =>
    a.etat === "sommeil" ? (
      <Icone nom="moon" taille={16} couleur={j.t4} />
    ) : ANDROID ? (
      <Text style={[police(400, 13), { color: j.t4 }]}>{duree(a.ouverte_le)}</Text>
    ) : (
      <Icone nom="chevron-right" taille={16} couleur={j.t4} />
    );

  const corps = () => {
    if (etat === "non-lie") return <NonLie />;
    if (etat === "ferme") return <SessionFermee />;
    if (etat !== "ouvert") return null;
    const toutes = (actives.donnees?.alertes ?? []).filter((a) => !projet || a.projet === projet);
    const ouvertes = toutes.filter((a) => a.etat === "ouverte" || a.etat === "prise");
    const sommeil = toutes.filter((a) => a.etat === "sommeil");
    const options = [
      { cle: "ouvertes", texte: `Ouvertes · ${ouvertes.length}` },
      { cle: "sommeil", texte: `En sommeil · ${sommeil.length}` },
      { cle: "resolues", texte: "Résolues" },
    ];
    const liste = (l: AlerteVue[]) =>
      ANDROID
        ? l.map((a) => (
            <CarteA key={a.id} style={{ padding: 0, overflow: "hidden" }}>
              <LigneAlerte carte gravite={a.gravite} titre={a.titre} sous={sous(a)} droite={droite(a)} onPress={() => ouvrir(a)} />
            </CarteA>
          ))
        : l.map((a) => <LigneAlerte key={a.id} gravite={a.gravite} titre={a.titre} sous={sous(a)} droite={droite(a)} onPress={() => ouvrir(a)} />);
    const sel = vue === "ouvertes" ? ouvertes : vue === "sommeil" ? sommeil : (resolues.donnees?.alertes ?? []).filter((a) => !projet || a.projet === projet);
    return (
      <>
        {ANDROID ? <Puces options={options} actif={vue} onChange={setVue} /> : <Segment options={options} actif={vue} onChange={setVue} />}
        {projet ? <Note icone="filter">{`Projet ${projet} seulement.`}</Note> : null}
        {sel.length ? (
          <View style={{ gap: 12 }}>{liste(sel)}</View>
        ) : (
          <Vide icone="bell" titre={vue === "resolues" ? "Aucune alerte résolue" : vue === "sommeil" ? "Aucune alerte en sommeil" : "Aucune alerte ouverte"} texte="Les alertes viennent des sondes, des agents, des certificats, des exécutions, des sauvegardes et des erreurs." />
        )}
        {vue === "ouvertes" && sommeil.length ? (
          <>
            {ANDROID ? <TitreA>En sommeil</TitreA> : <TitreGroupe>En sommeil jusqu&apos;à aggravation</TitreGroupe>}
            <View style={{ gap: 12 }}>{liste(sommeil)}</View>
          </>
        ) : null}
        {actives.erreur ? <Erreur texte={actives.erreur} /> : null}
        <Note>{ANDROID ? "Prendre en main ne lance rien : corriger demande un ordre signé." : "Prendre en main ne lance rien : corriger demande toujours un ordre signé."}</Note>
      </>
    );
  };

  return (
    <Ecran titre="Alertes" onglets rafraichir={etat === "ouvert" ? { actif: actives.chargement && !!actives.donnees, onRefresh: () => (actives.relire(), resolues.relire()) } : undefined}>
      {corps()}
    </Ecran>
  );
}
