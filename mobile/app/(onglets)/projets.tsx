// Projets — planche M:projets. L'app montre l'état des projets ; elle n'agit pas (les actions se préparent
// dans la console). Disponibilité et latences lues dans les sondes de l'agent ; rien d'estimé.

import { router } from "expo-router";
import { Text } from "react-native";
import { Ecran } from "@/components/Ecran";
import { NonLie, SessionFermee } from "@/components/Etats";
import { couleurEtat, Droite, Erreur, Groupe, Note, Point, Vide } from "@/components/Pieces";
import { police, useJetons } from "@/components/theme";
import { useLecture } from "@/etat/ordres";
import { useSession } from "@/etat/session";
import type { Client } from "@/lib/client.ts";
import { ilYA, ms, pourcent } from "@/lib/format.ts";

async function lireTout(c: Client) {
  const [vue, projets, alertes] = await Promise.all([c.vueEnsemble(), c.projets(), c.alertes()]);
  return { vue, projets, alertes: alertes.alertes };
}

export default function Projets() {
  const j = useJetons();
  const { etat } = useSession();
  const { donnees, erreur, chargement, relire } = useLecture(lireTout, 20000);

  const corps = () => {
    if (etat === "non-lie") return <NonLie />;
    if (etat === "ferme") return <SessionFermee />;
    if (etat !== "ouvert" || !donnees) return erreur ? <Erreur texte={erreur} /> : null;
    const { vue, projets, alertes } = donnees;
    if (!projets.length) return <Vide icone="layout-grid" titre="Aucun projet" texte="Un projet apparaît quand son agent est enrôlé depuis la console et annonce son kantama.yaml." />;
    const lignes = projets.map((p) => {
      const v = vue.projets.find((x) => x.nom === p.nom);
      const siennes = alertes.filter((a) => a.projet === p.nom && a.etat !== "sommeil");
      const panne = siennes.find((a) => a.gravite === "panne");
      const alerte = panne ?? siennes[0];
      const e = panne ? "panne" : alerte ? "alerte" : p.sondes && p.sondes.total > 0 && p.sondes.ok === p.sondes.total ? "ok" : "";
      const sous = alerte ? alerte.titre.replace(new RegExp(`^${p.nom} · `), "") : p.en_pause ? "en pause" : v?.deploye_le ? `déployé ${ilYA(v.deploye_le)}` : v?.p95_ms != null ? `p95 ${ms(v.p95_ms)}` : "aucune mesure";
      return {
        cle: p.nom,
        glyphe: <Point etat={e} />,
        titre: (
          <Text style={[police(500, 16), { color: j.t1 }]}>
            {p.libelle || p.nom}
            {v?.plateforme ? <Text style={[police(400, 13), { color: j.t4 }]}>{`  ${v.plateforme.nom}`}</Text> : null}
          </Text>
        ),
        sous: <Text style={[police(400, 13), { color: couleurEtat(j, e) }]}>{sous}</Text>,
        droite: <Droite texte={pourcent(v?.dispo)} mono chevron />,
        onPress: () => router.navigate({ pathname: "/alertes", params: { projet: p.nom } }),
        libelle: `${p.nom}, ${e === "panne" ? "panne" : e === "alerte" ? "alerte" : e === "ok" ? "sain" : "état inconnu"}, ${sous}, disponibilité ${pourcent(v?.dispo)}`,
      };
    });
    return (
      <>
        <Groupe titre={`${projets.length} projet${projets.length > 1 ? "s" : ""} · ${vue.plateformes} plateforme${vue.plateformes > 1 ? "s" : ""}`} lignes={lignes} />
        {erreur ? <Erreur texte={erreur} /> : null}
        <Note icone="eye">L&apos;app montre l&apos;état des projets ; elle n&apos;agit pas. Les actions se préparent depuis la console.</Note>
      </>
    );
  };
  return (
    <Ecran titre="Projets" onglets rafraichir={etat === "ouvert" ? { actif: chargement && !!donnees, onRefresh: relire } : undefined}>
      {corps()}
    </Ecran>
  );
}
