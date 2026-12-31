// Pièces de la relecture d'un ordre (planche ecrans_d.py : tete, entete, montant, lignes, signatures,
// nombres, maintien, bande, commande). Tout ce qu'elles affichent vient des octets signés, décodés sur le
// téléphone (lib/ordre.ts) ; la déclaration (kantama.yaml) ne fournit que les libellés et la commande.

import * as Haptics from "expo-haptics";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { appuyer, atteint, nouveauMaintien, progression, relacher, type EtatMaintien } from "@/lib/maintien.ts";
import { ANDROID } from "./Ecran";
import { Icone } from "./Icone";
import { Enclos, Sceau } from "./Marque";
import { CarteA, Pastille, Pastilles } from "./Pieces";
import { police, useJetons } from "./theme";

/** .gd-h : fermer + compte à rebours (.m-cap ; gris une fois expiré). */
export function TeteOrdre({ part, temps, expire, onFermer }: { part: number; temps: string; expire?: boolean; onFermer: () => void }) {
  const j = useJetons();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingTop: 4, paddingBottom: 2 }}>
      <Pressable onPress={onFermer} accessibilityRole="button" accessibilityLabel="Fermer" hitSlop={8} style={{ width: 34, height: 34, borderRadius: 17, backgroundColor: j.n2, alignItems: "center", justifyContent: "center" }}>
        <Icone nom="x" couleur={j.t2} />
      </Pressable>
      <Capsule part={part} temps={temps} expire={expire} />
    </View>
  );
}

/** .m-cap (iOS) / .gd-cap-a (Android) : temps restant pour signer. */
export function Capsule({ part, temps, expire }: { part: number; temps: string; expire?: boolean }) {
  const j = useJetons();
  return (
    <View
      accessible
      accessibilityLabel={expire ? "Ordre expiré" : `Expire dans ${temps}`}
      style={
        ANDROID
          ? { flexDirection: "row", alignItems: "center", gap: 6, height: 32, paddingLeft: 10, paddingRight: 12, borderRadius: 16, backgroundColor: j.n2 }
          : { flexDirection: "row", alignItems: "center", gap: 7, height: 34, paddingLeft: 12, paddingRight: 14, borderRadius: 17, backgroundColor: j.n2 }
      }
    >
      <Enclos part={part} taille={16} etat={expire ? "expire" : "vous"} />
      <Text style={[police(ANDROID ? 500 : 560, ANDROID ? 14 : 15, { mono: true }), { color: expire ? j.t4 : j.bleuT }]}>{temps}</Text>
    </View>
  );
}

/** .gd-sur + .gd-t + .pas : « Ordre à signer · 2 signatures », titre, projet, environnement. */
export function EnteteOrdre({ sur, titre, projet, env, production }: { sur: string; titre: string; projet: string; env: string; production: boolean }) {
  const j = useJetons();
  return (
    <>
      <Text style={[police(400, 13), { color: j.t4 }]}>{sur}</Text>
      <Text accessibilityRole="header" style={[ANDROID ? police(500, 22, { interligne: 1.2, espacement: -0.015 }) : police(600, 24, { interligne: 1.2, espacement: -0.015 }), { color: j.t1, marginTop: -6 }]} selectable>
        {titre}
      </Text>
      <Pastilles>
        <Pastille texte={projet} />
        <Pastille texte={env} icone={production ? "lock" : undefined} />
      </Pastilles>
    </>
  );
}

/** .gd-band : ordre irréversible (bordure ambre) ; lot L : ordre d'urgence (bordure rouge, encadré sobre). */
export function Bande({ titre, texte, rouge }: { titre: string; texte: string; rouge?: boolean }) {
  const j = useJetons();
  const c = rouge ? j.rouge : j.ambre;
  return (
    <View style={{ flexDirection: "row", gap: 10, paddingVertical: 10, paddingHorizontal: 12, borderLeftWidth: 2, borderLeftColor: c, borderTopRightRadius: 10, borderBottomRightRadius: 10, backgroundColor: j.n1 }}>
      <View style={{ marginTop: 1 }}>
        <Icone nom="triangle-alert" taille={16} couleur={c} />
      </View>
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={[police(600, 14), { color: j.t1 }]}>{titre}</Text>
        <Text style={[police(400, 13, { interligne: 1.4 }), { color: j.t3 }]}>{texte}</Text>
      </View>
    </View>
  );
}

