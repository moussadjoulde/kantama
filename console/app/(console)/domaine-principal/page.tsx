"use client";
// Changement de domaine principal (serveur : routes_domaine_principal.py). Une passkey appartient à son adresse et
// n'en change jamais ; un agent n'accepte une adresse que par un ordre SIGNÉ (core.rp.add, deux appareils). Cette page
// guide les étapes : faire accepter la nouvelle adresse aux agents, créer ses passkeys là-bas, les diffuser aux agents.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { api, ErreurApi } from "@/lib/api";
import { confirmer } from "@/lib/confirmation";
import { PasskeyAnnulee } from "@/lib/webauthn";

type Etat = {
  principal: string;
  url: string;
  anciens: string[];
  ici: string;
  ici_ancien: boolean;
  passkeys: { id: string; libelle: string; domaine: string; suspendue: boolean }[];
  agents: { agent: string; hote: string; projet: string | null; domaine_epingle: string; accepte: boolean; sait: boolean }[];
};
type Preparation = { ordres: { id: string; hote: string }[]; sans_ordre: { hote: string; raison: string }[] };

function message(e: unknown, defaut: string): string {
  if (e instanceof PasskeyAnnulee) return "Confirmation annulée sur l'appareil.";
  if (e instanceof ErreurApi || e instanceof Error) return e.message || defaut;
  return defaut;
}

