"use client";
// Tâches planifiées d'un projet (lot 5), à la manière de healthchecks.io. Les tâches sont déclarées dans
// kantama.yaml (bloc jobs) ; l'application signale elle-même début, réussite ou échec à une URL secrète.
// Un signal n'ordonne rien : rien ici n'attend de signature (pas de bleu).

import Link from "next/link";
import { useParams } from "next/navigation";
import { Fragment, useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { api, ErreurApi, type EtatTache, type TachesProjet, type TacheVue } from "@/lib/api";
import { useFlux } from "@/lib/flux";
import { date, dureeMs, heure, ilYA, periode } from "@/lib/ordre";
import "../../../sauvegardes/sauvegardes.css";

const ETATS: Record<EtatTache, { texte: string; cls: string; point: "ok" | "alerte" | "panne" | "" }> = {
  sans_url: { texte: "sans URL de signal", cls: "et-n", point: "" },
  nouvelle: { texte: "en attente du premier signal", cls: "et-n", point: "" },
  ok: { texte: "à l'heure", cls: "et-ok", point: "ok" },
  en_cours: { texte: "en cours", cls: "et-ok", point: "ok" },
  en_retard: { texte: "en retard", cls: "et-alerte", point: "alerte" },
  echec: { texte: "en échec", cls: "et-panne", point: "panne" },
};

function planification(x: TacheVue): string {
  return x.cron ? `cron ${x.cron} (UTC)` : `toutes les ${periode(x.every_s)}`;
}

export default function Taches() {
  const { nom: brut } = useParams<{ nom: string }>();
  const nom = decodeURIComponent(brut);
  const [v, setV] = useState<TachesProjet | null>(null);
  const [inconnu, setInconnu] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);
  const [url, setUrl] = useState<{ tache: string; url: string } | null>(null);
  const [enCours, setEnCours] = useState<string | null>(null);
  const [t, setT] = useState(() => Date.now() / 1000);

  const charger = useCallback(async () => {
    try {
      setV(await api.get<TachesProjet>(`/v1/projets/${encodeURIComponent(nom)}/taches`));
      setT(Date.now() / 1000);
    } catch (e) {
      if (e instanceof ErreurApi && e.statut === 404) setInconnu(true);
      else setErreur(e instanceof Error ? e.message : "Chargement impossible.");
    }
  }, [nom]);
  useEffect(() => {
    charger();
    const i = setInterval(charger, 10000);
    return () => clearInterval(i);
  }, [charger]);
  useFlux((e) => {
    if (e.type.startsWith("tache.") || e.type.startsWith("alerte.") || e.type === "agent.connecte") charger();
  });

  async function creerUrl(x: TacheVue) {
    if (x.url && !window.confirm(`Remplacer l'URL de « ${x.libelle ?? x.nom} » ? L'ancienne cessera aussitôt de fonctionner.`)) return;
    setErreur(null);
    setEnCours(x.id);
    try {
      const r = await api.post<{ url: string }>(`/v1/taches/${encodeURIComponent(x.id)}/url`);
      setUrl({ tache: x.id, url: r.url });
      await charger();
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Création impossible.");
    } finally {
      setEnCours(null);
    }
  }

  if (inconnu) {
    return (
      <div className="tt">
        <div>
          <h1>Projet inconnu</h1>
          <p>
            Aucun agent n&apos;annonce de projet « {nom} ». <Link href="/">Retour à la vue d&apos;ensemble</Link>
          </p>
        </div>
      </div>
    );
  }

  const actives = (v?.taches ?? []).filter((x) => x.active);
  const compte = (e: EtatTache) => actives.filter((x) => x.etat === e).length;

  return (
    <>
      <div className="tt">
        <div>
          <h1>Tâches planifiées</h1>
          <p>L&apos;application signale chaque exécution ; une fin qui manque ou un échec ouvre une alerte</p>
        </div>
      </div>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {/* Tout ce qui suit est neuf à l'arrivée des tâches : remplacé d'un coup, à sa place. */}
      <Fragment key={v ? "taches" : "attente"}>
      <div className="kpis" style={{ gridTemplateColumns: "repeat(4,minmax(0,1fr))" }}>
        <div className="kpi st-ok">
          <span className="kpi-l">Tâches déclarées</span>
          <span className="kpi-v">
            <b>{v ? actives.length : "—"}</b>
          </span>
          <span className="kpi-n">{actives.filter((x) => x.url).length} avec une URL de signal</span>
        </div>
        <div className="kpi st-ok">
          <span className="kpi-l">À l&apos;heure</span>
          <span className="kpi-v">
            <b>{v ? compte("ok") + compte("en_cours") : "—"}</b>
          </span>
          <span className="kpi-n">{compte("en_cours")} en cours</span>
        </div>
        <div className={`kpi ${compte("en_retard") ? "st-ambre" : "st-ok"}`}>
          <span className="kpi-l">En retard</span>
          <span className="kpi-v">
            <b>{v ? compte("en_retard") : "—"}</b>
          </span>
          <span className="kpi-n">fin attendue non signalée, tolérance comprise</span>
        </div>
        <div className={`kpi ${compte("echec") ? "st-rouge" : "st-ok"}`}>
          <span className="kpi-l">En échec</span>
          <span className="kpi-v">
            <b>{v ? compte("echec") : "—"}</b>
          </span>
          <span className="kpi-n">échec signalé par l&apos;application</span>
        </div>
      </div>

      {url ? (
        <div className="tc-url" data-url-signal>
          <b>URL de signal · montrée une seule fois</b>
          <code>{url.url}</code>
          <span>Copiez-la maintenant dans la configuration de la tâche (crontab, minuterie, planificateur). Le central n&apos;en garde qu&apos;une empreinte.</span>
          <pre>
            {`curl -fsS -m 10 --retry 3 ${url.url}/start\n`}
            {`votre-commande && curl -fsS -m 10 --retry 3 ${url.url} \\\n  || curl -fsS -m 10 --retry 3 ${url.url}/fail`}
          </pre>
          <span>
            Ou un code de sortie : <span className="mono">{url.url}/$?</span> (0 : réussite, sinon échec). Le corps d&apos;une requête n&apos;est ni lu ni gardé.
          </span>
          <span>
            <button type="button" className="bt sec" onClick={() => navigator.clipboard?.writeText(url.url)}>
              <Icone nom="copy" />
              Copier
            </button>{" "}
            <button type="button" className="bt disc" onClick={() => setUrl(null)}>
              J&apos;ai copié l&apos;URL
            </button>
          </span>
        </div>
      ) : null}

      <section className="pn">
        <header className="pn-t">
          <b>Tâches</b>
          <span className="pn-d">déclarées dans kantama.yaml (jobs) · cron en UTC</span>
        </header>
        <div className="pn-c" style={{ overflowX: "auto" }}>
          <table className="tb">
            <thead>
              <tr>
                <th>Tâche</th>
                <th>Planification</th>
                <th>Derniers signaux</th>
                <th>Dernière fin</th>
                <th>Attendue avant</th>
                <th>État</th>
              </tr>
            </thead>
            <tbody>
              {v === null ? (
                <tr>
                  <td colSpan={6} className="k-pouls t4">
                    chargement…
                  </td>
                </tr>
              ) : null}
              {v && v.taches.length === 0 ? (
                <tr>
                  <td colSpan={6} className="t4">
                    Aucune tâche déclarée. Ajoutez un bloc <span className="mono">jobs</span> au kantama.yaml (every ou cron, grace).
                  </td>
                </tr>
              ) : null}
              {(v?.taches ?? []).map((x) => {
                const e = ETATS[x.etat];
                return (
                  <tr key={x.id} className={x.active ? undefined : "t4"}>
                    <td>
                      <i className={`d ${e.point}`} />
                      {x.libelle ?? x.nom} <span className="mono t4">{x.nom}</span>
                      {x.url ? <span className="mono t4 sv-id">URL {x.jeton_debut}… · {x.env}</span> : <span className="t4 sv-id">{x.env}</span>}
                      {/* Sous le nom, toujours visible : en dernière colonne, un tableau large le poussait hors du cadre. */}
                      {x.active ? (
                        <span className="sv-id">
                          <button type="button" className="bt sec" disabled={!!enCours} onClick={() => creerUrl(x)}>
                            <Icone nom="link" />
                            {x.url ? "Nouvelle URL" : "Obtenir l'URL"}
                          </button>
                        </span>
                      ) : null}
                    </td>
                    <td className="t3">
                      {planification(x)} <span className="t4">· tolérance {periode(x.grace_s)}</span>
                    </td>
                    <td>
                      <span className="tc-sig" role="img" aria-label={`${x.signaux.length} derniers signaux`}>
                        {[...x.signaux].reverse().slice(-20).map((s, i) => (
                          <i key={i} className={s.type === "start" ? "de" : s.type === "success" ? "ok" : "ko"} title={`${heure(s.at)} · ${s.type === "start" ? "début" : s.type === "success" ? "réussite" : `échec${s.code != null ? ` (code ${s.code})` : ""}`}`} />
                        ))}
                      </span>
                    </td>
                    <td className="t3">
                      {x.fin_le ? `${date(x.fin_le)} · ${ilYA(x.fin_le, t)}` : "—"}
                      {x.duree_ms != null ? <span className="sv-id mono t4">durée {dureeMs(x.duree_ms)}</span> : null}
                    </td>
                    <td className="mono t3">{x.limite_le ? date(x.limite_le) : "—"}</td>
                    <td>
                      <span className={`et ${x.active ? e.cls : "et-n"}`}>
                        <i className={`d ${x.active ? e.point : ""}`} />
                        {x.active ? e.texte : "retirée du manifeste"}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
      </Fragment>
    </>
  );
}