/** .m-m : la valeur principale de l'ordre et son sceau (le même sur chaque appareil). */
export function Montant({ libelle, valeur, note, noteAmbre, id, mono }: { libelle: string; valeur: string; note?: string; noteAmbre?: boolean; id: string; mono?: boolean }) {
  const j = useJetons();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, paddingVertical: 14, paddingHorizontal: 16, borderWidth: 1, borderColor: j.b1, borderRadius: 14, backgroundColor: j.n1 }}>
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={[police(400, 12), { color: j.t4 }]}>{libelle}</Text>
        <Text style={[mono ? police(500, 18, { mono: true }) : police(560, 24, { interligne: 1.1, espacement: -0.02 }), { color: j.t1 }]} selectable>
          {valeur}
        </Text>
        {note ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            <Icone nom={noteAmbre ? "triangle-alert" : "activity"} taille={13} couleur={noteAmbre ? j.ambre : j.t3} />
            <Text style={[police(400, 12), { color: noteAmbre ? j.ambre : j.t3 }]}>{note}</Text>
          </View>
        ) : null}
      </View>
      <Sceau id={id} taille={46} />
    </View>
  );
}

/** .ca .gd-am (Android) : l'action, en mono, et son sceau. */
export function ActionA({ action, note, id }: { action: string; note?: string; id: string }) {
  const j = useJetons();
  return (
    <CarteA>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={[police(400, 12), { color: j.t4 }]}>Action</Text>
          <Text style={[police(500, 16, { mono: true }), { color: j.t1 }]} selectable>
            {action}
          </Text>
          {note ? <Text style={[police(400, 12), { color: j.t3 }]}>{note}</Text> : null}
        </View>
        <Sceau id={id} taille={44} />
      </View>
    </CarteA>
  );
}

/** .m-l : paires libellé / valeur (valeurs exactes en mono). */
export function Lignes({ items }: { items: { cle: string; valeur: string; mono?: boolean }[] }) {
  const j = useJetons();
  return (
    <View>
      {items.map((x, i) => (
        <View key={i} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, height: 36, borderBottomWidth: 1, borderBottomColor: j.b1 }}>
          <Text style={[police(450, 13), { color: j.t3 }]}>{x.cle}</Text>
          <Text style={[x.mono ? police(450, 12, { mono: true }) : police(560, 13), { color: j.t1, flexShrink: 1, textAlign: "right" }]} numberOfLines={1} selectable>
            {x.valeur}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** .gd-lb + .gd-cmd : ce que l'agent exécutera (déclaration, paramètres substitués ; l'agent refait la sienne). */
export function Commande({ tete, options }: { tete: string; options: { cle: string; valeur: string }[] }) {
  const j = useJetons();
  const mono = police(400, 12, { mono: true, interligne: 1.55 });
  return (
    <>
      <Text style={[police(400, 12), { color: j.t4, marginBottom: -6 }]}>Ce qui sera exécuté</Text>
      <View style={{ paddingVertical: 10, paddingHorizontal: 12, borderWidth: 1, borderColor: j.b1, borderRadius: 10, backgroundColor: j.n1 }}>
        <Text style={[mono, { color: j.t2 }]} selectable>
          <Text style={{ color: j.t4 }}>$ </Text>
          {tete}
        </Text>
        {options.map((o, i) => (
          <Text key={i} style={[mono, { color: j.t3, paddingLeft: 16 }]} selectable>
            {o.cle}
            {o.valeur ? " " : ""}
            <Text style={[police(500, 12, { mono: true }), { color: j.t1 }]}>{o.valeur}</Text>
          </Text>
        ))}
      </View>
    </>
  );
}

/** .m-s : signatures déjà posées, puis « vous ». */
export function Signatures({ items }: { items: { etat: "signe" | "vous"; texte: string }[] }) {
  const j = useJetons();
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 18 }}>
      {items.map((s, i) => (
        <View key={i} style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
          <Enclos part={s.etat === "signe" ? 1 : 0.74} taille={16} etat={s.etat} />
          <Text style={[police(450, 13), { color: j.t3 }]}>{s.texte}</Text>
        </View>
      ))}
    </View>
  );
}

