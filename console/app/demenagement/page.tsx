"use client";
// Changement de domaine principal : arrivée sur la NOUVELLE adresse de Kantama. Le lien vient de l'ancienne adresse,
// où une passkey de la personne l'a confirmé. Le ticket (usage unique, quelques minutes) est dans le fragment de l'URL :
// jamais envoyé au serveur par le navigateur, ni dans le Referer. Cet appareil crée ICI sa passkey (RP ID = la nouvelle
// adresse), ce qui ouvre la session. Pour signer chez les agents, elle doit ensuite leur être ajoutée (core.trust.add,
// signé par deux appareils qu'ils connaissent déjà, depuis l'ancienne adresse).

import { useEffect, useState } from "react";
import { Entree } from "@/components/Entree";
import { Icone } from "@/components/Icone";
import { api } from "@/lib/api";
import { creerPasskey, PasskeyAnnulee, passkeysDisponibles } from "@/lib/webauthn";

export default function Demenagement() {
  const [ticket, setTicket] = useState<string | null>(null);
  const [lu, setLu] = useState(false);
  const [libelle, setLibelle] = useState("Cet ordinateur");
  const [erreur, setErreur] = useState<string | null>(null);
  const [enCours, setEnCours] = useState(false);
  const [fait, setFait] = useState<{ ordres: number; sans: string[] } | null>(null);
  const [principal, setPrincipal] = useState<string | null>(null);

  useEffect(() => {
    const t = new URLSearchParams(window.location.hash.slice(1)).get("t");
    setTicket(t);
    setLu(true);
    // Le ticket ne reste ni dans l'historique ni dans la barre d'adresse.
    if (t) history.replaceState(null, "", window.location.pathname);
    api.get<{ principal: string }>("/v1/domaine-principal/annonce").then((r) => setPrincipal(r.principal), () => undefined);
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
      const o = await api.post<{ defi_id: string; options: Record<string, unknown> }>("/v1/domaine-principal/arrivee/options", { ticket, libelle });
      setTicket(null); // brûlé par le central, même si la passkey n'est pas créée
      const credential = await creerPasskey(o.options);
      const r = await api.post<{ passkey: { id: string } }>("/v1/domaine-principal/arrivee/verifier", { defi_id: o.defi_id, credential });
      // Ordres core.trust.add pour les agents qui acceptent déjà cette adresse : à signer avec deux appareils connus.
      const d = await api.post<{ ordres: unknown[]; sans_ordre: { hote: string; raison: string }[] }>(`/v1/passkeys/${encodeURIComponent(r.passkey.id)}/diffusion`);
      setFait({ ordres: d.ordres.length, sans: d.sans_ordre.map((x) => `${x.hote} : ${x.raison}`) });
    } catch (err) {
      setErreur(err instanceof PasskeyAnnulee ? "Création annulée sur l'appareil : recommencez depuis l'ancienne adresse." : err instanceof Error ? err.message : "Création impossible.");
    } finally {
      setEnCours(false);
    }
  }

  return (
    <Entree>
      <h1>Cet appareil sur {principal ?? "la nouvelle adresse"}</h1>
      {fait ? (
        <>
          <p className="au-s" data-demenagement-fait>
            Passkey créée. Vous êtes connecté sur la nouvelle adresse de Kantama.
          </p>
          <p className="au-n">
            {fait.ordres
              ? `${fait.ordres} ordre${fait.ordres > 1 ? "s" : ""} préparé${fait.ordres > 1 ? "s" : ""} pour que vos agents reconnaissent cette passkey : signez-les avec deux appareils qu'ils connaissent déjà, depuis l'ancienne adresse.`
              : "Vos agents n'acceptent pas encore cette adresse : faites-leur d'abord signer l'ordre qui l'ajoute (page Changement de domaine, sur l'ancienne adresse), puis diffusez cette passkey."}
          </p>
          {fait.sans.length ? (
            <ul className="au-n">
              {fait.sans.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
          ) : null}
          <button type="button" className="au-b" onClick={() => window.location.replace("/domaine-principal")} data-continuer>
            Ouvrir la console
          </button>
        </>
      ) : ticket ? (
        <form onSubmit={creer}>
          <p className="au-s">Une passkey est liée à son adresse : cet appareil en crée une pour {principal ?? "la nouvelle adresse"}.</p>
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
      ) : lu ? (
        <p className="au-s">Ce lien n&apos;est plus valable : recommencez depuis l&apos;ancienne adresse de Kantama (page Changement de domaine).</p>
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
