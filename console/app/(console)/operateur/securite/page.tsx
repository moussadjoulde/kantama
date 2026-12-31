"use client";
// Back-office V3 · sécurité : connexions refusées récentes, adresses les plus en échec (24 h, 7 j), comptes verrouillés,
// passkeys désactivées par le support, blocages d'adresses IP (posés avec un motif et une date de fin facultative ;
// les agents ne sont concernés que si on le demande explicitement).

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Etat, Panneau, PanneauAttente, Titre } from "@/components/planche";
import { api } from "@/lib/api";
import { date, depuis, depuisSuivi, gesteConfirme, lireOperateur, peutAdmin, type SecuriteOp, versSecondes } from "@/lib/operateur";
import { Messages, useRole } from "../communs";

export default function SecuriteOperateur() {
  const role = useRole();
  const [s, setS] = useState<SecuriteOp | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);
  const [plage, setPlage] = useState("");
  const [motif, setMotif] = useState("");
  const [fin, setFin] = useState("");
  const [agents, setAgents] = useState(false);

  const charger = useCallback(() => {
    lireOperateur<SecuriteOp>("/v1/operateur/securite").then(setS, (e) => setErreur(e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(() => charger(), [charger]);

  async function geste(cible: string, appel: Parameters<typeof gesteConfirme>[2], fait: string) {
    setOccupe(true);
    setErreur(null);
    setInfo(null);
    const err = await gesteConfirme("blocage", cible, appel);
    setOccupe(false);
    if (err) setErreur(err);
    else {
      setInfo(fait);
      setPlage("");
      setMotif("");
      charger();
    }
  }

  if (!s) return erreur ? <Messages erreur={erreur} info={null} /> : <PanneauAttente titre="Sécurité" lignes={6} />;
  const admin = peutAdmin(role);
  const finS = versSecondes(fin);

  return (
    <>
      <Titre h1="Sécurité" sous={`Connexions et adresses ${depuisSuivi(s.suivi_depuis)}`} />
      <Messages erreur={erreur} info={info} />

      <div className="op-grille">
        <Panneau titre="Adresses les plus en échec · 24 h" droite={String(s.ip_24h.length)}>
          {s.ip_24h.length === 0 ? (
            <p className="op-vide">Aucun échec sur 24 h.</p>
          ) : (
            <dl className="op-def">
              {s.ip_24h.map((x) => (
                <div key={x.ip} style={{ display: "contents" }}>
                  <dt className="mono">{x.ip}</dt>
                  <dd>
                    {x.echecs} échec{x.echecs > 1 ? "s" : ""} · dernier {depuis(x.dernier)}{" "}
                    {admin ? (
                      <button type="button" className="op-lien" onClick={() => setPlage(x.ip)}>
                        bloquer…
                      </button>
                    ) : null}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </Panneau>
        <Panneau titre="Adresses les plus en échec · 7 jours" droite={String(s.ip_7j.length)}>
          {s.ip_7j.length === 0 ? (
            <p className="op-vide">Aucun échec sur 7 jours.</p>
          ) : (
            <dl className="op-def">
              {s.ip_7j.map((x) => (
                <div key={x.ip} style={{ display: "contents" }}>
                  <dt className="mono">{x.ip}</dt>
                  <dd>
                    {x.echecs} · dernier {depuis(x.dernier)}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </Panneau>
      </div>

      <Panneau titre="Blocages d'adresses" droite={`${s.blocages.filter((b) => b.actif).length} actifs`}>
        {admin ? (
          <form
            className="op-filtres"
            onSubmit={(e) => (
              e.preventDefault(),
              geste(plage.trim(), (confirmation) => api.post("/v1/operateur/blocages", { plage, motif, fin_le: finS, agents, confirmation }), "Adresse bloquée sur la connexion et les routes publiques sensibles.")
            )}
          >
            <div className="op-champ">
              <label htmlFor="bl-plage">Adresse ou plage</label>
              <div className="in-f mono">
                <input id="bl-plage" value={plage} onChange={(e) => setPlage(e.target.value)} placeholder="203.0.113.7 ou 203.0.113.0/24" />
              </div>
            </div>
            <div className="op-champ" style={{ minWidth: 220 }}>
              <label htmlFor="bl-motif">Motif</label>
              <div className="in-f">
                <input id="bl-motif" value={motif} onChange={(e) => setMotif(e.target.value)} placeholder="force brute sur la connexion" />
              </div>
            </div>
            <div className="op-champ">
              <label htmlFor="bl-fin">Jusqu&apos;au (facultatif)</label>
              <div className="in-f">
                <input id="bl-fin" type="date" value={fin} onChange={(e) => setFin(e.target.value)} />
              </div>
            </div>
            <label className="t3" style={{ display: "inline-flex", gap: 6, alignItems: "center", paddingBottom: 8 }}>
              <input type="checkbox" checked={agents} onChange={(e) => setAgents(e.target.checked)} />
              Aussi pour les agents
            </label>
            <button type="submit" className="bt danger" disabled={occupe || !plage.trim() || motif.trim().length < 3}>
              <Icone nom="ban" />
              Bloquer
            </button>
          </form>
        ) : null}
        {s.blocages.length === 0 ? (
          <p className="op-vide">Aucun blocage.</p>
        ) : (
          <div className="op-defile">
            <table className="tb">
              <thead>
                <tr>
                  <th>Plage</th>
                  <th>Motif</th>
                  <th>Posé</th>
                  <th>Fin</th>
                  <th>Refus</th>
                  <th>État</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {s.blocages.map((b) => (
                  <tr key={b.id}>
                    <td className="mono">{b.plage}</td>
                    <td>
                      {b.motif}
                      {b.agents ? <span className="t4"> · agents compris</span> : null}
                    </td>
                    <td className="t3">{date(b.cree_le)}</td>
                    <td className="t3">{b.fin_le ? date(b.fin_le) : "—"}</td>
                    <td>{b.refus}</td>
                    <td>{b.actif ? <Etat ton="panne">actif</Etat> : b.retire_le ? "retiré" : "expiré"}</td>
                    <td>
                      {b.actif && admin ? (
                        <button type="button" className="bt sec" disabled={occupe}
                          onClick={() => geste(b.id, (confirmation) => api.post(`/v1/operateur/blocages/${encodeURIComponent(b.id)}/retrait`, { confirmation }), "Blocage retiré.")}>
                          Retirer
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panneau>

      <Panneau titre="Connexions refusées récentes" droite={String(s.echecs.length)}>
        {s.echecs.length === 0 ? (
          <p className="op-vide">Aucune connexion refusée.</p>
        ) : (
          <div className="op-defile">
            <table className="tb">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Adresse</th>
                  <th>Méthode</th>
                  <th>Raison</th>
                  <th>Compte</th>
                </tr>
              </thead>
              <tbody>
                {s.echecs.map((x, n) => (
                  <tr key={n}>
                    <td className="t3">{date(x.at)}</td>
                    <td className="mono">{x.ip ?? "—"}</td>
                    <td>{x.methode}</td>
                    <td>{x.raison ?? "—"}</td>
                    <td className="mono">{x.compte ?? (x.espace ? `espace ${x.espace}` : "inconnu")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panneau>

      <div className="op-grille">
        <Panneau titre="Comptes verrouillés" droite={String(s.verrouilles.length)}>
          {s.verrouilles.length === 0 ? (
            <p className="op-vide">Aucun compte verrouillé.</p>
          ) : (
            <dl className="op-def">
              {s.verrouilles.map((u) => (
                <div key={u.id} style={{ display: "contents" }}>
                  <dt>
                    <Link href={`/operateur/utilisateurs/${encodeURIComponent(u.id)}`}>{u.nom}</Link>
                  </dt>
                  <dd>
                    {u.espace} · depuis le {date(u.verrouille_le)}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </Panneau>
        <Panneau titre="Passkeys désactivées par le support" droite={String(s.passkeys_desactivees.length)}>
          {s.passkeys_desactivees.length === 0 ? (
            <p className="op-vide">Aucune.</p>
          ) : (
            <dl className="op-def">
              {s.passkeys_desactivees.map((p, n) => (
                <div key={n} style={{ display: "contents" }}>
                  <dt className="mono">{p.compte}</dt>
                  <dd>
                    {p.libelle} · {date(p.desactivee_le)} · {p.motif ?? ""}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </Panneau>
      </div>
    </>
  );
}
