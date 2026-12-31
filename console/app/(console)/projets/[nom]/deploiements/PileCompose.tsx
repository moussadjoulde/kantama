"use client";
// Déploiement compose : le clone de travail d'un projet docker compose existant (bloc source de kantama.yaml).
// Tout vient de l'inventaire de l'agent (arbre, derniers commits de la branche après son fetch périodique, services
// qui se reconstruisent, gestes après déploiement, historique) : le central n'invente aucun SHA. « Déployer » et
// « Revenir à ce commit » préparent un ordre signé (core.compose.deploy / core.compose.rollback) qui porte le commit
// exact, les services cochés et les gestes après déploiement.

import { useEffect, useMemo, useState } from "react";
import { Icone } from "@/components/Icone";
import type { EntreeCompose, SourceCompose } from "@/lib/api";
import { paramsCompose, servicesDuRetour } from "@/lib/compose";
import { date, dureeMs, ilYA } from "@/lib/ordre";

const court = (sha?: string | null) => (sha ? sha.slice(0, 7) : "—");

export type PreparerCompose = (env: string, action: "core.compose.deploy" | "core.compose.rollback", params: Record<string, string>) => void;

function issue(e: EntreeCompose) {
  return e.status === "succeeded" ? (
    <span className="et et-ok">
      <i className="d ok" />
      {e.rollback ? "retour réussi" : "réussi"}
    </span>
  ) : (
    <span className="et et-panne">
      <i className="d panne" />
      échec{e.phase ? ` (${PHASES[e.phase] ?? e.phase})` : ""}
    </span>
  );
}

const PHASES: Record<string, string> = { arbre: "placement", reconstruction: "reconstruction", sante: "santé", gestes: "après déploiement" };

