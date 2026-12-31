"use client";
// Back-office V3 · jetons et intégrations de toute la plateforme : jetons d'assistant (MCP), webhooks, canaux d'alerte
// (ceux en erreur d'abord, avec la raison du service), domaines personnalisés, SSO et SCIM. Les cibles (adresses,
// jetons) ne sont jamais montrées. Gestes d'incident : révoquer, désactiver, retirer la vérification.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Etat, Panneau, PanneauAttente, Titre } from "@/components/planche";
import { api } from "@/lib/api";
import { date, depuis, type Geste, gesteConfirme, type IntegrationsOp, lireOperateur, peutAdmin } from "@/lib/operateur";
import { Messages, useRole } from "../communs";

export default function IntegrationsOperateur() {
  const role = useRole();
  const [i, setI] = useState<IntegrationsOp | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);

  const charger = useCallback(() => {
    lireOperateur<IntegrationsOp>("/v1/operateur/integrations").then(setI, (e) => setErreur(e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(() => charger(), [charger]);

  async function geste(nom: Geste, cible: string, chemin: string, fait: string) {
    setOccupe(true);
    setErreur(null);
    setInfo(null);
    const err = await gesteConfirme(nom, cible, (confirmation) => api.post(chemin, { confirmation }));
    setOccupe(false);
    if (err) setErreur(err);
    else {
      setInfo(fait);
      charger();
    }
  }

  if (!i) return erreur ? <Messages erreur={erreur} info={null} /> : <PanneauAttente titre="Intégrations" lignes={6} />;
  const admin = peutAdmin(role);
  const bouton = (texte: string, nom: Geste, cible: string, chemin: string, fait: string) =>
    admin ? (
      <button type="button" className="bt sec" disabled={occupe} onClick={() => geste(nom, cible, chemin, fait)}>
        {texte}
      </button>
    ) : null;
  const enErreur = i.canaux.filter((k) => k.en_erreur).length;

  return (
    <>
      <Titre h1="Intégrations" sous="Jetons, webhooks, canaux, domaines, SSO et SCIM de tous les espaces · aucune cible n'est montrée" />
      <Messages erreur={erreur} info={info} />

      <Panneau titre="Canaux d'alerte" droite={enErreur ? `${enErreur} en erreur` : String(i.canaux.length)}>
        {i.canaux.length === 0 ? (
          <p className="op-vide">Aucun canal.</p>
        ) : (
          <div className="op-defile">
            <table className="tb">
              <thead>
                <tr>
                  <th>Espace</th>
                  <th>Canal</th>
                  <th>État</th>
                  <th>Dernier envoi</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {i.canaux.map((k) => (
                  <tr key={k.id}>
                    <td>{k.espace}</td>
                    <td>
                      {k.libelle} · {k.type}
                    </td>
                    <td>{!k.actif ? "désactivé" : k.en_erreur ? <Etat ton="alerte">{k.derniere_erreur ?? "en erreur"}</Etat> : <Etat ton="ok">actif</Etat>}</td>
                    <td className="t3">{depuis(k.dernier_envoi)}</td>
                    <td>{k.actif ? bouton("Désactiver", "integration", k.espace_id, `/v1/operateur/canaux/${encodeURIComponent(k.id)}/desactivation`, "Canal désactivé.") : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panneau>

      <Panneau titre="Jetons d'assistant (MCP)" droite={`${i.jetons_mcp.filter((j) => j.actif).length} actifs`}>
        {i.jetons_mcp.length === 0 ? (
          <p className="op-vide">Aucun jeton.</p>
        ) : (
          <div className="op-defile">
            <table className="tb">
              <thead>
                <tr>
                  <th>Espace</th>
                  <th>Compte</th>
                  <th>Jeton</th>
                  <th>Usage</th>
                  <th>État</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {i.jetons_mcp.map((j) => (
                  <tr key={j.id}>
                    <td>{j.espace}</td>
                    <td>{j.compte}</td>
                    <td>
                      {j.nom} · {j.portee}
                    </td>
                    <td className="t3">
                      {j.appels} appels · {depuis(j.utilise_le)}
                    </td>
                    <td>{j.revoque_le ? `révoqué le ${date(j.revoque_le)}` : j.actif ? "actif" : "expiré"}</td>
                    <td>{j.actif ? bouton("Révoquer", "jeton", j.id, `/v1/operateur/jetons-mcp/${encodeURIComponent(j.id)}/revocation`, "Jeton révoqué.") : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panneau>

      <div className="op-grille">
        <Panneau titre="Webhooks" droite={String(i.webhooks.length)}>
          {i.webhooks.length === 0 ? (
            <p className="op-vide">Aucun webhook.</p>
          ) : (
            <dl className="op-def">
              {i.webhooks.map((w) => (
                <div key={w.espace_id} style={{ display: "contents" }}>
                  <dt>{w.espace}</dt>
                  <dd>
                    {w.desactive_le ? `désactivé le ${date(w.desactive_le)}` : w.derniere ? `dernière livraison ${w.derniere.ok ? "réussie" : `en échec (${w.derniere.statut_http ?? "—"})`} ${depuis(w.derniere.at)}` : "jamais livré"}{" "}
                    {!w.desactive_le ? bouton("Désactiver", "integration", w.espace_id, `/v1/operateur/webhooks/${encodeURIComponent(w.espace_id)}/desactivation`, "Webhook désactivé.") : null}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </Panneau>
        <Panneau titre="Domaines personnalisés" droite={String(i.domaines.length)}>
          {i.domaines.length === 0 ? (
            <p className="op-vide">Aucun domaine.</p>
          ) : (
            <dl className="op-def">
              {i.domaines.map((d) => (
                <div key={d.espace_id} style={{ display: "contents" }}>
                  <dt>{d.espace}</dt>
                  <dd>
                    <span className="mono">{d.nom}</span> · {d.actif_le ? "actif" : d.verifie_le ? "vérifié" : "non vérifié"}{" "}
                    {d.verifie_le || d.actif_le ? bouton("Retirer la vérification", "integration", d.espace_id, `/v1/operateur/domaines/${encodeURIComponent(d.espace_id)}/retrait-verification`, "Vérification retirée : le domaine ne répond plus.") : null}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </Panneau>
      </div>

      <div className="op-grille">
        <Panneau titre="SSO" droite={String(i.sso.length)}>
          {i.sso.length === 0 ? (
            <p className="op-vide">Aucun fournisseur.</p>
          ) : (
            <dl className="op-def">
              {i.sso.map((f) => (
                <div key={f.espace_id} style={{ display: "contents" }}>
                  <dt>{f.espace}</dt>
                  <dd>
                    {f.nom} · {f.actif ? "actif" : "inactif"}
                    {f.obligatoire ? " · obligatoire" : ""}{" "}
                    {f.actif || f.obligatoire ? bouton("Désactiver", "integration", f.espace_id, `/v1/operateur/sso/${encodeURIComponent(f.espace_id)}/desactivation`, "SSO désactivé : passkeys et codes de secours restent la porte.") : null}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </Panneau>
        <Panneau titre="SCIM" droite={String(i.scim.length)}>
          {i.scim.length === 0 ? (
            <p className="op-vide">Aucun jeton SCIM.</p>
          ) : (
            <dl className="op-def">
              {i.scim.map((j) => (
                <div key={j.espace_id} style={{ display: "contents" }}>
                  <dt>{j.espace}</dt>
                  <dd>
                    créé le {date(j.cree_le)} · utilisé {depuis(j.utilise_le)}{" "}
                    {bouton("Révoquer", "integration", j.espace_id, `/v1/operateur/scim/${encodeURIComponent(j.espace_id)}/revocation`, "Jeton SCIM révoqué.")}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </Panneau>
      </div>
      <p className="t4">
        Voir aussi la fiche de chaque espace : <Link href="/operateur/espaces">Espaces</Link>.
      </p>
    </>
  );
}
