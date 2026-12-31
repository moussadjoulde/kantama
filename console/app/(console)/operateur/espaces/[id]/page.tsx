"use client";
// Back-office opérateur · fiche d'un espace : usage, membres, projets, agents, journal ; gestes (suspendre, réactiver),
// chacun confirmé par la passkey de l'opérateur. Kantama est gratuit (D411) : plus de formule, d'essai ni de facture.

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Etat, Panneau, PanneauAttente, Titre } from "@/components/planche";
import { api } from "@/lib/api";
import {
  date, depuis, type EspaceDetail, gesteConfirme, LIBELLE_ETAT_COMPTE, LIBELLE_ETAT_ESPACE, lireOperateur, peutAdmin, peutFinance, TON_ETAT,
} from "@/lib/operateur";
import { useRole } from "../../communs";
import { EspaceV3 } from "./V3";

export default function EspaceOperateur() {
  const { id } = useParams<{ id: string }>();
  const role = useRole();
  const [e, setE] = useState<EspaceDetail | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);
  const [motif, setMotif] = useState("");

  const charger = useCallback(() => {
    lireOperateur<EspaceDetail>(`/v1/operateur/espaces/${encodeURIComponent(id)}`).then(
      (d) => (d ? setE(d) : setErreur("Espace introuvable.")),
      (x) => setErreur(x instanceof Error ? x.message : String(x)),
    );
  }, [id]);
  useEffect(() => charger(), [charger]);

  async function geste(nom: Parameters<typeof gesteConfirme>[0], appel: Parameters<typeof gesteConfirme>[2], fait: string) {
    setOccupe(true);
    setErreur(null);
    setInfo(null);
    const err = await gesteConfirme(nom, id, appel);
    setOccupe(false);
    if (err) setErreur(err);
    else {
      setInfo(fait);
      charger();
    }
  }

  if (!e) {
    return erreur ? (
      <p className="k-err" role="alert">
        <Icone nom="alert-triangle" />
        {erreur}
      </p>
    ) : (
      <PanneauAttente titre="Espace" lignes={6} />
    );
  }

  const base = `/v1/operateur/espaces/${encodeURIComponent(e.id)}`;
  return (
    <>
      <Titre
        h1={e.slug}
        sous={
          <>
            <Link href="/operateur/espaces">Espaces</Link> · créé le {date(e.cree_le)} · <Etat ton={TON_ETAT[e.etat]}>{LIBELLE_ETAT_ESPACE[e.etat]}</Etat>
          </>
        }
      />
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {info ? (
        <p className="op-ok" role="status">
          <Icone nom="circle-check" />
          {info}
        </p>
      ) : null}

      <div className="op-grille">
        <Panneau titre="Usage">
          <dl className="op-def">
            {(["membres", "projets", "agents"] as const).map((k) => (
              <div key={k} style={{ display: "contents" }}>
                <dt>{k[0].toUpperCase() + k.slice(1)}</dt>
                <dd>
                  {e.usage[k].utilise}
                </dd>
              </div>
            ))}
          </dl>
        </Panneau>

        <Panneau titre="Gestes de l'exploitant" droite="confirmés par votre passkey">
          <div className="op-actions" style={{ flexDirection: "column", alignItems: "stretch" }}>
            {!peutFinance(role) ? <p className="op-vide">Rôle « support » : lecture seule.</p> : null}
            {!peutAdmin(role) ? null : e.etat === "suspendu" ? (
              <>
                <p className="op-vide">
                  Suspendu le {date(e.suspendu_le)} : « {e.suspendu_motif} ». Ses membres ne peuvent plus se connecter ni préparer d&apos;ordre ; ses agents
                  restent connectés.
                </p>
                <button type="button" className="bt bleu" disabled={occupe} onClick={() => geste("reactiver", (confirmation) => api.post(`${base}/reactivation`, { confirmation }), "Espace réactivé.")}>
                  <Icone nom="play" />
                  Réactiver l&apos;espace
                </button>
              </>
            ) : e.etat === "actif" || e.etat === "resilie" ? (
              <form
                className="op-actions"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  geste("suspendre", (confirmation) => api.post(`${base}/suspension`, { motif, confirmation }), "Espace suspendu : ses sessions sont fermées.");
                }}
              >
                <div className="op-champ" style={{ flex: 1 }}>
                  <label htmlFor="op-motif">Motif de la suspension (vu dans le journal)</label>
                  <div className="in-f">
                    <input id="op-motif" required minLength={3} maxLength={200} value={motif} onChange={(x) => setMotif(x.target.value)} placeholder="Impayé depuis 30 jours" />
                  </div>
                </div>
                <button type="submit" className="bt danger" disabled={occupe || motif.trim().length < 3}>
                  <Icone nom="ban" />
                  Suspendre
                </button>
              </form>
            ) : null}

          </div>
        </Panneau>
      </div>

      <EspaceV3 espaceId={e.id} slug={e.slug} etat={e.etat} vous={false} role={role} onFait={charger} />

      <Panneau titre="Membres" droite={String(e.membres.length)}>
        <div className="op-defile">
          <table className="tb">
            <thead>
              <tr>
                <th>Nom</th>
                <th>E-mail</th>
                <th>Rôle</th>
                <th>État</th>
                <th>Passkeys</th>
              </tr>
            </thead>
            <tbody>
              {e.membres.map((m) => (
                <tr key={m.id}>
                  <td>
                    <Link href={`/operateur/utilisateurs/${encodeURIComponent(m.id)}`}>{m.nom}</Link>
                  </td>
                  <td className="mono">{m.email}</td>
                  <td>{m.role === "proprietaire" ? "propriétaire" : "membre"}</td>
                  <td>
                    <Etat ton={TON_ETAT[m.etat]}>{LIBELLE_ETAT_COMPTE[m.etat]}</Etat>
                  </td>
                  <td>{m.passkeys}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panneau>

      <div className="op-grille">
        <Panneau titre="Projets" droite={String(e.projets.length)}>
          {e.projets.length === 0 ? (
            <p className="op-vide">Aucun projet.</p>
          ) : (
            <ul className="op-def" style={{ listStyle: "none", padding: 0, display: "flex", flexDirection: "column" }}>
              {e.projets.map((p) => (
                <li key={p.nom}>
                  <b>{p.libelle}</b> <span className="t3 mono">{p.nom}</span> · {p.environnements.join(", ") || "aucun environnement"}
                  {p.en_pause ? " · en pause" : ""}
                </li>
              ))}
            </ul>
          )}
        </Panneau>
        <Panneau titre="Agents" droite={String(e.agents.length)}>
          {e.agents.length === 0 ? (
            <p className="op-vide">Aucun agent.</p>
          ) : (
            <dl className="op-def">
              {e.agents.map((a) => (
                <div key={a.id} style={{ display: "contents" }}>
                  <dt className="mono">{a.hote}</dt>
                  <dd>
                    {a.statut} · {a.version} · {a.systeme} · battement {depuis(a.dernier_signe)}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </Panneau>
      </div>

      <div className="op-grille">
        <Panneau titre="Journal récent" droite="30 derniers">
          {e.journal.length === 0 ? (
            <p className="op-vide">Journal vide.</p>
          ) : (
            <dl className="op-def">
              {e.journal.map((j) => (
                <div key={j.seq} style={{ display: "contents" }}>
                  <dt className="t3">{date(j.at)}</dt>
                  <dd className="mono">{j.type}</dd>
                </div>
              ))}
            </dl>
          )}
        </Panneau>
      </div>
    </>
  );
}
