"use client";
// Provisionnement SCIM 2.0 (lot H, docs/protocole-central-agent.md §46, décisions D188 et suivantes). Formule Entreprise.
// Le fournisseur d'identité de l'entreprise crée, désactive et supprime les membres ; un départ coupe tout de suite
// l'accès à la console, et prépare le retrait chez les agents (core.member.remove), qu'un gestionnaire SIGNE : le
// central ne retire jamais seul une passkey de la confiance d'un agent. Pièces des réglages (pn, tb, gc-kv), sans maquette.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { PanneauAttente } from "@/components/planche";
import { Enclos } from "@/components/marque";
import { useSession } from "@/components/session";
import { api, type ScimVue } from "@/lib/api";
import { confirmer } from "@/lib/confirmation";
import { useFlux } from "@/lib/flux";
import { PasskeyAnnulee } from "@/lib/webauthn";
import "../domaine/domaine.css";
import "../authentification-unique/sso.css";
import "./provisionnement.css";

const jour = (t: number) => new Date(t * 1000).toLocaleString("fr-FR", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
const heure = (t: number) => new Date(t * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function Copier({ texte, nom }: { texte: string; nom: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button type="button" className="dm-cp" aria-label={`Copier ${nom}`}
      onClick={() => navigator.clipboard?.writeText(texte).then(() => (setOk(true), setTimeout(() => setOk(false), 1500)), () => undefined)}>
      <Icone nom={ok ? "check" : "copy"} />
    </button>
  );
}

export default function Provisionnement() {
  const { moi } = useSession();
  const [v, setV] = useState<ScimVue | null>(null);
  const [clair, setClair] = useState<string | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [occupe, setOccupe] = useState<string | null>(null);
  const [revoquer, setRevoquer] = useState(false);

  const charger = useCallback(async () => {
    try {
      setV(await api.get<ScimVue>("/v1/scim"));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Réglages illisibles.");
    }
  }, []);
  useEffect(() => {
    charger();
  }, [charger]);
  // Chaque appel du fournisseur qui change un membre s'inscrit à l'Activité : le journal des appels se relit.
  useFlux((e) => {
    if (e.type.startsWith("scim.") || e.type.startsWith("membre.")) charger();
  });

  async function creer() {
    setOccupe("jeton");
    setErreur(null);
    try {
      const confirmation = await confirmer("scim.jeton", moi.espace.id);
      const r = await api.post<ScimVue>("/v1/scim/jeton", { confirmation });
      setClair(r.jeton_clair ?? null);
      setV(r);
    } catch (e) {
      setErreur(e instanceof PasskeyAnnulee ? "Confirmation annulée sur l'appareil : rien n'a changé." : e instanceof Error ? e.message : "Création impossible.");
    } finally {
      setOccupe(null);
    }
  }

  async function retirerJeton() {
    setOccupe("revoquer");
    setErreur(null);
    try {
      setV(await api.delete<ScimVue>("/v1/scim/jeton"));
      setClair(null);
      setRevoquer(false);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Révocation impossible.");
    } finally {
      setOccupe(null);
    }
  }

  const peutEcrire = !!v?.gestionnaire && v.droit && !moi.resiliation;

  return (
    <>
      <div className="tt">
        <div>
          <h1>Provisionnement (SCIM)</h1>
          <p>Le fournisseur d&apos;identité crée, désactive et retire les membres · formule Entreprise · un départ se signe chez les agents</p>
        </div>
      </div>

      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}

      {v && !v.droit && !v.fige ? (
        <section className="pn dm-avis" data-hors-formule>
          <div className="pn-c">
            <p className="gc-p">
              Le provisionnement SCIM fait partie de la formule Entreprise (formule actuelle : {v.formule}). <Link href="/formule">Voir la formule</Link>
            </p>
          </div>
        </section>
      ) : null}
      {v?.fige ? (
        <section className="pn dm-avis" data-fige>
          <div className="pn-c">
            <p className="gc-p">
              <Icone nom="lock" /> La formule {v.formule} ne comprend plus SCIM : le fournisseur ne crée ni ne réactive plus personne. Ses désactivations et
              suppressions passent toujours : couper un accès ne dépend jamais de la formule. <Link href="/formule">Voir la formule</Link>
            </p>
          </div>
        </section>
      ) : null}

      <section className="pn so-principe" data-principe>
        <div className="pn-c">
          <p className="gc-p">
            <Enclos part={1} taille={14} etat="vous" /> Un membre désactivé chez le fournisseur perd <b>tout de suite</b> l&apos;accès à la console : sessions,
            flux en direct et jetons d&apos;assistants sont coupés. Ses passkeys restent dans la confiance de vos agents tant qu&apos;un gestionnaire n&apos;a pas
            signé son retrait : la console le prépare et l&apos;annonce dans les Alertes (« départ à signer »). Un nouveau venu arrive « en attente », comme une
            invitation.
          </p>
        </div>
      </section>

      {v ? (
        <div className="dm-g" key="scim">
          <section className="pn" data-scim-jeton={v.jeton ? "oui" : "non"}>
            <header className="pn-t">
              <Icone nom="key-round" />
              <b>Connexion du fournisseur</b>
              <span className="pn-d">{v.jeton ? "jeton actif" : "aucun jeton"}</span>
            </header>
            <div className="pn-c">
              <p className="gc-p">Okta, Microsoft Entra ID… : dans l&apos;application SCIM du fournisseur, reportez l&apos;adresse et le jeton porteur.</p>
              <div className="lb">Adresse de base SCIM</div>
              <div className="dm-tw">
                <table className="tb dm-dns">
                  <tbody>
                    <tr>
                      <td className="mono dm-v" data-adresse>
                        {v.adresse} <Copier texte={v.adresse} nom="l'adresse" />
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              {v.jeton ? (
                <>
                  <div className="gc-kv">
                    <span>Jeton</span>
                    <span className="mono" data-debut>
                      {v.jeton.debut}…
                    </span>
                  </div>
                  <div className="gc-kv">
                    <span>Créé</span>
                    <span>
                      le {jour(v.jeton.cree_le)}
                      {v.jeton.cree_par ? ` par ${v.jeton.cree_par}` : ""}
                    </span>
                  </div>
                  <div className="gc-kv">
                    <span>Dernier appel</span>
                    <span>{v.jeton.utilise_le ? jour(v.jeton.utilise_le) : "jamais"}</span>
                  </div>
                </>
              ) : null}
              {clair ? (
                <div className="pv-clair" data-jeton-clair>
                  <p className="gc-p ambre">Copiez ce jeton maintenant : il ne sera plus jamais affiché (seule son empreinte est gardée).</p>
                  <div className="dm-tw">
                    <table className="tb dm-dns">
                      <tbody>
                        <tr>
                          <td className="mono dm-v" data-jeton>
                            {clair} <Copier texte={clair} nom="le jeton" />
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : null}
              {peutEcrire ? (
                <div className="gc-bts">
                  <span>
                    <button type="button" className={v.jeton ? "bt sec" : "bt bleu"} onClick={creer} disabled={!!occupe} data-creer-jeton>
                      <Enclos part={1} taille={14} etat="vous" />
                      {occupe === "jeton" ? "En attente de la passkey…" : v.jeton ? "Remplacer le jeton avec ma passkey" : "Créer le jeton avec ma passkey"}
                    </button>
                  </span>
                </div>
              ) : null}
            </div>
            {v.jeton && v.gestionnaire && !moi.resiliation ? (
              <div className="pn-c dm-zr">
                {!revoquer ? (
                  <button type="button" className="bt disc" onClick={() => setRevoquer(true)} disabled={!!occupe} data-revoquer>
                    Révoquer le jeton
                  </button>
                ) : (
                  <>
                    <p className="gc-p">Le fournisseur ne pourra plus rien pousser. Les membres restent tels quels.</p>
                    <div className="gc-bts">
                      <span>
                        <button type="button" className="bt sec" onClick={() => setRevoquer(false)} disabled={!!occupe}>
                          Annuler
                        </button>
                        <button type="button" className="bt danger" onClick={retirerJeton} disabled={!!occupe} data-confirmer-revocation>
                          Révoquer
                        </button>
                      </span>
                    </div>
                  </>
                )}
              </div>
            ) : null}
          </section>

          <section className="pn" data-membres-scim>
            <header className="pn-t">
              <Icone nom="users" />
              <b>Membres tenus par le fournisseur</b>
              <span className="pn-d">{v.membres.tenus}</span>
            </header>
            <div className="pn-c">
              <div className="gc-kv">
                <span>En attente d&apos;approbation</span>
                <b data-en-attente>{v.membres.en_attente}</b>
              </div>
              <div className="gc-kv">
                <span>Désactivés</span>
                <b data-suspendus>{v.membres.suspendus}</b>
              </div>
              <p className="gc-p t3">
                Approuver un nouveau venu, ou signer un départ : <Link href="/membres">Membres</Link> · <Link href="/a-signer">À signer</Link>
              </p>
            </div>
          </section>
        </div>
      ) : (
        // Squelette : les deux panneaux, à leur place (remplacés sans rien pousser à l'arrivée).
        <div className="dm-g" key="attente">
          <PanneauAttente titre="Connexion du fournisseur" icone="key-round" lignes={4} />
          <PanneauAttente titre="Membres tenus par le fournisseur" icone="users" lignes={3} />
        </div>
      )}

      {v?.gestionnaire ? (
        <section className="pn pv-journal" data-journal-scim>
          <header className="pn-t">
            <Icone nom="scroll-text" />
            <b>Journal des appels</b>
            <span className="pn-d">{v.appels.length ? `${v.appels.length} derniers` : "aucun appel"}</span>
          </header>
          <div className="pn-c">
            {v.appels.length ? (
              <div className="dm-tw">
                <table className="tb pv-t">
                  <thead>
                    <tr>
                      <th>Heure</th>
                      <th>Requête</th>
                      <th>Réponse</th>
                      <th>Ce qui s&apos;est passé</th>
                    </tr>
                  </thead>
                  <tbody>
                    {v.appels.map((a) => (
                      <tr key={a.id} data-appel={a.statut}>
                        <td className="mono t3" title={jour(a.at)}>
                          {heure(a.at)}
                        </td>
                        <td className="mono">
                          {a.methode} {a.chemin}
                        </td>
                        <td>
                          <span className={`et et-${a.statut < 300 ? "ok" : a.statut < 500 ? "alerte" : "panne"}`}>
                            <i className={`d ${a.statut < 300 ? "ok" : a.statut < 500 ? "alerte" : "panne"}`} />
                            {a.statut}
                          </span>
                        </td>
                        <td>{a.resume}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="gc-p t3">Le fournisseur n&apos;a encore rien demandé. Ses appels s&apos;afficheront ici, sans le jeton.</p>
            )}
          </div>
        </section>
      ) : null}
    </>
  );
}
