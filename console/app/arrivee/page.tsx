"use client";
// Arrivée sur le domaine personnalisé (lot E, §43) : le lien vient de la console principale, où une passkey de la
// personne l'a confirmé. Le ticket (usage unique, 5 minutes) est dans le fragment de l'URL : il n'est jamais envoyé
// au serveur par le navigateur, ni dans le Referer. Cet appareil crée ICI sa passkey (RP ID = ce domaine), ce qui
// ouvre la session de ce domaine. Pour signer chez les agents, cette passkey doit ensuite leur être ajoutée
// (core.trust.add, signé par deux appareils déjà connus).

import { useEffect, useState } from "react";
import { Entree } from "@/components/Entree";
import { Icone } from "@/components/Icone";
import { type HoteVue, MarqueEntree } from "@/components/MarqueEspace";
import { api } from "@/lib/api";
import { creerPasskey, PasskeyAnnulee, passkeysDisponibles } from "@/lib/webauthn";

export default function Arrivee() {
  const [hote, setHote] = useState<HoteVue | null>(null);
  const [ticket, setTicket] = useState<string | null>(null);
  const [libelle, setLibelle] = useState("Cet ordinateur");
  const [erreur, setErreur] = useState<string | null>(null);
  const [enCours, setEnCours] = useState(false);
  const [fait, setFait] = useState<{ id: string; ordres: number; sans: string[] } | null>(null);

  useEffect(() => {
    const t = new URLSearchParams(window.location.hash.slice(1)).get("t");
    setTicket(t);
    // Le ticket ne reste pas dans l'historique ni dans la barre d'adresse.
    if (t) history.replaceState(null, "", window.location.pathname);
    api.get<HoteVue>("/v1/hote").then(setHote, () => undefined);
  }, []);

  async function creer(e: React.FormEvent) {
    e.preventDefault();
    if (!ticket) return;
    setErreur(null);
    if (!passkeysDisponibles()) {
      setErreur("Ce navigateur ne gère pas les passkeys.");
      return;
    }
    setEnCours(true);
    try {
      const o = await api.post<{ defi_id: string; options: Record<string, unknown> }>("/v1/domaine/arrivee/options", { ticket, libelle });
      setTicket(null); // brûlé par le central, même si la passkey n'est pas créée
      const credential = await creerPasskey(o.options);
      const r = await api.post<{ passkey: { id: string } }>("/v1/domaine/arrivee/verifier", { defi_id: o.defi_id, credential });
      // Ordres core.trust.add pour les agents qui acceptent déjà ce domaine : à signer avec deux appareils connus.
      const d = await api.post<{ ordres: unknown[]; sans_ordre: { hote: string; raison: string }[] }>(`/v1/passkeys/${encodeURIComponent(r.passkey.id)}/diffusion`);
      setFait({ id: r.passkey.id, ordres: d.ordres.length, sans: d.sans_ordre.map((x) => `${x.hote} : ${x.raison}`) });
    } catch (err) {
      setErreur(err instanceof PasskeyAnnulee ? "Création annulée sur l'appareil : recommencez depuis la console principale." : err instanceof Error ? err.message : "Création impossible.");
    } finally {
      setEnCours(false);
    }
  }

  return (
    <Entree>
      <MarqueEntree hote={hote} />
      <h1>Cet appareil sur {hote?.domaine ?? "votre domaine"}</h1>
      {fait ? (
        <>
          <p className="au-s" data-arrivee-faite>
            Passkey créée. Vous êtes connecté sur ce domaine.
          </p>
          <p className="au-n">
            {fait.ordres
              ? `${fait.ordres} ordre${fait.ordres > 1 ? "s" : ""} préparé${fait.ordres > 1 ? "s" : ""} pour que vos agents la reconnaissent : signez-les avec deux appareils que les agents connaissent déjà (console principale ou app mobile). D'ici là, signez depuis la console principale.`
              : "Vos agents ne la reconnaissent pas encore : signez vos ordres depuis la console principale, ou faites-leur d'abord accepter ce domaine."}
          </p>
          <button type="button" className="au-b" onClick={() => window.location.replace("/")} data-continuer>
            Ouvrir la console
          </button>
        </>
      ) : ticket ? (
        <form onSubmit={creer}>
          <p className="au-s">Une passkey est liée à son domaine : cet appareil en crée une pour {hote?.domaine ?? "ce domaine"}.</p>
          <div>
            <div className="au-lr">
              <label htmlFor="libelle">Nom de cet appareil</label>
            </div>
            <div className="au-in">
              <input id="libelle" value={libelle} onChange={(e) => setLibelle(e.target.value)} maxLength={120} required />
            </div>
          </div>
          <button type="submit" className="au-b" disabled={enCours} data-creer>
            {enCours ? "En attente de votre appareil…" : "Créer la passkey de cet appareil"}
          </button>
        </form>
      ) : !fait ? (
        <p className="au-s">Ce lien n&apos;est plus valable : ouvrez de nouveau le domaine depuis la console principale (écran Domaine et marque).</p>
      ) : null}
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
    </Entree>
  );
}
