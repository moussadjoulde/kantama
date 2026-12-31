// Détail d'une alerte — planche M:alerte-detail. Prendre en main, mettre en sommeil : rien n'est exécuté.
import { router, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { Platform, Text, View, useWindowDimensions } from "react-native";
import { ANDROID, Ecran } from "@/components/Ecran";
import { feuilleIOS, FeuilleA } from "@/components/Feuilles";
import { Courbe } from "@/components/Marque";
import { BoutonA, BoutonIOS, Erreur, Etapes, Note, Pastille, Pastilles, type Etape } from "@/components/Pieces";
import { police, useJetons } from "@/components/theme";
import { useMaintenant } from "@/etat/ordres";
import { useSession } from "@/etat/session";
import { duree, hm, ilYA, quand } from "@/lib/format.ts";
import { estProduction, idCourt } from "@/lib/ordre.ts";
import type { AlerteVue, HistoriqueSonde, ProjetResume } from "@/lib/types.ts";

const SOMMEILS = [
  { cle: "3600", texte: "1 heure" },
  { cle: "14400", texte: "4 heures" },
  { cle: "86400", texte: "24 heures" },
  { cle: "604800", texte: "7 jours" },
];

export default function DetailAlerte() {
  const j = useJetons();
  const { width } = useWindowDimensions();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { appel, utilisateur } = useSession();
  const [a, setA] = useState<AlerteVue | null>(null);
  const [histo, setHisto] = useState<HistoriqueSonde | null>(null);
  const [projet, setProjet] = useState<ProjetResume | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [enCours, setEnCours] = useState(false);
  const [feuille, setFeuille] = useState(false);
  const t = useMaintenant(15000);

  const lire = useCallback(async () => {
    try {
      let x = (await appel((c) => c.alertes())).alertes.find((y) => y.id === id);
      x ??= (await appel((c) => c.alertes("resolues"))).alertes.find((y) => y.id === id);
      if (!x) throw new Error("Alerte inconnue.");
      setA(x);
      const sonde = typeof x.donnees.sonde === "string" ? x.donnees.sonde : null;
      if (sonde) appel((c) => c.historiqueSonde(sonde, 3600)).then(setHisto, () => undefined);
      if (x.projet) appel((c) => c.projets()).then((l) => setProjet(l.find((p) => p.nom === x!.projet) ?? null), () => undefined);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Lecture impossible.");
    }
  }, [appel, id]);
  useEffect(() => {
    lire();
  }, [lire]);

  const agir = async (f: () => Promise<AlerteVue>) => {
    setEnCours(true);
    try {
      setA(await f());
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Action impossible.");
    } finally {
      setEnCours(false);
    }
  };
  const endormir = async (cle: string | null) => {
    setFeuille(false);
    if (cle) await agir(() => appel((c) => c.endormir(id, Number(cle))));
  };
  const proposerSommeil = async () => {
    if (Platform.OS === "ios") endormir(await feuilleIOS("Mettre en sommeil", "Elle se réveille à l'échéance, ou tout de suite si elle s'aggrave.", SOMMEILS));
    else setFeuille(true);
  };

  if (!a) {
    return (
      <Ecran titreAndroid="Alerte" retour={{ texte: "Alertes" }}>
        {erreur ? <Erreur texte={erreur} /> : <Text style={[police(400, 13), { color: j.t3 }]}>Lecture de l&apos;alerte…</Text>}
      </Ecran>
    );
  }

  const env = typeof a.donnees.env === "string" ? a.donnees.env : null;
  const enLigne = !!projet?.agent?.dernier_signe && t - projet.agent.dernier_signe <= 60;
  const valeurs = (histo?.points ?? []).map((p) => (p[2] ? 0 : p[3]));
  const largeur = width - 32 - 28;
  const items: Etape[] = [
    { etat: a.gravite === "panne" ? "alerte" : "attente", titre: a.detail || a.titre, sous: `depuis ${hm(a.ouverte_le)}` },
    ...(projet?.agent
      ? [
          enLigne
            ? { etat: "ok" as const, titre: `Agent ${idCourt(projet.agent.id)} joignable`, sous: `${projet.agent.hote} · dernier signe ${ilYA(projet.agent.dernier_signe)}` }
            : { etat: "alerte" as const, titre: `Agent ${idCourt(projet.agent.id)} muet`, sous: `${projet.agent.hote} · dernier signe ${ilYA(projet.agent.dernier_signe)}` },
        ]
      : []),
    a.etat === "prise"
      ? { etat: "ok", titre: `Pris en main par ${a.prise_par === utilisateur?.nom ? "vous" : (a.prise_par ?? "un membre")}`, sous: hm(a.maj_le) }
      : a.etat === "sommeil"
        ? { etat: "ok", titre: "En sommeil", sous: a.sommeil_jusqua ? `jusqu'à ${quand(a.sommeil_jusqua)}, ou si elle s'aggrave` : "jusqu'à aggravation" }
        : a.etat === "resolue"
          ? { etat: "ok", titre: "Résolue", sous: quand(a.resolue_le) }
          : { etat: "vide", titre: "Pas encore pris en main", sous: "personne ne s'en occupe" },
  ];
  const active = a.etat !== "resolue";
  const pied = !active ? undefined : ANDROID ? (
    <>
      <BoutonA texte="Prendre en main" niveau="tonal" icone="hand" onPress={() => agir(() => appel((c) => c.prendre(id)))} enCours={enCours} desactive={a.etat === "prise"} />
      <BoutonA texte="Mettre en sommeil" niveau="refus" onPress={proposerSommeil} desactive={enCours} />
    </>
  ) : (
    <>
      <BoutonIOS texte="Prendre en main" niveau="gris" icone="hand" onPress={() => agir(() => appel((c) => c.prendre(id)))} enCours={enCours} desactive={a.etat === "prise"} />
      <BoutonIOS texte="Mettre en sommeil" niveau="texte" onPress={proposerSommeil} desactive={enCours} />
    </>
  );
  return (
    <Ecran
      titreAndroid="Alerte"
      retour={{ texte: "Alertes", onPress: () => (router.canGoBack() ? router.back() : router.replace("/alertes")) }}
      pied={pied}
      dessus={ANDROID ? <FeuilleA visible={feuille} titre="Mettre en sommeil" message="Elle se réveille à l'échéance, ou tout de suite si elle s'aggrave." choix={SOMMEILS} onChoix={endormir} /> : null}
    >
      <Text style={[police(400, 13), { color: a.gravite === "panne" ? j.rouge : j.ambre }]}>{`${a.gravite === "panne" ? "Incident" : "Alerte"} ${active ? "ouvert" : "résolu"} · ${duree(a.ouverte_le, a.resolue_le ?? undefined)}`}</Text>
      <Text accessibilityRole="header" style={[police(600, 24, { interligne: 1.2, espacement: -0.015 }), { color: j.t1, marginTop: -6 }]}>
        {a.titre}
      </Text>
      <Pastilles>
        {a.projet ? <Pastille texte={a.projet} /> : null}
        {env ? <Pastille texte={env} icone={estProduction(env) ? "lock" : undefined} /> : null}
      </Pastilles>
      {histo && valeurs.length > 1 ? (
        <View style={{ paddingTop: 12, paddingHorizontal: 14, paddingBottom: 10, borderRadius: 12, backgroundColor: j.n1 }}>
          <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 8 }}>
            <Text style={[police(500, 13), { color: j.t2 }]}>Réponses de la sonde</Text>
            <Text style={[police(500, 13), { color: j.t4 }]}>ms · 1 h</Text>
          </View>
          <Courbe valeurs={valeurs} largeur={largeur} hauteur={60} couleur={a.gravite === "panne" ? j.rouge : j.ambre} />
          <View style={{ flexDirection: "row", justifyContent: "space-between", marginTop: 6 }}>
            {[histo.debut, (histo.debut + histo.fin) / 2, histo.fin].map((x, i) => (
              <Text key={i} style={[police(400, 11, { mono: true }), { color: j.t4 }]}>
                {hm(x)}
              </Text>
            ))}
          </View>
        </View>
      ) : null}
      <Etapes items={items} />
      <Note>Sans signature, rien n&apos;est exécuté. Pour corriger, préparez l&apos;ordre depuis la console.</Note>
      {erreur ? <Erreur texte={erreur} /> : null}
    </Ecran>
  );
}
