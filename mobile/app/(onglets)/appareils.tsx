// Appareils — planche M:appareils (iOS) et M:android-appareils. Les passkeys du compte, les codes de
// secours, la liaison d'un téléphone ; et ce que les AGENTS savent de ce téléphone : une passkey ajoutée
// au compte ne signe pour un agent qu'après l'ordre core.trust.add, signé par deux appareils qu'il connaît.

import { Alert, View } from "react-native";
import { ANDROID, Ecran } from "@/components/Ecran";
import { NonLie, SessionFermee } from "@/components/Etats";
import { Icone } from "@/components/Icone";
import { BoutonA, CarteA, Droite, Erreur, Groupe, LigneA, Note, Statut, TitreA } from "@/components/Pieces";
import { useJetons } from "@/components/theme";
import { useLecture } from "@/etat/ordres";
import { useSession } from "@/etat/session";
import type { Client } from "@/lib/client.ts";
import { jour, quand } from "@/lib/format.ts";
import type { PasskeyVue } from "@/lib/types.ts";

async function lireTout(c: Client) {
  const [passkeys, codes, agents] = await Promise.all([c.passkeys(), c.codesSecours().catch(() => null), c.confianceAgents().catch(() => [])]);
  return { passkeys, codes, agents };
}

/** Type d'appareil deviné du libellé, comme la console (Appareils). */
function icone(libelle: string): string {
  if (/iphone|android|t[ée]l[ée]phone|pixel|galaxy|smartphone/i.test(libelle)) return "smartphone";
  if (/macbook|laptop|portable/i.test(libelle)) return "laptop";
  return "monitor";
}

const expliquerSecours = () =>
  Alert.alert("Codes de secours", "Ils s'affichent une seule fois, à leur création, et se recréent depuis la console : Appareils › Codes de secours. Chacun ouvre une seule session ; aucun ne signe d'ordre.");
const expliquerLiaison = () =>
  Alert.alert("Lier un autre téléphone", "Installez Kantama sur l'autre téléphone. Dans la console : Appareils › Ajouter un appareil › Lier un téléphone, puis scannez le code avec ce téléphone-là.");

export default function Appareils() {
  const j = useJetons();
  const { etat, memoire } = useSession();
  const { donnees, erreur, chargement, relire } = useLecture(lireTout, 20000);

  const titre = (p: PasskeyVue) => (p.cet_appareil ? (ANDROID ? "Ce téléphone" : "Cet iPhone") : p.libelle);
  const sous = (p: PasskeyVue) => (p.cet_appareil ? `${p.libelle} · lié le ${jour(p.cree_le)}` : `dernier usage ${quand(p.utilise_le ?? p.cree_le)}`);
  const statut = (p: PasskeyVue) => (p.suspendue_le ? <Statut texte="suspendue" ton="rouge" /> : <Statut texte="actif" ton="ok" />);

  const corps = () => {
    if (etat === "non-lie") return <NonLie />;
    if (etat === "ferme") return <SessionFermee />;
    if (etat !== "ouvert" || !donnees) return erreur ? <Erreur texte={erreur} /> : null;
    const { passkeys, codes, agents } = donnees;
    const moi = (memoire.passkey ?? "").slice(0, 16);
    const ignorent = agents.filter((a) => moi && !a.passkeys.includes(moi));
    const note = ignorent.length ? (
      <Note icone="shield">
        {`${ignorent.length > 1 ? `${ignorent.length} agents ne connaissent` : `L'agent ${ignorent[0].hote} ne connaît`} pas encore ce téléphone : il ne pourra y signer qu'après l'ordre core.trust.add, signé par deux appareils déjà connus. Dans la console : Appareils › Préparer l'ajout chez les agents.`}
      </Note>
    ) : (
      <Note icone="shield">Les agents n&apos;acceptent que ces passkeys. On ne retire jamais la dernière.</Note>
    );
    const secours = codes ? `${codes.restants} sur ${codes.total} restants${ANDROID ? "" : " · affichés une seule fois"}` : "lus dans la console";
    if (ANDROID) {
      return (
        <>
          <TitreA>{`Passkeys de confiance · ${passkeys.length}`}</TitreA>
          <CarteA style={{ paddingVertical: 4, paddingHorizontal: 12 }}>
            {passkeys.map((p) => (
              <LigneA
                key={p.id}
                glyphe={
                  <View style={{ width: 30, height: 30, borderRadius: 8, backgroundColor: j.n3, alignItems: "center", justifyContent: "center" }}>
                    <Icone nom={icone(p.libelle)} taille={17} couleur={j.t2} />
                  </View>
                }
                titre={titre(p)}
                sous={sous(p)}
                droite={statut(p)}
              />
            ))}
          </CarteA>
          <TitreA>Secours</TitreA>
          <CarteA style={{ paddingVertical: 4, paddingHorizontal: 12 }}>
            <LigneA
              glyphe={
                <View style={{ width: 30, height: 30, borderRadius: 8, backgroundColor: j.n3, alignItems: "center", justifyContent: "center" }}>
                  <Icone nom="life-buoy" taille={17} couleur={j.t2} />
                </View>
              }
              titre="Codes de secours"
              sous={secours}
              droite={<Icone nom="chevron-right" taille={18} couleur={j.t4} />}
              onPress={expliquerSecours}
            />
          </CarteA>
          {note}
        </>
      );
    }
    return (
      <>
        <Groupe titre={`Passkeys de confiance · ${passkeys.length}`} lignes={passkeys.map((p) => ({ cle: p.id, glyphe: icone(p.libelle), titre: titre(p), sous: sous(p), droite: statut(p) }))} />
        <Groupe titre="Secours" lignes={[{ glyphe: "life-buoy", titre: "Codes de secours", sous: secours, droite: <Droite chevron />, onPress: expliquerSecours }]} />
        <Groupe lignes={[{ glyphe: "qr-code", titre: "Lier un autre téléphone", sous: "Scanner le code de la console", droite: <Droite chevron />, onPress: expliquerLiaison }]} />
        {note}
      </>
    );
  };
  return (
    <Ecran
      titre="Appareils"
      onglets
      rafraichir={etat === "ouvert" ? { actif: chargement && !!donnees, onRefresh: relire } : undefined}
      pied={ANDROID && etat === "ouvert" ? <BoutonA texte="Lier un autre téléphone" niveau="contour" icone="qr-code" onPress={expliquerLiaison} /> : undefined}
    >
      {corps()}
    </Ecran>
  );
}

