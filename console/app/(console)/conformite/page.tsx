"use client";
// Conformité (lot K, Entreprise) : un rapport pour un auditeur, sur une période — ordres et signataires, gels et
// politiques, dérives et leur traitement, accès, essais de restauration. Seulement des faits tirés des données, chacun
// avec ses preuves signées ; jamais de score. JSON vérifiable hors ligne et page imprimable ; l'historique est gardé.

import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { api, ErreurApi, type ConformiteVue, type RapportConformiteVue } from "@/lib/api";
import { depuisJour, derniersJours, versJour } from "@/lib/derive";
import { date } from "@/lib/ordre";
import "./conformite.css";

const PREREGLAGES: [string, number][] = [
  ["30 derniers jours", 30],
  ["90 derniers jours", 90],
  ["12 derniers mois", 365],
];

function Resume({ r }: { r: RapportConformiteVue }) {
  const o = r.resume.ordres as { total?: number } | null;
  const d = r.resume.derives as { constatees?: number; ouvertes?: number } | null;
  const s = r.resume.restaurations as { reussis?: number; essais?: number } | null;
  return (
    <span className="t3">
      {o?.total ?? 0} ordre{(o?.total ?? 0) > 1 ? "s" : ""} · {d?.constatees ?? 0} dérive{(d?.constatees ?? 0) > 1 ? "s" : ""}
      {d?.ouvertes ? ` (${d.ouvertes} ouverte${d.ouvertes > 1 ? "s" : ""})` : ""} · {s?.reussis ?? 0}/{s?.essais ?? 0} essai{(s?.essais ?? 0) > 1 ? "s" : ""} réussi
      {(s?.reussis ?? 0) > 1 ? "s" : ""}
    </span>
  );
}

