// À signer — planche M:signer, M:signer-vide (iOS) et M:android-signer.
// Chaque ordre en attente avec son compte à rebours (bleu : il attend une signature), puis les ordres du jour
// avec leur statut écrit. Les titres sont lus dans les octets des ordres, pas dans un résumé du central.

import { router } from "expo-router";
import { Pressable, Text, View } from "react-native";
import { BoutonBarre, ANDROID, Ecran } from "@/components/Ecran";
import { NonLie, SessionFermee, useMenuSession } from "@/components/Etats";
import { Enclos } from "@/components/Marque";
import { CarteA, Droite, Erreur, Groupe, LigneA, Note, Statut, TitreA, Vide, type Ligne } from "@/components/Pieces";
import { police, useJetons } from "@/components/theme";
import { aSigner, titre, useLecture, useMaintenant } from "@/etat/ordres";
import { useSession } from "@/etat/session";
import { aujourdhui, hm } from "@/lib/format.ts";
import { compteARebours } from "@/lib/ordre.ts";
import type { OrdreVue } from "@/lib/types.ts";

function statut(o: OrdreVue): { texte: string; ton: "ok" | "neutre" | "rouge" } {
  switch (o.statut) {
    case "succeeded":
      return { texte: "exécuté", ton: "ok" };
    case "failed":
      return { texte: "échec", ton: "rouge" };
    case "refused":
      return { texte: "refusé par l'agent", ton: "neutre" };
    case "expired":
      return { texte: "expiré", ton: "neutre" };
    case "abandoned":
      return { texte: o.refus ? "refusé" : "abandonné", ton: "neutre" };
    case "draft":
      return { texte: "expiré", ton: "neutre" };
    default:
      return { texte: "en cours", ton: "neutre" };
  }
}

const fini = (o: OrdreVue) => o.statut === "succeeded" || o.statut === "waiting" || o.statut === "sent" || o.statut === "accepted";
const signataires = (o: OrdreVue) => o.signataires.map((s) => (s.moi ? (ANDROID ? "ce téléphone" : "cet iPhone") : (s.libelle ?? "un appareil"))).join(" + ");

export default function ASigner() {
  const j = useJetons();
  const { etat } = useSession();
  const menu = useMenuSession();
  const { donnees, erreur, chargement, relire } = useLecture((c) => c.ordres(), 8000);
  const t = useMaintenant();
  const ouvrir = (o: OrdreVue) => router.push({ pathname: "/ordre/[id]", params: { id: o.id } });

  const corps = () => {
    if (etat === "chargement") return null;
    if (etat === "non-lie") return <NonLie />;
    if (etat === "ferme") return <SessionFermee />;
    const tous = donnees ?? [];
    const attente = aSigner(tous, t);
    const jour = tous.filter((o) => !attente.includes(o) && aujourdhui(o.cree_le, t));
    const sous = (o: OrdreVue) => `${o.projet} · ${hm(o.cree_le)}${o.signataires.length ? ` · ${signataires(o)}` : ""}`;
    const ligneFaite = (o: OrdreVue): Ligne => {
      const s = statut(o);
      return {
        cle: o.id,
        glyphe: <Enclos part={fini(o) ? 1 : 0} taille={22} etat={fini(o) ? "signe" : "expire"} />,
        titre: titre(o),
        sous: sous(o),
        droite: <Statut texte={s.texte} ton={s.ton} />,
        onPress: () => ouvrir(o),
      };
    };
    if (!attente.length) {
      const derniers = tous.filter((o) => o.statut !== "draft").slice(0, 5);
      return (
        <>
          <Vide icone="pen-line" titre="Rien à signer" texte="Les ordres arrivent quand quelqu'un prépare une action depuis la console. Vous recevez alors une notification." />
          {erreur ? <Erreur texte={erreur} /> : null}
          {derniers.length ? <Groupe titre="Derniers ordres" lignes={derniers.map(ligneFaite)} /> : null}
        </>
      );
    }
    if (ANDROID) {
      return (
        <>
          <TitreA>En attente de votre signature</TitreA>
          {attente.map((o) => (
            <Pressable key={o.id} onPress={() => ouvrir(o)} accessibilityRole="button" accessibilityLabel={`${titre(o)}, expire dans ${compteARebours(o.expire_le - t)}`}>
              <CarteA>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
                  <Enclos part={Math.max(0, (o.expire_le - t) / 300)} taille={30} etat="vous" />
                  <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                    <Text style={[police(500, 16, { interligne: 1.3 }), { color: j.t1 }]}>{titre(o)}</Text>
                    <Text style={[police(400, 13), { color: j.t3 }]}>{`${o.projet} · ${o.env} · ${o.signees} sur ${o.requises}`}</Text>
                  </View>
                  <Text style={[police(500, 15, { mono: true }), { color: j.bleuT }]}>{compteARebours(o.expire_le - t)}</Text>
                </View>
              </CarteA>
            </Pressable>
          ))}
          {jour.length ? <TitreA>Aujourd&apos;hui</TitreA> : null}
          {jour.map((o) => {
            const s = statut(o);
            return (
              <LigneA
                key={o.id}
                glyphe={<Enclos part={fini(o) ? 1 : 0} taille={20} etat={fini(o) ? "signe" : "expire"} />}
                titre={titre(o)}
                sous={`${o.projet} · ${hm(o.cree_le)}`}
                droite={<Statut texte={s.texte} ton={s.ton} />}
                onPress={() => ouvrir(o)}
              />
            );
          })}
          {erreur ? <Erreur texte={erreur} /> : null}
          <Note icone="bell-off">Rien ne se signe depuis une notification.</Note>
        </>
      );
    }
    return (
      <>
        <Groupe
          titre="En attente de votre signature"
          lignes={attente.map((o) => ({
            cle: o.id,
            glyphe: <Enclos part={Math.max(0, (o.expire_le - t) / 300)} taille={26} etat="vous" />,
            titre: titre(o),
            sous: (
              <Text style={[police(400, 13), { color: j.t3 }]}>
                {`${o.projet} · ${o.env} · ${o.signees} sur ${o.requises} · `}
                <Text style={{ color: j.bleuT }}>{compteARebours(o.expire_le - t)}</Text>
              </Text>
            ),
            droite: <Droite chevron />,
            onPress: () => ouvrir(o),
            libelle: `${titre(o)}, expire dans ${compteARebours(o.expire_le - t)}`,
          }))}
        />
        {jour.length ? <Groupe titre="Aujourd'hui" lignes={jour.map(ligneFaite)} /> : null}
        {erreur ? <Erreur texte={erreur} /> : null}
        <Note icone="bell-off">Rien ne se signe depuis une notification : on ouvre l&apos;ordre, on le lit, puis on signe.</Note>
      </>
    );
  };

  return (
    <Ecran
      titre="À signer"
      onglets
      droite={etat === "ouvert" ? <BoutonBarre icone="ellipsis-vertical" libelle="Menu de la session" onPress={menu} /> : undefined}
      rafraichir={etat === "ouvert" ? { actif: chargement && !!donnees, onRefresh: relire } : undefined}
    >
      {corps()}
    </Ecran>
  );
}
