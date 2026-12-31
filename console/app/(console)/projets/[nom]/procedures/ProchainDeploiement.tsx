"use client";

// Déploiement préparé à partir de Git : l'agent suit la branche sur GitHub et propose le prochain commit (CI, services
// à reconstruire). Rien n'est préparé d'office : « Relire et signer » prépare l'ordre MAINTENANT, pré-rempli, et
// l'ouvre dans le tiroir de signature. Sans bloc source.watch, l'encart ne s'affiche pas.

import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { api, type EtatCI, type OrdreVue, type PropositionGit, type PropositionsGitVue } from "@/lib/api";
import { useFlux } from "@/lib/flux";
import { ilYA } from "@/lib/ordre";

export const LIBELLES_CI: Record<EtatCI, string> = {
  success: "CI réussie",
  failure: "CI en échec",
  pending: "CI en cours",
  absent: "Sans CI",
  blocked: "CI bloquée (facturation GitHub)",
};

const LIBELLES_STATUT: Record<PropositionGit["statut"], string> = {
  en_attente: "à signer",
  ci_en_echec: "CI en échec",
  ci_en_cours: "CI en cours",
  depassee: "remplacé",
  deployee: "déployé",
};

const ICONES_CI: Record<EtatCI, string> = {
  success: "circle-check",
  failure: "circle-x",
  pending: "loader-circle",
  absent: "circle-dashed",
  blocked: "circle-alert",
};

export function BadgeCI({ ci }: { ci: PropositionGit["ci"] }) {
  const corps = (
    <>
      <Icone nom={ICONES_CI[ci.etat]} />
      {LIBELLES_CI[ci.etat]}
    </>
  );
  return ci.url ? (
    <a className="pa gp-ci" data-ci={ci.etat} href={ci.url} target="_blank" rel="noreferrer" title={ci.details || undefined}>
      {corps}
    </a>
  ) : (
    <span className="pa gp-ci" data-ci={ci.etat} title={ci.details || undefined}>
      {corps}
    </span>
  );
}

export function ProchainDeploiement({ projet, onPrepare }: { projet: string; onPrepare: (o: OrdreVue) => void }) {
  const [v, setV] = useState<PropositionsGitVue | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);
  const url = `/v1/projets/${encodeURIComponent(projet)}/propositions-git`;

  const recharger = useCallback(async () => {
    try {
      setV(await api.get<PropositionsGitVue>(url));
    } catch {
      setV(null); // central plus ancien : pas d'encart
    }
  }, [url]);
  useEffect(() => {
    recharger();
  }, [recharger]);
  useFlux((e) => {
    if (e.type.startsWith("git.") || e.type.startsWith("ordre.") || e.type.startsWith("alerte.")) recharger();
  });

  if (!v || (!v.prochaine && v.historique.length === 0)) return null;
  const p = v.prochaine;

  async function preparer() {
    if (!p) return;
    setOccupe(true);
    setErreur(null);
    try {
      onPrepare(await api.post<OrdreVue>(`${url}/${encodeURIComponent(p.id)}/preparation`, {}));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Préparation impossible.");
    } finally {
      setOccupe(false);
    }
  }

  return (
    <section className="pn gb-pl gp" data-prochain aria-labelledby="gp-titre">
      <header className="pn-t">
        <b id="gp-titre">Prochain déploiement</b>
        <span className="pn-d">proposé par l&apos;agent depuis GitHub · rien ne part sans votre signature</span>
      </header>
      <div className="pn-c">
        {p ? (
          <div className="gp-p" aria-live="polite">
            <div className="gp-l">
              <span className="pa mono" title={p.commit}>
                <Icone nom="git-branch" />
                {p.branche} · {p.commit.slice(0, 7)}
              </span>
              <BadgeCI ci={p.ci} />
              {!p.ci.verifiee && p.statut === "en_attente" ? <span className="pa gp-nv">non vérifié par la CI</span> : null}
            </div>
            <p className="gp-ti">
              {p.url ? (
                <a href={p.url} target="_blank" rel="noreferrer">
                  {p.titre || p.commit}
                </a>
              ) : (
                p.titre || p.commit
              )}
              <span className="t4"> · {p.auteur || "auteur inconnu"} · {ilYA(p.maj_le)}</span>
            </p>
            {p.ci.details ? <p className="t3 gp-d">{p.ci.details}</p> : null}
            <div className="gp-sv">
              <span className="t4">Services à reconstruire</span>
              {p.services.length ? (
                <span className="gp-svl">
                  {p.services.map((s) => (
                    <span key={s} className="pa mono">
                      {s}
                    </span>
                  ))}
                </span>
              ) : (
                <span className="t3">aucun</span>
              )}
              {p.after_deploy ? <span className="t4">puis {p.after_deploy}</span> : null}
            </div>
            {p.raison ? <p className="t4 gp-d">{p.raison}</p> : null}
            {erreur ? (
              <p className="k-err" role="alert">
                <Icone nom="alert-triangle" />
                {erreur}
              </p>
            ) : null}
            <div className="gp-ac">
              {p.statut === "en_attente" ? (
                <button type="button" className="bt" onClick={preparer} disabled={occupe || !p.services.length} aria-busy={occupe}>
                  <Icone nom="file-check" />
                  {occupe ? "Préparation…" : "Relire et signer"}
                </button>
              ) : (
                <span className="t3">
                  {p.statut === "ci_en_echec" ? "Aucun ordre tant que la CI échoue : corrigez et poussez." : "La CI tourne encore : la proposition s'actualise d'elle-même."}
                </span>
              )}
              <span className="t4">L&apos;ordre se prépare au clic (valable 5 minutes) avec ce commit et ces services, puis se signe.</span>
            </div>
          </div>
        ) : (
          <p className="t3 gp-d">Le commit qui tourne est la tête de la branche suivie : rien à proposer.</p>
        )}
        {v.historique.length ? (
          <details className="gp-h">
            <summary>Commits vus ({v.historique.length})</summary>
            <table className="tb">
              <tbody>
                {v.historique.map((x) => (
                  <tr key={x.id}>
                    <td className="mono" title={x.commit}>
                      {x.commit.slice(0, 7)}
                    </td>
                    <td className="gp-hti">{x.titre}</td>
                    <td>
                      <BadgeCI ci={x.ci} />
                    </td>
                    <td className="t3">{LIBELLES_STATUT[x.statut]}</td>
                    <td className="t4">{ilYA(x.maj_le)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        ) : null}
      </div>
    </section>
  );
}