export function SectionCompose({ src, occupe, enCours, preparer }: { src: SourceCompose; occupe: boolean; enCours: string | null; preparer: PreparerCompose }) {
  const [choisis, setChoisis] = useState<string[]>(src.services);
  // Le manifeste peut changer (services build) : la sélection suit, tout coché par défaut.
  const cle = src.services.join(",");
  useEffect(() => setChoisis(cle ? cle.split(",") : []), [cle]);
  const head = src.head?.sha ?? null;
  const cibles = useMemo(() => new Set(src.rollback_targets), [src.rollback_targets]);
  // Commits déjà déployés avec succès (hors celui en place) : chacun a sa ligne et son « Revenir à ce commit ».
  const reussis = useMemo(() => new Set(src.history.filter((e) => e.status === "succeeded" && e.commit !== src.head?.sha).map((e) => e.commit)), [src]);
  const sujets = useMemo(() => {
    const m = new Map<string, string>();
    for (const c of src.commits) m.set(c.sha, c.subject);
    for (const e of src.history) if (e.subject) m.set(e.commit, e.subject);
    if (src.head) m.set(src.head.sha, src.head.subject);
    return m;
  }, [src]);
  const dernier = src.history[0];
  const bloque = !src.on_branch || src.modified > 0;
  const bascule = (s: string) => setChoisis((l) => (l.includes(s) ? l.filter((x) => x !== s) : [...l, s]));
  const deployer = (sha: string) => preparer(src.env, "core.compose.deploy", paramsCompose(src, sha, choisis));
  const revenir = (sha: string) => preparer(src.env, "core.compose.rollback", paramsCompose(src, sha, servicesDuRetour(src, sha)));
  // Revenir en arrière après un échec : au commit trouvé avant le dernier déploiement.
  const retourConseille = dernier && dernier.status === "failed" && dernier.previous && dernier.previous !== head && cibles.has(dernier.previous) ? dernier.previous : null;

  return (
    <section className="pn" data-compose={src.path}>
      <header className="pn-t">
        <b>Pile compose · {src.env}</b>
        <span className="pn-d">
          <span className="mono">{src.path}</span> · branche <span className="mono">{src.branch}</span> · {src.remote}
        </span>
      </header>
      <div className="pn-c dp-2">
        <dl className="pr">
          <div>
            <dt>En place</dt>
            <dd>
              {src.head ? (
                <>
                  <span className="mono">{court(src.head.sha)}</span> {src.head.subject}
                </>
              ) : (
                <span className="t4">arbre illisible</span>
              )}
            </dd>
          </div>
          <div>
            <dt>Arbre</dt>
            <dd>
              {!src.on_branch ? (
                <span className="et et-panne">
                  <i className="d panne" />
                  pas sur {src.branch}
                </span>
              ) : src.modified > 0 ? (
                <span className="et et-panne">
                  <i className="d panne" />
                  {src.modified} fichier{src.modified > 1 ? "s" : ""} modifié{src.modified > 1 ? "s" : ""} à la main
                </span>
              ) : (
                <span className="et et-ok">
                  <i className="d ok" />
                  propre, sur {src.branch}
                </span>
              )}
            </dd>
          </div>
          <div>
            <dt>Dernier déploiement</dt>
            <dd>{dernier?.at ? `${date(dernier.at)} · ${ilYA(dernier.at)}` : <span className="t4">aucun par Kantama</span>}</dd>
          </div>
          <div>
            <dt>Après le déploiement</dt>
            <dd className="mono">{src.after_deploy.length ? src.after_deploy.join(", ") : <span className="t4">aucun geste</span>}</dd>
          </div>
        </dl>
        <div className="dp-bts">
          {retourConseille ? (
            <button type="button" className="bt disc" disabled={occupe} onClick={() => revenir(retourConseille)}>
              <Icone nom="undo-2" />
              Revenir à {court(retourConseille)}
            </button>
          ) : null}
        </div>
      </div>
      {retourConseille ? (
        <p className="k-err dp-err" role="alert">
          <Icone nom="alert-triangle" />
          Le dernier déploiement a échoué ({dernier.reason ?? "sans raison"}). L&apos;agent ne revient pas en arrière seul.
        </p>
      ) : null}
      {bloque ? (
        <p className="k-err dp-err" role="alert">
          <Icone nom="alert-triangle" />
          L&apos;agent refusera tout déploiement tant que l&apos;arbre n&apos;est pas propre et sur {src.branch} : aucune modification locale n&apos;est écrasée.
        </p>
      ) : null}
      {src.error ? (
        <p className="k-err dp-err" role="alert">
          <Icone nom="alert-triangle" />
          {src.error}
        </p>
      ) : null}

      <div className="dp-sous">
        <b>Services à reconstruire</b>
        <span className="t3">les services marqués build dans kantama.yaml ; aucun autre n&apos;est touché</span>
      </div>
      <div className="cp-svc" role="group" aria-label="Services à reconstruire">
        {src.services.map((s) => (
          <label key={s} className="cp-ch">
            <input type="checkbox" checked={choisis.includes(s)} onChange={() => bascule(s)} />
            <span className="mono">{s}</span>
          </label>
        ))}
      </div>

      <div className="dp-sous">
        <b>Commits proposés</b>
        <span className="t3">
          derniers commits de {src.remote}/{src.branch}, tels que l&apos;agent les voit
          {src.fetched_at ? ` · récupérés ${ilYA(src.fetched_at)}` : ""}
        </span>
      </div>
      <table className="tb gb-dep">
        <thead>
          <tr>
            <th>Version</th>
            <th>Message</th>
            <th>Auteur</th>
            <th>Date</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {src.commits.length === 0 ? (
            <tr>
              <td colSpan={5} className="t4">
                {src.error ? "aucun commit lisible" : "l'agent n'a pas encore récupéré la branche"}
              </td>
            </tr>
          ) : null}
          {src.commits.slice(0, 10).map((c) => {
            const k = `core.compose.deploy:${c.sha}`;
            return (
              <tr key={c.sha} data-commit={c.sha}>
                <td className="mono">{court(c.sha)}</td>
                <td>{c.subject}</td>
                <td className="t3">{c.author}</td>
                <td className="t3">{c.at ? date(c.at) : "—"}</td>
                <td className="num">
                  {c.sha === head ? (
                    <span className="t4">en place</span>
                  ) : (
                    <button type="button" className="bt sec-bleu" disabled={occupe || bloque || choisis.length === 0} onClick={() => deployer(c.sha)}>
                      <Icone nom="rocket" />
                      {enCours === k ? "Préparation…" : "Déployer"}
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <div className="dp-sous">
        <b>Déploiements de l&apos;agent</b>
        <span className="t3">enregistrés sur le serveur ; revenir à un commit déjà déployé est un ordre signé, permis pendant un gel</span>
      </div>
      <table className="tb gb-dep">
        <thead>
          <tr>
            <th>Version</th>
            <th>Message</th>
            <th>Services</th>
            <th>Issue</th>
            <th className="num">Durée</th>
            <th>Date</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {src.history.length === 0 ? (
            <tr>
              <td colSpan={7} className="t4">
                Aucun déploiement par Kantama pour l&apos;instant.
              </td>
            </tr>
          ) : null}
          {src.history.map((e, i) => {
            // Revenir à ce commit : un déploiement réussi qui n'est plus en place ; sur la dernière ligne, le commit trouvé
            // avant elle (la version d'avant, même avant le premier déploiement par Kantama), si aucune autre ligne ne la propose
            // déjà. Seulement ce que l'agent accepte.
            const precedente = i === 0 && e.previous && !reussis.has(e.previous) ? e.previous : null;
            const cible = e.status === "succeeded" && e.commit !== head ? e.commit : precedente;
            const proposer = !!cible && cible !== head && cibles.has(cible);
            return (
              <tr key={`${e.order_id}-${i}`} data-historique={e.commit}>
                <td className="mono">{e.rollback ? <>↶ {court(e.commit)}</> : court(e.commit)}</td>
                <td>
                  {e.subject || sujets.get(e.commit) || <span className="t4">—</span>}
                  {e.status === "failed" && e.reason ? <div className="t3 cp-raison">{e.reason}</div> : null}
                </td>
                <td className="mono t3">{e.services.join(", ")}</td>
                <td>{issue(e)}</td>
                <td className="num mono t3">{e.duration_ms != null ? dureeMs(e.duration_ms) : "—"}</td>
                <td className="t3">{e.at ? date(e.at) : "—"}</td>
                <td className="num">
                  {proposer && cible ? (
                    <button type="button" className="bt sec" disabled={occupe} onClick={() => revenir(cible)} title={`Revenir à ${cible}`}>
                      <Icone nom="undo-2" />
                      {cible === e.commit ? "Revenir à ce commit" : `Revenir à ${court(cible)}`}
                    </button>
                  ) : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}
