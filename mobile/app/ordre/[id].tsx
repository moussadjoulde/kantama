// Un ordre : relecture, signature, puis suivi — planche M:ordre-debut, M:ordre-nombre, M:ordre-faux,
// M:ordre-maintenir, M:biometrie (fenêtre du système), M:ordre-simple, M:execution, M:execute, M:expire,
// M:refuser, M:refuse et leurs variantes Android (M:android-ordre-simple, M:android-biometrie-simple,
// M:android-ordre-maintenir).
//
// Garanties, dans l'ordre :
//   1. l'ordre est DÉCODÉ ICI depuis ses octets exacts (lib/ordre.ts) ; illisible → on ne signe pas ;
//   2. le défi SHA-256("kantama/ordre/v1" ‖ 0 ‖ octets) est RECALCULÉ ICI et comparé à celui du central ;
//      différent → on ne signe pas (comme la console) ; c'est ce défi recalculé que la passkey signe ;
//   3. il faut lire jusqu'au bout, retrouver le nombre de l'ordre affiché par la console (anti-réflexe),
//      et, pour un ordre sensible, maintenir le doigt 1,5 s ; puis la passkey native (Face ID, empreinte).

import { router, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { Alert, Linking, ScrollView, Text, View } from "react-native";
import { ANDROID, Ecran } from "@/components/Ecran";
import { feuilleIOS, FeuilleA, type Choix } from "@/components/Feuilles";
import { Enclos } from "@/components/Marque";
import { ActionA, Bande, Capsule, Commande, Defiler, EnteteOrdre, Lignes, Maintien, Montant, Nombres, Signatures, TeteOrdre } from "@/components/Ordre";
import { BoutonA, BoutonIOS, CarteSceau, Erreur, Etapes, Groupe, Heros, Interrupteur, Note, RondIssue, type Etape } from "@/components/Pieces";
import { police, useJetons } from "@/components/theme";
import { titre as titreDe, useMaintenant } from "@/etat/ordres";
import { PasskeyAnnulee, passkeyNative } from "@/etat/passkey";
import { useSession } from "@/etat/session";
import { ErreurApi, relire, signerOrdre } from "@/lib/client.ts";
import { entier, hm, hms, jour } from "@/lib/format.ts";
import { choixNombre, commandeAffichee, compteARebours, decoderResultat, dureeMs, estProduction, etapesDe, idCourt, lignesCommande, nombreOrdre, planification, urgence, validite } from "@/lib/ordre.ts";
import { nombreDemande, phase as phaseDe, sensible, verificationsEnAttente } from "@/lib/phase.ts";
import { hex, sha256, deB64 } from "@/lib/octets.ts";
import type { OrdreVue, ProjetResume } from "@/lib/types.ts";

const CET_APPAREIL = ANDROID ? "ce téléphone" : "cet iPhone";

export default function EcranOrdre() {
  const j = useJetons();
  const { id, refuser: refuserDemande } = useLocalSearchParams<{ id: string; refuser?: string }>();
  const { appel, memoire } = useSession();
  const [ordre, setOrdre] = useState<OrdreVue | null>(null);
  const [hotes, setHotes] = useState<Record<string, string>>({});
  const [erreur, setErreur] = useState<string | null>(null);
  const [choisi, setChoisi] = useState<number | null>(null);
  const [lu, setLu] = useState(false);
  const [enCours, setEnCours] = useState<"signer" | "refuser" | "verifier" | null>(null);
  const [feuille, setFeuille] = useState(false);
  const [essai, setEssai] = useState(0);
  const t = useMaintenant();
  const defilement = useRef<ComponentRef<typeof ScrollView>>(null);
  const tailles = useRef<{ contenu: number; vue: number; y: number }>({ contenu: 0, vue: 0, y: 0 });
  const feuilleOuverte = useRef(false);

  const lire = useCallback(async () => {
    try {
      const o = await appel((c) => c.ordre(id));
      // La réponse d'une approbation n'a ni déclaration ni RP ID : on garde ceux déjà lus.
      setOrdre((avant) => ({ ...o, declaration: o.declaration ?? avant?.declaration, gardes: o.gardes ?? avant?.gardes, rp_id: o.rp_id ?? avant?.rp_id }));
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Lecture impossible.");
    }
  }, [appel, id]);

  useEffect(() => {
    lire();
    appel((c) => c.projets())
      .then((l: ProjetResume[]) => setHotes(Object.fromEntries(l.filter((p) => p.agent).map((p) => [p.agent!.id, p.agent!.hote]))))
      .catch(() => undefined);
  }, [lire, appel]);

  const ph = ordre ? phaseDe(ordre, t) : null;
  // Relire régulièrement : second appareil, transmission, reçu et résultat de l'agent, échéance.
  useEffect(() => {
    if (!ph || ph === "execute" || ph === "echec" || ph === "refuse" || ph === "abandonne") return;
    const i = setInterval(lire, ph === "relecture" ? 4000 : 1500);
    return () => clearInterval(i);
  }, [ph, lire]);

  const r = useMemo(() => (ordre ? relire(ordre) : null), [ordre]);
  const contenu = r?.contenu ?? null;

  const apresChoix = useCallback(async (c: string | null) => {
    setFeuille(false);
    if (c === "signaler") return router.push({ pathname: "/signaler/[id]", params: { id } });
    if (c !== "refuser") return;
    setEnCours("refuser");
    try {
      const v = await appel((cl) => cl.refuser(id));
      setOrdre((avant) => ({ ...v, declaration: avant?.declaration, gardes: avant?.gardes, rp_id: avant?.rp_id }));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Refus impossible.");
      lire();
    } finally {
      setEnCours(null);
    }
  }, [appel, id, lire]);

  const refuser = useCallback(async () => {
    if (!ordre) return;
    const autres = ordre.signataires.filter((s) => !s.moi).map((s) => s.libelle ?? "un appareil");
    const message = `Il ne pourra plus être signé.${autres.length ? ` ${autres.length > 1 ? "Les appareils" : "Le"} ${autres.join(", ")} ${autres.length > 1 ? "seront prévenus" : "sera prévenu"}.` : ""}`;
    const choix: Choix[] = [
      { cle: "refuser", texte: "Refuser", destructif: true },
      { cle: "signaler", texte: "Je n'ai pas demandé cela", destructif: true },
    ];
    if (ANDROID) {
      setFeuille(true);
      return;
    }
    const c = await feuilleIOS("Refuser cet ordre ?", message, choix);
    await apresChoix(c);
  }, [ordre, apresChoix]);

  // Notification « Refuser » : l'app s'ouvre sur l'ordre (lu ici), puis propose de le refuser.
  useEffect(() => {
    if (refuserDemande === "1" && ordre && ph === "relecture" && !feuilleOuverte.current) {
      feuilleOuverte.current = true;
      refuser();
    }
  }, [refuserDemande, ordre, ph, refuser]);

  const signer = async () => {
    if (!ordre || !r) return;
    setEnCours("signer");
    setErreur(null);
    try {
      const o = await appel((c) => signerOrdre(c, passkeyNative, r, memoire.rp ?? ordre.rp_id ?? "", memoire.passkey));
      setOrdre((avant) => ({ ...o, declaration: avant?.declaration, gardes: avant?.gardes, rp_id: avant?.rp_id }));
    } catch (e) {
      setErreur(e instanceof PasskeyAnnulee ? "Signature annulée : rien n'a été envoyé." : e instanceof Error ? e.message : "Signature impossible.");
      if (e instanceof ErreurApi && (e.statut === 409 || e.statut === 410)) lire();
      setEssai((n) => n + 1);
    } finally {
      setEnCours(null);
    }
  };

  const verifier = async (params: string[]) => {
    setEnCours("verifier");
    try {
      const o = await appel((c) => c.verifierMontant(id, params));
      setOrdre(o);
      setChoisi(null);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Vérification refusée.");
    } finally {
      setEnCours(null);
    }
  };

  const fermer = () => (router.canGoBack() ? router.back() : router.replace("/"));

  // ── Chargement ou erreur de lecture ─────────────────────────────────────
  if (!ordre || !r || !ph) {
    return (
      <Ecran titreAndroid="Ordre à signer" retour={ANDROID ? { texte: "Ordre", onPress: fermer } : undefined} tete={ANDROID ? undefined : <TeteOrdre part={0} temps="–:––" onFermer={fermer} />}>
        {erreur ? <Erreur texte={erreur} /> : <Text style={[police(400, 13), { color: j.t3 }]}>Lecture de l&apos;ordre…</Text>}
      </Ecran>
    );
  }

  const decl = ordre.declaration ?? null;
  const libelle = decl?.label ?? ordre.libelle ?? ordre.action;
  const titre = titreDe({ ...ordre, libelle });
  const production = estProduction(ordre.env);
  const signes = ordre.signataires;
  const moi = (s: { moi: boolean; libelle: string | null }) => (s.moi ? (ANDROID ? "Ce téléphone" : "Cet iPhone") : (s.libelle ?? "Un appareil"));
  const etapesSignatures: Etape[] = signes.map((s) => ({ etat: "signe", titre: moi(s), sous: s.at ? hms(s.at) : "signé" }));
  const hote = hotes[ordre.agent_id];

  // ── Écrans d'état (M:execution, M:execute, M:expire, M:refuse) ───────────
  if (ph !== "relecture") {
    const fini = (
      <>
        {ANDROID ? <BoutonA texte="Fermer" niveau="tonal" onPress={fermer} /> : <BoutonIOS texte="Fermer" niveau="gris" onPress={fermer} />}
      </>
    );
    const res = ordre.resultat ? decoderResultat(ordre.resultat.octets) : null;
    let corps;
    let pied = fini;
    if (ph === "attente" || ph === "execution") {
      const complet = ordre.signees >= ordre.requises;
      const accepte = ordre.recu?.status === "accepted";
      const items: Etape[] = [
        ...etapesSignatures,
        ...(!complet ? [{ etat: "attente" as const, titre: ordre.requises - ordre.signees > 1 ? "Autres appareils" : "Second appareil", sous: `${ordre.signees} sur ${ordre.requises} · avant ${hms(ordre.expire_le)}` }] : []),
        { etat: ordre.transmis_le ? "ok" : "vide", titre: "Transmis à l'agent", sous: ordre.transmis_le ? `${idCourt(ordre.agent_id)} · ${hms(ordre.transmis_le)}` : "dès la dernière signature" },
        { etat: accepte ? "ok" : "vide", titre: "Signatures vérifiées par l'agent", sous: accepte ? `${ordre.signees} passkey${ordre.signees > 1 ? "s" : ""} connue${ordre.signees > 1 ? "s" : ""} · ${hms(ordre.recu?.at)}` : "contre sa propre liste de confiance" },
        { etat: accepte ? "cours" : "vide", titre: accepte ? "Exécution en cours" : "Exécution", sous: decl?.command?.length && contenu ? lignesCommande(commandeAffichee(decl.command, contenu.params)).tete : ordre.action },
        { etat: "vide", titre: "Reçu de l'agent", sous: "arrive à la fin de l'exécution" },
      ];
      corps = (
        <>
          <Heros
            glyphe={<Enclos part={1} taille={84} etat="signe" />}
            titre="Signature enregistrée"
            texte={complet ? `${ordre.signees} sur ${ordre.requises} · l'agent exécute l'ordre${hote ? ` sur ${hote}` : ""}.` : `${ordre.signees} sur ${ordre.requises} · en attente d'un autre appareil de confiance.`}
          />
          <CarteSceau id={ordre.id} titre={titre} sous={idCourt(ordre.id)} />
          <Etapes items={items} />
        </>
      );
    } else if (ph === "execute" || ph === "echec") {
      const refusAgent = ordre.statut === "refused";
      const lignes = [
        ...(res?.tail ?? []).slice(-6),
        ...(res ? [`sortie       ${res.exit_code !== undefined ? `code ${res.exit_code}` : res.status}${res.duration_ms !== undefined ? ` · ${dureeMs(res.duration_ms)}` : ""}`] : []),
      ];
      corps = (
        <>
          <Heros
            glyphe={<RondIssue ton={ph === "execute" ? "ok" : "r"} />}
            titre={ph === "execute" ? "Exécuté" : refusAgent ? "Refusé par l'agent" : "Échec de l'exécution"}
            texte={
              ph === "execute"
                ? "L'agent a renvoyé son reçu signé. Rien d'autre à faire."
                : `${refusAgent ? (ordre.recu?.reason ?? "L'agent a refusé l'ordre.") : (res?.reason ?? ordre.resultat?.reason ?? "L'agent a signé un échec.")} Rien d'autre n'a été exécuté.`
            }
          />
          <CarteSceau id={ordre.id} titre={titre} sous={`${idCourt(ordre.id)} · ${ordre.signees} sur ${ordre.requises}`} />
          {ordre.resultat ? (
            <View style={{ borderWidth: 1, borderColor: j.b1, borderRadius: 12, backgroundColor: j.n1, overflow: "hidden" }}>
              <View style={{ flexDirection: "row", justifyContent: "space-between", paddingVertical: 10, paddingHorizontal: 14, borderBottomWidth: 1, borderBottomColor: j.b1 }}>
                <Text style={[police(500, 13), { color: j.t2 }]}>Reçu de l&apos;agent</Text>
                <Text style={[police(400, 12, { mono: true }), { color: j.t4 }]}>{`sha256 ${idCourt(hex(sha256(deB64(ordre.resultat.octets))))}`}</Text>
              </View>
              <Text style={[police(400, 12, { mono: true, interligne: 1.65 }), { color: j.t1, paddingVertical: 12, paddingHorizontal: 14 }]} selectable>
                {lignes.join("\n") || "aucune sortie"}
              </Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 10, paddingHorizontal: 14, borderTopWidth: 1, borderTopColor: j.b1 }}>
                <Enclos part={1} taille={15} etat="signe" />
                <Text style={[police(400, 12), { color: ph === "execute" ? j.vert : j.t3 }]}>{`Signé par ${idCourt(ordre.agent_id)} · ${hms(res?.finished_at ?? null)}`}</Text>
              </View>
            </View>
          ) : null}
        </>
      );
      if (ph === "execute") {
        const voir = () => memoire.central && Linking.openURL(`${memoire.central}/a-signer?ordre=${encodeURIComponent(ordre.id)}`);
        pied = ANDROID ? (
          <>
            <BoutonA texte="Voir dans la console" niveau="tonal" icone="monitor" onPress={voir} />
            <BoutonA texte="Fermer" niveau="refus" onPress={fermer} />
          </>
        ) : (
          <>
            <BoutonIOS texte="Voir dans la console" niveau="gris" icone="monitor" onPress={voir} />
            <BoutonIOS texte="Fermer" niveau="texte" onPress={fermer} />
          </>
        );
      }
    } else if (ph === "planifie" || ph === "retenu") {
      // Lot J : l'agent garde l'ordre planifié et l'exécute à son heure signée ; lot L : le central retient l'ordre
      // d'urgence jusqu'à la fin de sa carence signée (l'agent le refuserait avant).
      const plan = planification(contenu);
      const urg = urgence(contenu);
      const a = plan?.a ?? urg?.a ?? null;
      const jusqua = plan?.jusqua ?? urg?.jusqua ?? ordre.expire_le;
      corps = (
        <>
          <Heros
            glyphe={<Enclos part={1} taille={84} etat="signe" />}
            titre={ph === "planifie" ? "Ordre planifié" : "Ordre d'urgence retenu"}
            texte={
              ph === "planifie"
                ? `L'agent l'a vérifié et le garde : il l'exécutera le ${jour(a)} à ${hm(a)}, au plus tard à ${hm(jusqua)}, après l'avoir vérifié de nouveau.`
                : `Toutes les signatures sont réunies. Il partira vers l'agent à la fin de la carence signée, à ${hm(a)} ; chacun peut encore s'y opposer d'ici là, depuis la console.`
            }
          />
          <CarteSceau id={ordre.id} titre={titre} sous={`${idCourt(ordre.id)} · ${ordre.signees} sur ${ordre.requises}`} />
          <Etapes
            items={[
              ...etapesSignatures,
              { etat: "attente", titre: ph === "planifie" ? "Heure signée" : "Fin de la carence", sous: `${jour(a)} ${hm(a)} · fenêtre jusqu'à ${hm(jusqua)}` },
              { etat: "vide", titre: "Exécution", sous: "jugée par l'agent à cette heure-là" },
            ]}
          />
        </>
      );
    } else if (ph === "annule") {
      corps = (
        <>
          <Heros glyphe={<RondIssue ton="x" />} titre="Ordre annulé" texte="Un ordre d'annulation signé l'a retiré avant son heure. Rien n'a été exécuté." />
          <CarteSceau id={ordre.id} titre={titre} sous={idCourt(ordre.id)} gris />
        </>
      );
    } else if (ph === "expire") {
      corps = (
        <>
          <Heros glyphe={<Enclos part={0} taille={84} etat="expire" temps="0:00" tailleTemps={17} />} titre="Ordre expiré" texte="Personne n'a signé dans les 5 minutes. Rien n'a été exécuté, et cet ordre ne pourra plus l'être." />
          <CarteSceau id={ordre.id} titre={titre} sous={`${idCourt(ordre.id)} · expiré à ${hms(ordre.expire_le)}`} gris />
          <Etapes
            items={[
              ...etapesSignatures,
              { etat: "expire", titre: ordre.signees ? "Second appareil" : "Signature", sous: "aucune signature" },
              { etat: "vide", titre: "Exécution", sous: "jamais transmise à l'agent" },
            ]}
          />
          <Note>Pour recommencer, préparez un nouvel ordre depuis la console : il aura un nouveau sceau.</Note>
        </>
      );
    } else {
      const autres = signes.filter((s) => !s.moi).map((s) => s.libelle ?? "un appareil");
      const parMoi = ordre.refus && memoire.passkey?.startsWith(ordre.refus.passkey);
      corps = (
        <>
          <Heros
            glyphe={<RondIssue ton="x" />}
            titre={ph === "refuse" ? "Ordre refusé" : "Ordre abandonné"}
            texte={ph === "refuse" ? `L'ordre ne peut plus être signé.${autres.length ? ` ${autres.join(", ")} en ${autres.length > 1 ? "sont informés" : "est informé"}.` : ""}` : "Il a été abandonné avant d'être signé. Rien n'a été exécuté."}
          />
          <CarteSceau id={ordre.id} titre={titre} sous={`${idCourt(ordre.id)}${ordre.refus ? ` · refusé à ${hms(ordre.refus.at)}` : ""}`} gris />
          <Etapes
            items={[
              ...etapesSignatures,
              ...(ordre.refus ? [{ etat: "ok" as const, titre: parMoi ? `Refusé par ${CET_APPAREIL}` : `Refusé par ${ordre.refus.par}`, sous: hms(ordre.refus.at) }] : []),
              { etat: "vide", titre: "Exécution", sous: "annulée, rien n'a été transmis" },
            ]}
          />
        </>
      );
      const nouveau = () => Alert.alert("Préparer à nouveau", "L'app ne prépare pas d'ordre : préparez-le de nouveau depuis la console. Il aura un nouveau sceau.");
      pied = ANDROID ? (
        <>
          <BoutonA texte="Erreur ? Préparez-le à nouveau" niveau="refus" onPress={nouveau} />
          <BoutonA texte="Fermer" niveau="tonal" onPress={fermer} />
        </>
      ) : (
        <>
          <BoutonIOS texte="Erreur ? Préparez-le à nouveau" niveau="texte" onPress={nouveau} />
          <BoutonIOS texte="Fermer" niveau="gris" onPress={fermer} />
        </>
      );
    }
    return (
      <Ecran titreAndroid="Ordre" retour={ANDROID ? { texte: "Ordre", onPress: fermer } : undefined} pied={pied}>
        {corps}
        {erreur ? <Erreur texte={erreur} /> : null}
      </Ecran>
    );
  }

  // ── Relecture (M:ordre-debut … M:ordre-maintenir, M:ordre-simple) ────────
  const reste = ordre.expire_le - t;
  const part = Math.max(0, Math.min(1, reste / validite(contenu)));
  const temps = compteARebours(reste);
  const gardes = ordre.gardes ?? [];
  const aVerifier = verificationsEnAttente(ordre);
  const nombre = nombreDemande(ordre);
  const bon = nombreOrdre(ordre.id);
  const sens = sensible(ordre);
  const irreversible = !!decl?.irreversible;
  const double = ordre.requises > 1;
  const params = contenu?.params ?? {};
  const etiquette = (n: string) => decl?.params?.find((p) => p.name === n)?.label ?? n;

  // Valeur principale : le montant gardé, sinon le service, sinon le premier paramètre, sinon l'action.
  const g = gardes[0];
  const service = typeof params.service === "string" ? params.service : null;
  const principal = g
    ? { libelle: g.libelle, valeur: `${entier(g.valeur)}${g.unite ? ` ${g.unite}` : ""}`, note: g.raison === "moyenne" && g.moyenne ? `${Math.round(g.valeur / g.moyenne)} fois la moyenne des exécutions réussies` : g.seuil ? `au-delà de ${entier(g.seuil)}${g.unite ? ` ${g.unite}` : ""}` : undefined, ambre: true, param: g.param, mono: false }
    : service
      ? { libelle: "Service", valeur: `${service}${hote ? ` · ${hote}` : ""}`, note: undefined, ambre: false, param: "service", mono: false }
      : Object.keys(params).length
        ? { libelle: etiquette(Object.keys(params)[0]), valeur: String(Object.values(params)[0]), note: undefined, ambre: false, param: Object.keys(params)[0], mono: false }
        : { libelle: "Action", valeur: ordre.action, note: undefined, ambre: false, param: "", mono: true };
  const carteAction = ANDROID && !g; // M:android-ordre-simple : la carte montre l'action, les paramètres vont dans les lignes
  const lignes = [
    ...Object.entries(params)
      .filter(([k]) => carteAction || k !== principal.param)
      .map(([k, v]) => ({ cle: etiquette(k), valeur: typeof v === "boolean" ? (v ? "oui" : "non") : String(v), mono: typeof v !== "string" || /^[A-Za-z0-9_.:/@-]+$/.test(String(v)) && String(v).length > 12 })),
    ...(principal.mono ? [] : [{ cle: "Action", valeur: ordre.action, mono: true }]),
    { cle: "Agent", valeur: idCourt(ordre.agent_id), mono: true },
    { cle: "Ordre", valeur: idCourt(ordre.id), mono: true },
  ];
  // Lot J et L : ce qui change QUAND et COMMENT l'ordre s'exécute est lu dans les octets signés, jamais dans la réponse du central.
  const plan = planification(contenu);
  const urg = urgence(contenu);
  const etapes = etapesDe(contenu);
  if (plan) lignes.unshift({ cle: "Exécution prévue", valeur: `${jour(plan.a)} ${hm(plan.a)} – ${hm(plan.jusqua)}`, mono: false });
  etapes.forEach((e, i) => {
    const v = Object.values(e.params ?? {}).map(String).join(" · ");
    lignes.splice(i + (plan ? 1 : 0), 0, { cle: `Étape ${i + 1}`, valeur: v ? `${e.action} · ${v}` : e.action, mono: true });
  });
  const cmd = decl?.command?.length ? lignesCommande(commandeAffichee(decl.command, params)) : null;
  const signatures = [
    ...signes.filter((s) => !s.moi).map((s) => ({ etat: "signe" as const, texte: `${s.libelle ?? "un appareil"}${s.at ? ` · ${hms(s.at).slice(0, 5)}` : ""}` })),
    { etat: "vous" as const, texte: ordre.requises - ordre.signees <= 1 && !ordre.signees ? "vous · seule signature requise" : "vous" },
  ];
  const verifBloquee = aVerifier.length > 0 && ordre.signees > 0;
  const nombreOk = !nombre || choisi === bon;
  const pret = !r.erreur && lu && aVerifier.length === 0 && nombreOk && reste > 0;
  const tailleSur = ANDROID
    ? `${ordre.requises} signature${double ? "s" : ""} · ${ordre.env}${irreversible ? " · irréversible" : ""}`
    : `Ordre à signer · ${ordre.requises} signature${double ? "s" : ""}`;

  const mesurer = (contenuH: number | null, vueH: number | null) => {
    if (contenuH !== null) tailles.current.contenu = contenuH;
    if (vueH !== null) tailles.current.vue = vueH;
    const { contenu: c, vue: v, y } = tailles.current;
    if (c && v && y + v >= c - 24) setLu(true);
  };

  const refus = ANDROID ? (
    <BoutonA texte="Refuser" niveau="refus" onPress={refuser} enCours={enCours === "refuser"} />
  ) : (
    <BoutonIOS texte="Refuser" niveau="texte" onPress={refuser} enCours={enCours === "refuser"} />
  );
  let action;
  if (r.erreur || verifBloquee) action = null;
  else if (!lu) {
    action = ANDROID ? (
      <BoutonA texte="Lire l'ordre jusqu'au bout" niveau="tonal" icone="arrow-down" onPress={() => defilement.current?.scrollToEnd({ animated: true })} />
    ) : (
      <BoutonIOS texte="Lire l'ordre jusqu'au bout" niveau="gris" icone="arrow-down" onPress={() => defilement.current?.scrollToEnd({ animated: true })} />
    );
  } else if (aVerifier.length) {
    action = ANDROID ? <BoutonA texte="Vérifiez d'abord le montant" niveau="off" /> : <BoutonIOS texte="Vérifiez d'abord le montant" niveau="inactif" />;
  } else if (!nombreOk) {
    const t2 = choisi === null ? "Choisissez d'abord le nombre" : "Choisissez le bon nombre";
    action = ANDROID ? <BoutonA texte={t2} niveau="off" /> : <BoutonIOS texte={t2} niveau="inactif" />;
  } else if (sens) {
    action = <Maintien key={essai} onSigner={signer} irreversible={irreversible} desactive={!pret || !!enCours} />;
  } else {
    action = ANDROID ? (
      <BoutonA texte="Signer" niveau="plein" onPress={signer} enCours={enCours === "signer"} desactive={!pret} />
    ) : (
      <BoutonIOS texte="Signer" niveau="plein" onPress={signer} enCours={enCours === "signer"} desactive={!pret} />
    );
  }

  return (
    <Ecran
      titreAndroid="Ordre à signer"
      retour={ANDROID ? { texte: "Ordre", onPress: fermer } : undefined}
      droite={ANDROID ? <Capsule part={part} temps={temps} /> : undefined}
      tete={ANDROID ? undefined : <TeteOrdre part={part} temps={temps} onFermer={fermer} />}
      defilement={defilement}
      surDefilement={(e) => {
        tailles.current.y = e.nativeEvent.contentOffset.y;
        mesurer(e.nativeEvent.contentSize.height, e.nativeEvent.layoutMeasurement.height);
      }}
      surTailles={mesurer}
      pied={
        <>
          {action}
          {refus}
        </>
      }
      dessus={ANDROID ? <FeuilleA visible={feuille} titre="Refuser cet ordre ?" message="Il ne pourra plus être signé." choix={[{ cle: "refuser", texte: "Refuser", destructif: true }, { cle: "signaler", texte: "Je n'ai pas demandé cela", destructif: true }]} onChoix={apresChoix} /> : null}
    >
      <EnteteOrdre sur={tailleSur} titre={titre} projet={ordre.projet} env={ordre.env} production={production} />
      {ordre.assistant ? <Note icone="info">{`Préparé par l'assistant « ${ordre.assistant.nom} ». Ce qui est signé est lu ci-dessous, dans l'ordre lui-même.`}</Note> : null}
      {urg ? (
        <Bande
          rouge
          titre="Ordre d'urgence"
          texte={`« ${urg.raison} »\nIl passe outre la politique de l'agent ; tous les gestionnaires sont prévenus. ${urg.carence > 0 ? `Exécutable de ${hm(urg.a)} à ${hm(urg.jusqua)} : chacun peut s'y opposer d'ici là.` : `Exécutable jusqu'à ${hm(urg.jusqua)}.`}`}
        />
      ) : null}
      {etapes.length ? <Note icone="info">{`Procédure de ${etapes.length} étape${etapes.length > 1 ? "s" : ""}, exécutées dans cet ordre ; l'agent s'arrête à la première qui échoue.`}</Note> : null}
      {!ANDROID && irreversible ? (
        <Bande titre={double ? "Ordre double, irréversible" : "Ordre irréversible"} texte={`${double ? "Deux appareils doivent signer. " : ""}Une fois exécuté, il ne se défait pas.`} />
      ) : null}
      {carteAction ? (
        <ActionA action={ordre.action} note={decl?.label} id={ordre.id} />
      ) : (
        <Montant libelle={principal.libelle} valeur={principal.valeur} note={principal.note} noteAmbre={principal.ambre} id={ordre.id} mono={principal.mono} />
      )}
      <Lignes items={carteAction ? lignes.filter((x) => x.cle !== "Action") : lignes} />
      {cmd ? <Commande tete={cmd.tete} options={cmd.options} /> : null}
      <Signatures items={signatures} />
      {aVerifier.length && !verifBloquee ? (
        <Groupe
          lignes={[
            {
              titre: "J'ai vérifié ce montant",
              sous: "La case fait partie de ce que vous signez ; l'agent l'exige.",
              droite: <Interrupteur actif={false} libelle="J'ai vérifié ce montant" onChange={() => !enCours && verifier(aVerifier)} />,
            },
          ]}
        />
      ) : null}
      {verifBloquee ? <Erreur texte="Ce montant n'a pas été vérifié avant la première signature : l'agent refusera cet ordre. Refusez-le et préparez-le de nouveau." /> : null}
      {r.erreur ? <Erreur texte={r.erreur} /> : null}
      {nombre && !r.erreur && !verifBloquee ? <Nombres choix={choixNombre(ordre.id)} choisi={choisi} bon={bon} onChoisir={setChoisi} /> : null}
      {!lu ? <Defiler /> : null}
      {erreur ? <Erreur texte={erreur} /> : null}
    </Ecran>
  );
}