export default function Conformite() {
  const [v, setV] = useState<ConformiteVue | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const init = derniersJours(30);
  const [du, setDu] = useState(versJour(init.debut));
  const [au, setAu] = useState(versJour(init.fin));
  const [enCours, setEnCours] = useState(false);

  const recharger = useCallback(async () => {
    try {
      setV(await api.get<ConformiteVue>("/v1/conformite"));
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Conformité illisible.");
    }
  }, []);
  useEffect(() => {
    recharger();
  }, [recharger]);

  async function generer(e: React.FormEvent) {
    e.preventDefault();
    const debut = depuisJour(du);
    const fin = depuisJour(au, true);
    if (debut === null || fin === null || fin <= debut) {
      setErreur("Période : une date de début, puis une date de fin.");
      return;
    }
    setEnCours(true);
    setErreur(null);
    try {
      await api.post<RapportConformiteVue>("/v1/conformite/rapports", { debut, fin: Math.min(fin, Math.floor(Date.now() / 1000)) });
      await recharger();
    } catch (err) {
      setErreur(err instanceof ErreurApi && err.statut === 402 ? "Le rapport de conformité fait partie de la formule Entreprise." : err instanceof Error ? err.message : "Génération impossible.");
    }
    setEnCours(false);
  }

  return (
    <>
      <div className="tt">
        <div>
          <h1>Conformité</h1>
          <p>Un rapport pour un auditeur : des faits tirés de l&apos;Activité, chacun avec sa preuve signée, vérifiable sans Kantama</p>
        </div>
      </div>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {!v ? (
        erreur ? null : <div className="k-pouls" style={{ height: 200, borderRadius: 8, background: "var(--n2)" }} />
      ) : (
        <>
          {!v.droit ? (
            <div className="gb-ban" data-formule>
              <Icone nom="lock" />
              <div>
                <b>Rapport de conformité : formule Entreprise</b>
                <p>
                  Les rapports déjà générés restent lisibles ; en générer un nouveau demande la formule Entreprise. <a href="/formule">Voir les formules</a>
                </p>
              </div>
            </div>
          ) : null}
          <div className="gb-g3">
            <section className="pn gb-pl" data-historique>
              <header className="pn-t">
                <b>Rapports générés</b>
                <span className="pn-d">{v.rapports.length ? `${v.rapports.length} rapport${v.rapports.length > 1 ? "s" : ""}` : "aucun"}</span>
              </header>
              <div className="pn-c">
                {v.rapports.length ? (
                  <table className="tb cf-tb">
                    <thead>
                      <tr>
                        <th>Période</th>
                        <th>Constats</th>
                        <th>Généré</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {v.rapports.map((r) => (
                        <tr key={r.id} data-rapport={r.id}>
                          <td>
                            {versJour(r.debut)} → {versJour(r.fin)}
                            <span className="mono t4 cf-sha" title={`empreinte du rapport (SHA-256), inscrite au journal chaîné : ${r.sha256}`}>
                              {r.sha256.slice(0, 16)}…
                            </span>
                          </td>
                          <td>
                            <Resume r={r} />
                          </td>
                          <td className="t3">
                            {date(r.cree_le)} · {r.cree_par}
                          </td>
                          <td className="cf-li">
                            <a className="bt sec" href={`/v1/conformite/rapports/${encodeURIComponent(r.id)}?format=html`} target="_blank" rel="noreferrer" data-imprimable>
                              <Icone nom="printer" />
                              Page imprimable
                            </a>
                            <a className="bt sec" href={`/v1/conformite/rapports/${encodeURIComponent(r.id)}?format=json`} data-json>
                              <Icone nom="file-json" />
                              JSON
                            </a>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p className="t3 cf-vide">Aucun rapport généré dans cet espace.</p>
                )}
              </div>
            </section>
            <section className="pn gb-pl" data-generer>
              <header className="pn-t">
                <b>Générer un rapport</b>
                <span className="pn-d">366 jours au plus</span>
              </header>
              <div className="pn-c">
                <form className="cf-f" onSubmit={generer}>
                  <div className="cf-pr" role="group" aria-label="Périodes courantes">
                    {PREREGLAGES.map(([l, n]) => (
                      <button
                        key={n}
                        type="button"
                        className="bt sec"
                        onClick={() => {
                          const p = derniersJours(n);
                          setDu(versJour(p.debut));
                          setAu(versJour(p.fin));
                        }}
                      >
                        {l}
                      </button>
                    ))}
                  </div>
                  <label>
                    <span className="t3">Du</span>
                    <input type="date" name="du" value={du} onChange={(e) => setDu(e.target.value)} />
                  </label>
                  <label>
                    <span className="t3">Au (inclus)</span>
                    <input type="date" name="au" value={au} onChange={(e) => setAu(e.target.value)} />
                  </label>
                  <button type="submit" className="bt sec-bleu" disabled={enCours || !v.droit} data-generer-rapport>
                    <Icone nom="file-check" />
                    {enCours ? "Génération…" : "Générer le rapport"}
                  </button>
                </form>
                <ul className="cf-ce">
                  <li>Les ordres de la période, leurs octets exacts et qui les a signés ; les reçus et résultats signés par les agents.</li>
                  <li>Les gels et politiques ; les dérives constatées par les agents et leur traitement.</li>
                  <li>Les accès : membres, passkeys, authentification unique, SCIM ; les campagnes de revue des accès et leurs rapports confirmés par passkey.</li>
                  <li>Les ordres d&apos;urgence et leur revue après coup.</li>
                  <li>Les essais de restauration et leur preuve signée.</li>
                </ul>
                <p className="gb-nt">
                  <Icone nom="shield-check" />
                  Aucun secret ni adresse e-mail. L&apos;empreinte de chaque rapport est inscrite au journal chaîné ; le vérificateur publié dans la documentation recalcule
                  tout, hors ligne.
                </p>
                <p className="t4">Activité gardée {v.retention_j} jours : une période plus ancienne n&apos;a plus de preuves au journal.</p>
              </div>
            </section>
          </div>
        </>
      )}
    </>
  );
}