export default function ChangementDeDomaine() {
  const [v, setV] = useState<Etat | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [prepares, setPrepares] = useState<Preparation | null>(null);
  const [occupe, setOccupe] = useState<string | null>(null);

  const charger = useCallback(() => {
    api.get<Etat>("/v1/domaine-principal").then(setV, (e) => setErreur(message(e, "Lecture impossible.")));
  }, []);
  useEffect(charger, [charger]);

  async function preparerAgents() {
    setOccupe("agents");
    setErreur(null);
    try {
      const r = await api.post<Preparation>("/v1/domaine-principal/agents");
      setPrepares(r);
      setInfo(r.ordres.length ? `${r.ordres.length} ordre${r.ordres.length > 1 ? "s" : ""} préparé${r.ordres.length > 1 ? "s" : ""} : relisez-les et signez-les avec deux appareils.` : "Aucun ordre à préparer.");
      charger();
    } catch (e) {
      setErreur(message(e, "Préparation impossible."));
    } finally {
      setOccupe(null);
    }
  }

  /** Diffuse une passkey du nouveau domaine aux agents (core.trust.add). Relançable : utile quand la passkey a été créée
   *  avant que les agents n'acceptent le nouveau domaine (la diffusion faite à la création n'avait alors rien préparé). */
  async function diffuser(id: string, libelle: string) {
    setOccupe(`diffusion-${id}`);
    setErreur(null);
    try {
      const r = await api.post<Preparation>(`/v1/passkeys/${encodeURIComponent(id)}/diffusion`);
      setPrepares(r);
      setInfo(
        r.ordres.length
          ? `« ${libelle} » : ${r.ordres.length} ordre${r.ordres.length > 1 ? "s" : ""} d'ajout préparé${r.ordres.length > 1 ? "s" : ""} — signez-le${r.ordres.length > 1 ? "s" : ""} avec deux appareils déjà connus (page À signer, depuis l'ancienne adresse).`
          : `« ${libelle} » : aucun ordre à préparer.`,
      );
      charger();
    } catch (e) {
      setErreur(message(e, "Préparation impossible."));
    } finally {
      setOccupe(null);
    }
  }

  async function arriver() {
    if (!v) return;
    setOccupe("arrivee");
    setErreur(null);
    try {
      const conf = await confirmer("domaine_principal.arrivee", v.principal);
      const r = await api.post<{ url: string }>("/v1/domaine-principal/arrivee", { confirmation: conf });
      window.location.assign(r.url);
    } catch (e) {
      setErreur(message(e, "Passage impossible."));
      setOccupe(null);
    }
  }

  if (!v) {
    return (
      <div className="pn">
        <div className="pn-c">{erreur ? <p className="k-err" role="alert">{erreur}</p> : <p className="t3">Chargement…</p>}</div>
      </div>
    );
  }

  const enTransition = v.anciens.length > 0;
  const sansNouveau = v.passkeys.filter((p) => p.domaine === v.principal).length === 0;
  const agentsEnAttente = v.agents.filter((a) => !a.accepte);

  return (
    <>
      <div className="tt">
        <div>
          <h1>Changement de domaine</h1>
          <p>
            Adresse principale : <span className="mono">{v.principal}</span>
            {enTransition ? (
              <>
                {" "}
                · encore servie pendant la transition : <span className="mono">{v.anciens.join(", ")}</span>
              </>
            ) : null}
            {" "}
            · vous êtes sur <span className="mono">{v.ici}</span>
          </p>
        </div>
      </div>

      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {info ? (
        <p className="k-ok" role="status">
          <Icone nom="check" />
          {info}
        </p>
      ) : null}

      {!enTransition ? (
        <section className="pn">
          <div className="pn-c">
            <p className="t3">Aucun changement de domaine en cours : Kantama n&apos;est servi que sur {v.principal}.</p>
          </div>
        </section>
      ) : null}

      <section className="pn" aria-labelledby="dp-1">
        <header className="pn-t">
          <h2 id="dp-1">1. Vos agents acceptent {v.principal}</h2>
          {v.ici_ancien && agentsEnAttente.length ? (
            <button type="button" className="bt bleu" disabled={!!occupe} onClick={preparerAgents} data-preparer-agents>
              Préparer les ordres
            </button>
          ) : null}
        </header>
        <div className="pn-c">
          <p className="gc-p">
            Un agent ne change ce qu&apos;il accepte que par un ordre signé : <span className="mono">core.rp.add</span>, deux appareils qu&apos;il connaît.
            Le serveur central ne peut pas le faire seul. Signez ces ordres depuis l&apos;ancienne adresse, avec vos passkeys actuelles.
          </p>
          {v.agents.length ? (
            <table className="tb" data-agents-domaine-principal>
              <thead>
                <tr>
                  <th>Agent</th>
                  <th>Adresse épinglée</th>
                  <th>{v.principal}</th>
                </tr>
              </thead>
              <tbody>
                {v.agents.map((a) => {
                  const ordre = prepares?.ordres.find((o) => o.hote === a.hote);
                  return (
                    <tr key={a.agent} data-agent={a.agent} data-accepte={a.accepte ? "oui" : "non"}>
                      <td>
                        <b>{a.hote}</b>
                        {a.projet ? <span className="t3"> · {a.projet}</span> : null}
                      </td>
                      <td className="mono">{a.domaine_epingle}</td>
                      <td>
                        {a.accepte ? (
                          <span className="et et-ok">
                            <i className="d ok" />
                            acceptée
                          </span>
                        ) : !a.sait ? (
                          <span className="et et-alerte">
                            <i className="d alerte" />
                            agent à mettre à jour
                          </span>
                        ) : ordre ? (
                          <Link href={`/domaine-principal?ordre=${encodeURIComponent(ordre.id)}`}>Relire et signer</Link>
                        ) : (
                          <span className="et et-alerte">
                            <i className="d alerte" />
                            en attente
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <p className="t3">Aucun agent approuvé dans cet espace.</p>
          )}
          {prepares?.sans_ordre.length ? (
            <ul className="t3">
              {prepares.sans_ordre.map((x) => (
                <li key={`${x.hote}-${x.raison}`}>
                  {x.hote} : {x.raison}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </section>

      <section className="pn" aria-labelledby="dp-2">
        <header className="pn-t">
          <h2 id="dp-2">2. Vos appareils sur {v.principal}</h2>
          {v.ici_ancien ? (
            <button type="button" className="bt bleu" disabled={!!occupe} onClick={arriver} data-arrivee-principal>
              Créer la passkey de cet appareil là-bas
            </button>
          ) : null}
        </header>
        <div className="pn-c">
          <p className="gc-p">
            Une passkey appartient à son adresse : celles de l&apos;ancienne ne fonctionnent pas sur {v.principal}. Depuis l&apos;ancienne adresse, un lien
            à usage unique (confirmé par votre passkey) ouvre la création d&apos;une passkey sur la nouvelle. Faites-le sur chaque appareil, puis
            diffusez chaque nouvelle passkey à vos agents (bouton ci-dessous, une fois l&apos;étape 1 signée) et signez ces ordres depuis l&apos;ancienne adresse.
          </p>
          <table className="tb" data-passkeys-domaines>
            <thead>
              <tr>
                <th>Passkey</th>
                <th>Adresse</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {v.passkeys.map((p) => (
                <tr key={p.id}>
                  <td>
                    <b>{p.libelle}</b>
                    {p.suspendue ? <span className="pa rouge">suspendue</span> : null}
                  </td>
                  <td className="mono">{p.domaine}</td>
                  <td>
                    {p.domaine === v.principal ? (
                      <button type="button" className="bt sec" disabled={!!occupe} onClick={() => diffuser(p.id, p.libelle)} data-diffuser-passkey>
                        {occupe === `diffusion-${p.id}` ? "Préparation…" : "Préparer l'ajout chez mes agents"}
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {sansNouveau ? <p className="t3">Aucune passkey encore créée sur {v.principal}.</p> : null}
        </div>
      </section>

      <section className="pn" aria-labelledby="dp-3">
        <header className="pn-t">
          <h2 id="dp-3">3. Fin de la transition</h2>
        </header>
        <div className="pn-c">
          <p className="gc-p">
            Quand tous vos agents acceptent {v.principal} et que vos appareils y ont leur passkey, l&apos;exploitant retire l&apos;ancienne adresse :
            elle n&apos;est plus servie. Les agents gardent leur adresse épinglée, sans effet : plus aucune session ne peut y signer. Pensez à faire
            pointer chaque agent vers <span className="mono">{v.url}</span> (option <span className="mono">--central</span>) avant la coupure de
            l&apos;ancienne adresse.
          </p>
        </div>
      </section>
    </>
  );
}
