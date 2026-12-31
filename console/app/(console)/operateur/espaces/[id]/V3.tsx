"use client";
// Back-office V3 · fiche d'un espace : onglets de lecture (ordres, alertes, canaux et intégrations, domaine/SSO/SCIM,
// journal), gestes (adresse, résiliation, réouverture), notes et étiquettes du support. Cibles des canaux jamais montrées.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Etat, Panneau, PanneauAttente } from "@/components/planche";
import { Icone } from "@/components/Icone";
import { api } from "@/lib/api";
import {
  type ComplementsEspace, date, type Geste, gesteConfirme, LIBELLE_STATUT_ORDRE, lireOperateur, peutAdmin, type RoleOperateur,
} from "@/lib/operateur";
import { Messages, NotesEtiquettes } from "../../communs";

const ONGLETS = [
  { cle: "ordres", texte: "Ordres" },
  { cle: "alertes", texte: "Alertes" },
  { cle: "canaux", texte: "Canaux et webhook" },
  { cle: "identite", texte: "Domaine, SSO, SCIM" },
  { cle: "journal", texte: "Journal" },
] as const;

export function EspaceV3({ espaceId, slug, etat, vous, role, onFait }: { espaceId: string; slug: string; etat: string; vous: boolean; role: RoleOperateur | null; onFait: () => void }) {
  const [c, setC] = useState<ComplementsEspace | null>(null);
  const [onglet, setOnglet] = useState<(typeof ONGLETS)[number]["cle"]>("ordres");
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);
  const [adresse, setAdresse] = useState("");
  const [confirmeAdresse, setConfirmeAdresse] = useState("");
  const [motif, setMotif] = useState("");

  const charger = useCallback(() => {
    lireOperateur<ComplementsEspace>(`/v1/operateur/espaces/${encodeURIComponent(espaceId)}/complements`).then(setC, (x) => setErreur(x instanceof Error ? x.message : String(x)));
  }, [espaceId]);
  useEffect(() => charger(), [charger]);

  async function geste(nom: Geste, appel: Parameters<typeof gesteConfirme>[2], fait: string) {
    setOccupe(true);
    setErreur(null);
    setInfo(null);
    const err = await gesteConfirme(nom, espaceId, appel);
    setOccupe(false);
    if (err) setErreur(err);
    else {
      setInfo(fait);
      charger();
      onFait();
    }
  }

  if (!c) return erreur ? <Messages erreur={erreur} info={null} /> : <PanneauAttente titre="Compléments" lignes={4} />;
  const base = `/v1/operateur/espaces/${encodeURIComponent(espaceId)}`;
  const admin = peutAdmin(role) && !vous;

  return (
    <>
      <Messages erreur={erreur} info={info} />
      <Panneau titre="Activité de l'espace" droite="lecture seule">
        <div className="op-onglets" role="tablist" aria-label="Activité de l'espace">
          {ONGLETS.map((o) => (
            <button key={o.cle} type="button" role="tab" aria-selected={onglet === o.cle} onClick={() => setOnglet(o.cle)}>
              {o.texte}
            </button>
          ))}
        </div>
        <div style={{ marginTop: 12 }}>
          {onglet === "ordres" ? (
            c.ordres.length === 0 ? (
              <p className="op-vide">Aucun ordre.</p>
            ) : (
              <div className="op-defile">
                <table className="tb">
                  <thead>
                    <tr>
                      <th>Créé</th>
                      <th>Projet</th>
                      <th>Action</th>
                      <th>Statut</th>
                      <th>Signatures</th>
                    </tr>
                  </thead>
                  <tbody>
                    {c.ordres.map((o) => (
                      <tr key={o.id}>
                        <td className="t3">{date(o.cree_le)}</td>
                        <td>
                          {o.projet} · {o.env}
                        </td>
                        <td className="mono">{o.action}</td>
                        <td>{LIBELLE_STATUT_ORDRE[o.statut] ?? o.statut}</td>
                        <td>{o.signatures}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : onglet === "alertes" ? (
            c.alertes.length === 0 ? (
              <p className="op-vide">Aucune alerte.</p>
            ) : (
              <dl className="op-def">
                {c.alertes.map((a) => (
                  <div key={a.id} style={{ display: "contents" }}>
                    <dt className="t3">{date(a.ouverte_le)}</dt>
                    <dd>
                      <Etat ton={a.resolue_le ? "" : a.gravite === "panne" ? "panne" : "alerte"}>{a.resolue_le ? "résolue" : a.gravite}</Etat> {a.titre}
                    </dd>
                  </div>
                ))}
              </dl>
            )
          ) : onglet === "canaux" ? (
            <dl className="op-def">
              <dt>Webhook</dt>
              <dd>{c.webhook ? (c.webhook.desactive_le ? `désactivé par le support le ${date(c.webhook.desactive_le)}` : `actif depuis le ${date(c.webhook.cree_le)}`) : "aucun"}</dd>
              {c.canaux.length === 0 ? (
                <>
                  <dt>Canaux</dt>
                  <dd>aucun</dd>
                </>
              ) : (
                c.canaux.map((k) => (
                  <div key={k.id} style={{ display: "contents" }}>
                    <dt>
                      {k.libelle} · {k.type}
                    </dt>
                    <dd>
                      {!k.actif ? "désactivé" : k.dernier_ok === false ? <Etat ton="alerte">{k.derniere_erreur ?? "en erreur"}</Etat> : k.dernier_envoi ? `dernier envoi ${date(k.dernier_envoi)}` : "jamais utilisé"}
                    </dd>
                  </div>
                ))
              )}
            </dl>
          ) : onglet === "identite" ? (
            <dl className="op-def">
              <dt>Domaine</dt>
              <dd>{c.domaine ? `${c.domaine.nom} · ${c.domaine.actif_le ? "actif" : c.domaine.verifie_le ? "vérifié, pas encore actif" : "non vérifié"}` : "aucun"}</dd>
              <dt>SSO</dt>
              <dd>{c.sso ? `${c.sso.nom} · ${c.sso.actif ? "actif" : "inactif"}${c.sso.obligatoire ? " · obligatoire" : ""}${c.sso.provisionnement ? " · provisionnement" : ""}` : "aucun"}</dd>
              <dt>SCIM</dt>
              <dd>{c.scim ? `jeton créé le ${date(c.scim.cree_le)} · utilisé ${c.scim.utilise_le ? `le ${date(c.scim.utilise_le)}` : "jamais"}` : "aucun"}</dd>
              <dt>Gestes</dt>
              <dd>
                <Link href="/operateur/integrations">Intégrations</Link> : couper le webhook, un canal, le domaine, le SSO ou le jeton SCIM.
              </dd>
            </dl>
          ) : c.journal.length === 0 ? (
            <p className="op-vide">Journal vide.</p>
          ) : (
            <div className="op-defile">
              <table className="tb">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Type</th>
                    <th>Détail</th>
                  </tr>
                </thead>
                <tbody>
                  {c.journal.map((j) => (
                    <tr key={j.seq}>
                      <td className="t3">{date(j.at)}</td>
                      <td className="mono">{j.type}</td>
                      <td>
                        <div className="op-resume mono">{j.resume}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Panneau>

      <div className="op-grille">
        <Panneau titre="Notes du support" droite="jamais montrées au client">
          <NotesEtiquettes genre="espace" cible={espaceId} valeur={c} onFait={charger} />
        </Panneau>
        {admin ? (
          <Panneau titre="Adresse et cycle de vie" droite="confirmés par votre passkey">
            <div className="op-formulaire">
              <form className="op-ligne" onSubmit={(e) => (e.preventDefault(), geste("adresse", (confirmation) => api.post(`${base}/adresse`, { adresse, confirmation }), "Adresse changée : connexion par code de secours, SSO et invitations passent par la nouvelle."))}>
                <div className="op-champ" style={{ flex: 1 }}>
                  <label htmlFor="op-adresse">Nouvelle adresse (actuelle : {slug})</label>
                  <div className="in-f mono">
                    <input id="op-adresse" value={adresse} onChange={(e) => setAdresse(e.target.value)} placeholder={slug} autoComplete="off" />
                  </div>
                </div>
                <button type="submit" className="bt sec" disabled={occupe || !adresse.trim()}>
                  Changer l&apos;adresse
                </button>
              </form>
              {c.resilie_le ? (
                <div className="op-danger">
                  <h3>Espace résilié le {date(c.resilie_le)}</h3>
                  <p className="t3" style={{ margin: 0 }}>
                    Lecture seule jusqu&apos;au {date(c.lecture_jusqua)}, puis suppression définitive. La réouverture le remet en Solo.
                  </p>
                  <div className="op-actions">
                    <button type="button" className="bt bleu" disabled={occupe} onClick={() => geste("rouvrir", (confirmation) => api.post(`${base}/reouverture`, { confirmation }), "Espace rouvert (en Solo).")}>
                      <Icone nom="rotate-ccw" />
                      Rouvrir l&apos;espace
                    </button>
                  </div>
                </div>
              ) : etat !== "supprime" ? (
                <form className="op-danger" onSubmit={(e) => (e.preventDefault(), geste("resilier", (confirmation) => api.post(`${base}/resiliation`, { adresse: confirmeAdresse, motif, confirmation }), "Espace résilié : lecture seule pendant 30 jours."))}>
                  <h3>Résilier l&apos;espace</h3>
                  <p className="t3" style={{ margin: 0 }}>
                    Lecture seule pendant 30 jours puis suppression définitive ; ordres ouverts abandonnés, invitations révoquées, facturation arrêtée. Aucune
                    fermeture n&apos;est envoyée aux agents (c&apos;est un ordre signé par l&apos;espace) : ils ne reçoivent simplement plus rien.
                  </p>
                  <div className="op-champ">
                    <label htmlFor="op-motif-res">Motif</label>
                    <div className="in-f">
                      <input id="op-motif-res" value={motif} onChange={(e) => setMotif(e.target.value)} />
                    </div>
                  </div>
                  <div className="op-champ">
                    <label htmlFor="op-conf-res">Retapez l&apos;adresse de l&apos;espace ({slug})</label>
                    <div className="in-f mono">
                      <input id="op-conf-res" value={confirmeAdresse} onChange={(e) => setConfirmeAdresse(e.target.value)} autoComplete="off" />
                    </div>
                  </div>
                  <div className="op-actions">
                    <button type="submit" className="bt danger" disabled={occupe || confirmeAdresse.trim() !== slug || motif.trim().length < 3}>
                      Résilier
                    </button>
                  </div>
                </form>
              ) : null}
            </div>
          </Panneau>
        ) : null}
      </div>
    </>
  );
}