/** .m-n : choisir le nombre affiché sur l'ordinateur (aucun présélectionné) ; un mauvais choix bloque. */
export function Nombres({ choix, choisi, bon, onChoisir }: { choix: number[]; choisi: number | null; bon: number; onChoisir: (n: number) => void }) {
  const j = useJetons();
  const faux = choisi !== null && choisi !== bon;
  return (
    <View style={{ gap: 10, marginTop: 4 }}>
      <Text style={[police(400, 13), { color: j.t3 }]}>Choisissez le nombre affiché sur l&apos;ordinateur</Text>
      <View style={{ flexDirection: "row", gap: 10 }} accessibilityRole="radiogroup">
        {choix.map((n) => {
          const sel = n === choisi;
          return (
            <Pressable
              key={n}
              onPress={() => onChoisir(n)}
              accessibilityRole="radio"
              accessibilityState={{ selected: sel }}
              accessibilityLabel={String(n)}
              style={{
                flex: 1,
                height: 72,
                borderRadius: 14,
                alignItems: "center",
                justifyContent: "center",
                borderWidth: sel ? 2 : 1,
                borderColor: sel ? (faux ? j.rouge : j.t1) : j.b2,
                backgroundColor: sel ? (faux ? j.fauxFond : j.n2) : j.n1,
              }}
            >
              <Text style={[police(560, 26, { mono: true }), { color: sel && faux ? j.rouge : j.t1 }]}>{n}</Text>
            </Pressable>
          );
        })}
      </View>
      {choisi !== null ? (
        <View accessibilityLiveRegion="polite" style={{ flexDirection: "row", alignItems: "flex-start", gap: 7 }}>
          <Icone nom={faux ? "circle-x" : "check"} taille={16} couleur={faux ? j.rouge : j.vert} />
          <Text style={[police(400, 13, { interligne: 1.4 }), { color: faux ? j.rouge : j.vert, flex: 1 }]}>
            {faux ? `${choisi} n'est pas le nombre affiché par la console. Regardez l'écran de l'ordinateur.` : "Même nombre que la console."}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** .gd-fade : invitation à lire l'ordre jusqu'au bout. */
export function Defiler() {
  const j = useJetons();
  return (
    <View style={{ alignItems: "center", marginTop: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 6, paddingHorizontal: 12, borderRadius: 14, backgroundColor: j.n2 }}>
        <Icone nom="chevrons-down" taille={14} couleur={j.t3} />
        <Text style={[police(400, 12), { color: j.t3 }]}>Faites défiler jusqu&apos;au bout pour continuer</Text>
      </View>
    </View>
  );
}

/** .gd-mt : « Maintenir pour signer » (1,5 s, relâcher avant annule). Déclenche `onSigner` à l'échéance.
 *  Après un échec (passkey annulée), le parent le remonte avec une nouvelle `key` pour un nouvel essai. */
export function Maintien({ onSigner, irreversible, desactive }: { onSigner: () => void; irreversible: boolean; desactive?: boolean }) {
  const j = useJetons();
  const [debut, setDebut] = useState<number | null>(null);
  const [part, setPart] = useState(0);
  const [fait, setFait] = useState(false);
  const rappel = useRef(onSigner);
  useEffect(() => {
    rappel.current = onSigner;
  });
  useEffect(() => {
    if (debut === null || fait) return;
    const e: EtatMaintien = { debut, fait: false };
    let image = 0;
    const tick = () => {
      const t = Date.now();
      setPart(progression(e, t));
      if (atteint(e, t).fait) {
        setFait(true);
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
        rappel.current();
        return;
      }
      image = requestAnimationFrame(tick);
    };
    image = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(image);
  }, [debut, fait]);
  return (
    <>
      <Pressable
        disabled={desactive || fait}
        onPressIn={() => {
          setDebut(appuyer(nouveauMaintien(), Date.now()).debut);
          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
        }}
        onPressOut={() => {
          if (fait || debut === null) return;
          if (!relacher({ debut, fait: false }, Date.now()).signer) {
            setDebut(null);
            setPart(0);
          }
        }}
        accessibilityRole="button"
        accessibilityLabel="Maintenir pour signer"
        accessibilityHint="Gardez le doigt appuyé une seconde et demie pour signer cet ordre."
        accessibilityState={{ disabled: !!desactive }}
        style={{ height: 56, borderRadius: ANDROID ? 28 : 14, overflow: "hidden", backgroundColor: j.maintienFond, alignItems: "center", justifyContent: "center" }}
      >
        <View style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: `${Math.round((fait ? 1 : part) * 100)}%`, backgroundColor: j.bleuB }} />
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <Enclos part={fait ? 1 : part} taille={22} etat="vous" blanc />
          <Text style={[police(600, 17), { color: j.blanc }]}>Maintenir pour signer</Text>
        </View>
      </Pressable>
      <Text style={[police(400, 12), { color: j.t4, textAlign: "center", marginTop: -2 }]}>{`Gardez le doigt appuyé 1,5 s${irreversible ? " · irréversible" : ""}`}</Text>
    </>
  );
}
