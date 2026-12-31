"use client";
// Prévisualisations par branche (lot 3b) : une section par service « app » qui déclare deploy.previews.
// Tout vient de l'inventaire de l'agent (branches du dépôt, prévisualisations en ligne) : rien n'est
// déduit ici. « Prévisualiser » et « Retirer » préparent un ordre signé (core.preview.deploy / .remove).

import { Icone } from "@/components/Icone";
import type { Previsualisations as EtatPrevisu } from "@/lib/api";
import { date } from "@/lib/ordre";

const court = (sha?: string | null) => (sha ? sha.slice(0, 7) : "—");

/** Échéance relative : « dans 2 j 5 h », « dans 40 min ». */
export function dans(t: number, maintenant = Date.now() / 1000): string {
  const d = t - maintenant;
  if (d <= 0) return "échue, retrait au prochain passage de l'agent";
  if (d < 3600) return `dans ${Math.max(1, Math.round(d / 60))} min`;
  if (d < 86400) return `dans ${Math.round(d / 3600)} h`;
  const j = Math.floor(d / 86400);
  const h = Math.round((d % 86400) / 3600);
  return h && h < 24 ? `dans ${j} j ${h} h` : `dans ${j} j`;
}

function dureeVie(s: number): string {
  if (s % 86400 === 0 && s >= 172800) return `${s / 86400} jours`;
  if (s % 3600 === 0) return `${s / 3600} h`;
  return `${Math.round(s / 60)} min`;
}

export type Preparer = (env: string, action: "core.preview.deploy" | "core.preview.remove", params: Record<string, string>) => void;

export function SectionPrevisualisations({ pv, occupe, enCours, preparer }: { pv: EtatPrevisu; occupe: boolean; enCours: string | null; preparer: Preparer }) {
  const enLigne = new Map(pv.online.map((p) => [p.branch, p]));
  const sujets = new Map(pv.branches.map((b) => [b.sha, b.subject]));
  const plein = pv.online.length >= pv.max;
  const schema = pv.tls ? "https" : "http";

  return (
    <section className="pn" data-previsualisations={pv.service}>
      <header className="pn-t">
        <b>Prévisualisations · {pv.service}</b>
        <span className="pn-d">
          {pv.env} · <span className="mono">{pv.host}</span> · {pv.online.length} sur {pv.max} en ligne · retirées {dureeVie(pv.ttl)} après leur mise en ligne
        </span>
      </header>
      {pv.error ? (
        <p className="k-err dp-err" role="alert">
          <Icone nom="alert-triangle" />
          Dépôt illisible depuis le serveur : {pv.error}
        </p>
      ) : null}

      <div className="dp-sous">
        <b>En ligne</b>
        <span className="t3">chaque branche sur sa propre adresse ; la production n&apos;est jamais touchée</span>
      </div>
      <table className="tb gb-dep pv-tb">
        <thead>
          <tr>
            <th>Branche</th>
            <th>Version</th>
            <th>Adresse</th>
            <th>Échéance</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {pv.online.length === 0 ? (
            <tr>
              <td colSpan={5} className="t4">
                Aucune prévisualisation en ligne.
              </td>
            </tr>
          ) : null}
          {pv.online.map((p) => {
            const cle = `core.preview.remove:${pv.service}:${p.branch}`;
            return (
              <tr key={p.slug} data-branche={p.branch}>
                <td>
                  <span className="pv-br mono">
                    <Icone nom="git-branch" />
                    {p.branch}
                  </span>
                </td>
                <td>
                  <span className="mono">{court(p.commit)}</span> <span className="t3">{sujets.get(p.commit) ?? ""}</span>
                </td>
                <td>
                  <a className="pv-lien mono" href={`${schema}://${p.host}`} target="_blank" rel="noopener noreferrer">
                    {p.host}
                    <Icone nom="external-link" />
                  </a>
                </td>
                <td className="t3">
                  <span className="pv-ech">
                    <Icone nom="hourglass" />
                    {date(p.expires_at)} · {dans(p.expires_at)}
                  </span>
                </td>
                <td className="num">
                  <button type="button" className="bt sec" disabled={occupe} onClick={() => preparer(pv.env, "core.preview.remove", { service: pv.service, branch: p.branch })}>
                    <Icone nom="trash-2" />
                    {enCours === cle ? "Préparation…" : "Retirer"}
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <div className="dp-sous">
        <b>Branches disponibles</b>
        <span className="t3">
          branches du dépôt hors <span className="mono">{pv.production_branch}</span>, telles que l&apos;agent les voit
        </span>
      </div>
      {plein ? (
        <p className="pv-note t3">
          <Icone nom="info" />
          Limite de {pv.max} prévisualisation{pv.max > 1 ? "s" : ""} atteinte : retirez-en une pour en ouvrir une autre. Les branches déjà en ligne restent mises à jour.
        </p>
      ) : null}
      <table className="tb gb-dep pv-tb">
        <thead>
          <tr>
            <th>Branche</th>
            <th>Dernier commit</th>
            <th>Message</th>
            <th>Auteur</th>
            <th>Date</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {pv.branches.length === 0 ? (
            <tr>
              <td colSpan={6} className="t4">
                {pv.error ? "aucune branche lisible" : "aucune autre branche que la production dans le dépôt"}
              </td>
            </tr>
          ) : null}
          {pv.branches.map((b) => {
            const enl = enLigne.get(b.name);
            const cle = `core.preview.deploy:${pv.service}:${b.name}`;
            const aJour = enl?.commit === b.sha;
            return (
              <tr key={b.name} data-branche={b.name}>
                <td>
                  <span className="pv-br mono">
                    <Icone nom="git-branch" />
                    {b.name}
                  </span>
                </td>
                <td className="mono">{court(b.sha)}</td>
                <td>{b.subject}</td>
                <td className="t3">{b.author}</td>
                <td className="t3">{date(b.at)}</td>
                <td className="num">
                  {aJour ? (
                    <span className="t4">en ligne</span>
                  ) : (
                    <button
                      type="button"
                      className="bt sec-bleu"
                      disabled={occupe || (!enl && plein)}
                      onClick={() => preparer(pv.env, "core.preview.deploy", { service: pv.service, branch: b.name, commit: b.sha })}
                    >
                      <Icone nom={enl ? "refresh-cw" : "eye"} />
                      {enCours === cle ? "Préparation…" : enl ? "Mettre à jour" : "Prévisualiser"}
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}
