"use client";
// Déploiements d'un projet (planche v8 : C:projet-deploiements). Lot 3a ; prévisualisations par branche : lot 3b.
// Chaque déploiement est un ordre signé « core.deploy » qui fige le commit exact ; l'agent construit
// l'image sur le serveur et ne bascule le trafic qu'une fois la nouvelle version saine.
// Déploiement compose : un projet docker compose existant (bloc source) se déploie par « core.compose.deploy »
// (commit exact, services cochés, gestes après déploiement), et revient en arrière par « core.compose.rollback ».

import Link from "next/link";
import { useParams } from "next/navigation";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Deroule } from "@/components/Deroule";
import { Icone } from "@/components/Icone";
import { Fantome, PanneauAttente } from "@/components/planche";
import { TiroirOrdre } from "@/components/TiroirOrdre";
import { api, ErreurApi, type Deploiement, type OrdreVue, type ProjetVue } from "@/lib/api";
import { useFlux, useInventaire } from "@/lib/flux";
import { date, decoderOrdre, heure, idCourt, ilYA, estProduction } from "@/lib/ordre";
import { SectionCompose } from "./PileCompose";
import { SectionPrevisualisations } from "./Previsualisations";
import "./deploiements.css";
import { useSousMenu } from "@/components/projet/SousMenu";


const EN_COURS = new Set(["waiting", "sent", "accepted"]);
const ACTIONS = new Set(["core.deploy", "core.rollback", "core.preview.deploy", "core.preview.remove", "core.compose.deploy", "core.compose.rollback"]);
const court = (sha?: string | null) => (sha ? sha.slice(0, 7) : "—");

type Ligne = OrdreVue & { service: string; commit: string | null; branche: string | null };

/** Ce que fait l'ordre, en une ligne (lu dans les octets signés). */
function objet(o: Ligne, sujet?: string): React.ReactNode {
  switch (o.action) {
    case "core.rollback":
      return "retour à la version précédente";
    case "core.compose.rollback":
      return (
        <>
          retour à un commit déjà déployé{sujet ? <span className="t3"> · {sujet}</span> : null}
        </>
      );
    case "core.preview.deploy":
      return (
        <>
          prévisualisation de <span className="mono">{o.branche}</span>
          {sujet ? <span className="t3"> · {sujet}</span> : null}
        </>
      );
    case "core.preview.remove":
      return (
        <>
          retrait de la prévisualisation <span className="mono">{o.branche}</span>
        </>
      );
    default:
      return sujet ?? <span className="t4">—</span>;
  }
}

function etat(o: OrdreVue) {
  switch (o.statut) {
    case "succeeded":
      return <span className="et et-ok"><i className="d ok" />réussi</span>;
    case "failed":
      return <span className="et et-panne"><i className="d panne" />échec</span>;
    case "refused":
      return <span className="et et-panne"><i className="d panne" />refusé par l&apos;agent</span>;
    case "draft":
      return <span className="et et-bleu"><i className="d bleu" />à signer</span>;
    case "expired":
    case "abandoned":
      return <span className="et et-n"><i className="d " />{o.statut === "expired" ? "expiré" : "abandonné"}</span>;
    default:
      return <span className="et et-bleu"><i className="d bleu" />en cours</span>;
  }
}

function dureeResultat(o: OrdreVue): string {
  if (!o.resultat) return "—";
  const s = Math.max(0, o.resultat.finished_at - o.resultat.started_at);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
}

export default function Deploiements() {
  const { nom: brut } = useParams<{ nom: string }>();
  const nom = decodeURIComponent(brut);
  const [projet, setProjet] = useState<ProjetVue | null>(null);
  const [inconnu, setInconnu] = useState(false);
  const [ordres, setOrdres] = useState<OrdreVue[] | null>(null);
  const [env, setEnv] = useState<string | null>(null);
  const [ouvert, setOuvert] = useState<OrdreVue | null>(null);
  const [enCours, setEnCours] = useState<string | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  // Plusieurs relectures peuvent se croiser (résultat, puis inventaire juste après) : seule la plus
  // récente s'affiche, jamais une réponse plus ancienne arrivée en retard.
  const derniere = useRef(0);
  const charger = useCallback(async () => {
    const n = ++derniere.current;
    try {
      const [p, o] = await Promise.all([api.get<ProjetVue>(`/v1/projets/${encodeURIComponent(nom)}`), api.get<OrdreVue[]>("/v1/ordres")]);
      if (n !== derniere.current) return;
      setInconnu(false);
      setProjet(p);
      setOrdres(o.filter((x) => x.projet === nom && ACTIONS.has(x.action)));
      setEnv((e) => e ?? p.environnements[0] ?? null);
    } catch (e) {
      if (n !== derniere.current) return;
      if (e instanceof ErreurApi && e.statut === 404) setInconnu(true);
      else setErreur(e instanceof Error ? e.message : "Chargement impossible.");
    }
  }, [nom]);

  useEffect(() => {
    charger();
  }, [charger]);

  useFlux((e) => {
    if (e.type.startsWith("ordre.") || e.type.startsWith("agent.") || e.type.startsWith("previsualisation.")) charger();
  });
  // L'agent envoie son nouvel inventaire APRÈS le résultat (ou l'avis d'échéance), quand il a relu git et
  // docker : la page relit à son arrivée (un projet encore inconnu apparaît de la même façon).
  useInventaire((i) => {
    if (!i || i.projet === null || i.projet === nom) charger();
  });

  // Paramètres lus dans les octets signés de chaque ordre (jamais dans un résumé).
  const lignes: Ligne[] = useMemo(
    () =>
      (ordres ?? []).map((o) => {
        try {
          const c = decoderOrdre(o.octets);
          return {
            ...o,
            // Déploiement compose : les services reconstruits, signés (« api_core,celery_worker »).
            service: String(c.params.service ?? (typeof c.params.services === "string" ? c.params.services.split(",").join(", ") : "")),
            commit: typeof c.params.commit === "string" ? c.params.commit : (o.resultat?.commit ?? null),
            branche: typeof c.params.branch === "string" ? c.params.branch : null,
          };
        } catch {
          return { ...o, service: "?", commit: null, branche: null };
        }
      }),
    [ordres],
  );

  const deps = (projet?.deploiements ?? []).filter((d) => d.env === env);
  const sujets = useMemo(() => {
    const m = new Map<string, string>();
    for (const d of projet?.deploiements ?? []) for (const c of d.commits) m.set(c.sha, c.subject);
    for (const p of projet?.previsualisations ?? []) for (const b of p.branches) m.set(b.sha, b.subject);
    for (const c of projet?.source?.commits ?? []) m.set(c.sha, c.subject);
    for (const h of projet?.source?.history ?? []) if (h.subject) m.set(h.commit, h.subject);
    return m;
  }, [projet]);
  const actifs = lignes.filter((o) => EN_COURS.has(o.statut));

  async function preparer(action: "core.deploy" | "core.rollback", d: Deploiement, commit?: string) {
    return preparerOrdre(d.env, action, commit ? { service: d.service, commit } : { service: d.service }, `${action}:${d.service}:${commit ?? ""}`);
  }

  async function preparerOrdre(env: string, action: string, params: Record<string, string>, cle: string) {
    setErreur(null);
    setEnCours(cle);
    try {
      const o = await api.post<OrdreVue>("/v1/ordres/preparation", { projet: nom, env, action, params });
      setOuvert(o);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Préparation impossible.");
    } finally {
      setEnCours(null);
    }
  }

  async function ouvrir(o: OrdreVue) {
    try {
      setOuvert(await api.get<OrdreVue>(`/v1/ordres/${encodeURIComponent(o.id)}`));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Ordre illisible.");
    }
  }

  async function actualiser() {
    setErreur(null);
    setInfo(null);
    try {
      await api.post(`/v1/projets/${encodeURIComponent(nom)}/actualiser`);
      setInfo("Demande envoyée : l'agent récupère le dépôt et renvoie son état.");
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Actualisation impossible.");
    }
  }

  // Partie B : sous-liste du menu (planche : Services).
  useSousMenu("deploiements", [
    {
      groupe: "Services",
      items: [...new Set([...(projet?.deploiements ?? []).map((d) => d.service), ...(projet?.source?.services ?? [])])].map((s) => ({
        nom: s, href: `/projets/${encodeURIComponent(nom)}/deploiements`, etat: (projet?.deploiements ?? []).some((d) => d.service === s && d.current) ? "ok" : "",
      })),
    },
  ], projet !== null);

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

  const source = projet?.source && projet.source.env === env ? projet.source : null;
  const aucunApp = projet && projet.deploiements.length === 0 && !projet.source;
  const previsus = projet?.previsualisations ?? [];

  return (
    <>
      <div className="tt">
        <div>
          <h1>Déploiements</h1>
          <p>
            {projet?.source && !projet.deploiements.length
              ? "Chaque déploiement est un ordre signé ; l'agent ne reconstruit que les services signés et ne revient jamais en arrière seul"
              : "Chaque déploiement est un ordre signé ; l'agent garde l'ancienne version tant que la nouvelle n'est pas saine"}
          </p>
        </div>
        <div className="tt-d">
          {projet && projet.environnements.length > 1 ? (
            <span className="seg" role="tablist" aria-label="Environnement">
              {projet.environnements.map((e) => (
                <button key={e} type="button" role="tab" aria-selected={e === env} className={e === env ? "on" : ""} onClick={() => setEnv(e)}>
                  {estProduction(e) ? <Icone nom="lock" /> : null}
                  {e}
                </button>
              ))}
            </span>
          ) : null}
          <button type="button" className="bt sec" onClick={actualiser} disabled={!projet || !!aucunApp}>
            <Icone nom="refresh-cw" />
            Actualiser
          </button>
        </div>
      </div>

      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {info ? <p className="k-ok">{info}</p> : null}

      {/* Tout ce qui suit est neuf à l'arrivée du projet : le squelette est remplacé d'un coup, à sa place, et
          l'historique (en dessous) n'est jamais repoussé par les sections qui arrivent au-dessus de lui. */}
      <Fragment key={projet ? "projet" : "attente"}>
      {projet === null ? <PanneauAttente titre={<Fantome>Pile compose · production</Fantome>} lignes={6} /> : null}

      {aucunApp ? (
        <section className="pn">
          <header className="pn-t">
            <b>Aucun service déployable</b>
          </header>
          <div className="pn-c">
            <p className="dp-p">
              Déclarez un service <span className="mono">kind: app</span> avec son bloc <span className="mono">deploy</span> dans kantama.yaml : dépôt, branche,
              port, chemin de santé et domaines. L&apos;agent construira l&apos;image sur le serveur à partir d&apos;un commit que vous signez.
            </p>
            <pre className="gb-code">{`services:
  - name: web
    kind: app
    deploy:
      repo: git@github.com:vous/projet.git
      branch: main
      port: 3000
      health: /up
      hosts: { production: [projet.exemple.com] }
      tls: true`}</pre>
          </div>
        </section>
      ) : null}

      {actifs.map((o) => (
        <section className="pn" key={o.id}>
          <header className="pn-t">
            <b>
              En cours · {o.service}{" "}
              {o.action === "core.rollback"
                ? "retour à la version précédente"
                : o.action === "core.compose.rollback"
                  ? `retour à ${court(o.commit)}`
                : o.action === "core.preview.remove"
                  ? `retrait de la prévisualisation ${o.branche}`
                  : o.action === "core.preview.deploy"
                    ? `prévisualisation ${o.branche} ${court(o.commit)}`
                    : court(o.commit)}
            </b>
            <span className="pn-d">
              signé par {o.signataires.map((s) => s.libelle ?? "passkey").join(" + ") || "—"} à {heure(o.signataires[0]?.at)} ·{" "}
              <button type="button" className="dp-lien mono" onClick={() => ouvrir(o)}>
                {idCourt(o.id)}
              </button>
            </span>
          </header>
          <div className="pn-c">
            <Deroule ordre={o} />
          </div>
        </section>
      ))}

      {source ? (
        <SectionCompose
          src={source}
          occupe={!!enCours || !!actifs.length || source.busy}
          enCours={enCours}
          preparer={(e, action, params) => preparerOrdre(e, action, params, `${action}:${params.commit}`)}
        />
      ) : null}

      {deps.map((d) => {
        const enLigne = d.current;
        return (
          <section className="pn" key={`${d.env}/${d.service}`}>
            <header className="pn-t">
              <b>
                {d.service} · {d.env}
              </b>
              <span className="pn-d">
                branche <span className="mono">{d.branch}</span>
                {d.hosts.length ? ` · ${d.hosts.join(", ")}` : ""}
              </span>
            </header>
            <div className="pn-c dp-2">
              <dl className="pr">
                <div>
                  <dt>En ligne</dt>
                  <dd>
                    {enLigne ? (
                      <>
                        <span className="mono">{court(enLigne.commit)}</span> {sujets.get(enLigne.commit) ?? ""}
                      </>
                    ) : (
                      <span className="t4">jamais déployé</span>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Image</dt>
                  <dd className="mono">{enLigne ? enLigne.image_id.replace("sha256:", "").slice(0, 12) : "—"}</dd>
                </div>
                <div>
                  <dt>Depuis</dt>
                  <dd>{enLigne ? `${date(enLigne.at)} · ${ilYA(enLigne.at)}` : "—"}</dd>
                </div>
                <div>
                  <dt>Version précédente</dt>
                  <dd>
                    {d.previous ? (
                      <>
                        <span className="mono">{court(d.previous.commit)}</span> <span className="t3">arrêtée, prête à repartir</span>
                      </>
                    ) : (
                      <span className="t4">aucune</span>
                    )}
                  </dd>
                </div>
              </dl>
              <div className="dp-bts">
                <button type="button" className="bt disc" disabled={!d.previous || !!enCours || !!actifs.length} onClick={() => preparer("core.rollback", d)}>
                  <Icone nom="undo-2" />
                  {d.previous ? `Revenir à ${court(d.previous.commit)}` : "Revenir à la version précédente"}
                </button>
              </div>
            </div>
            {d.error ? (
              <p className="k-err dp-err" role="alert">
                <Icone nom="alert-triangle" />
                Dépôt injoignable depuis le serveur : {d.error}
              </p>
            ) : null}
            <div className="dp-sous">
              <b>Versions disponibles</b>
              <span className="t3">derniers commits de {d.branch}, tels que l&apos;agent les voit</span>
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
                {d.commits.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="t4">
                      {d.error ? "aucun commit lisible" : "l'agent n'a pas encore récupéré le dépôt"}
                    </td>
                  </tr>
                ) : null}
                {d.commits.slice(0, 8).map((c) => {
                  const actuel = enLigne?.commit === c.sha;
                  const cle = `core.deploy:${d.service}:${c.sha}`;
                  return (
                    <tr key={c.sha}>
                      <td className="mono">{court(c.sha)}</td>
                      <td>{c.subject}</td>
                      <td className="t3">{c.author}</td>
                      <td className="t3">{date(c.at)}</td>
                      <td className="num">
                        {actuel ? (
                          <span className="t4">en ligne</span>
                        ) : (
                          <button type="button" className="bt sec-bleu" disabled={!!enCours || !!actifs.length} onClick={() => preparer("core.deploy", d, c.sha)}>
                            <Icone nom="rocket" />
                            {enCours === cle ? "Préparation…" : "Déployer"}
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
      })}

      {previsus.map((pv) => (
        <SectionPrevisualisations
          key={`${pv.env}/${pv.service}`}
          pv={pv}
          occupe={!!enCours || !!actifs.length}
          enCours={enCours}
          preparer={(e, action, params) => preparerOrdre(e, action, params, `${action}:${params.service}:${params.branch}`)}
        />
      ))}

      <section className="pn gb-pl">
        <header className="pn-t">
          <b>Historique</b>
          <span className="pn-d">ordres de déploiement de ce projet</span>
        </header>
        <div className="pn-c">
          <table className="tb gb-dep">
            <thead>
              <tr>
                <th>Version</th>
                <th>Message</th>
                <th>Service</th>
                <th>Signé par</th>
                <th>État</th>
                <th className="num">Durée</th>
                <th>Date</th>
              </tr>
            </thead>
            <tbody>
              {ordres === null ? (
                <tr>
                  <td colSpan={7} className="k-pouls t4">
                    chargement…
                  </td>
                </tr>
              ) : null}
              {ordres && lignes.length === 0 ? (
                <tr>
                  <td colSpan={7} className="t4">
                    Aucun déploiement pour l&apos;instant.
                  </td>
                </tr>
              ) : null}
              {lignes.map((o) => (
                <FragmentLigne key={o.id} o={o} sujet={o.commit ? sujets.get(o.commit) : undefined} ouvrir={() => ouvrir(o)} />
              ))}
            </tbody>
          </table>
        </div>
      </section>
      </Fragment>

      {ouvert ? (
        <TiroirOrdre
          ordre={ouvert}
          onFermer={() => setOuvert(null)}
          onChange={(o) => {
            setOuvert(o);
            charger();
          }}
        />
      ) : null}
    </>
  );
}

function FragmentLigne({ o, sujet, ouvrir }: { o: Ligne; sujet?: string; ouvrir: () => void }) {
  const echec = (o.statut === "failed" || o.statut === "refused") && (o.resultat?.reason || o.recu?.reason);
  return (
    <>
      <tr className="dp-l" onClick={ouvrir} tabIndex={0} onKeyDown={(e) => e.key === "Enter" && ouvrir()}>
        <td className="mono">{o.action === "core.rollback" || o.action === "core.compose.rollback" ? <>↶ {court(o.commit)}</> : court(o.commit)}</td>
        <td>{objet(o, sujet)}</td>
        <td className="mono t3">{o.service}</td>
        <td className="t3">{o.signataires.map((s) => s.libelle ?? "passkey").join(" + ") || "—"}</td>
        <td>{etat(o)}</td>
        <td className="num mono t3">{dureeResultat(o)}</td>
        <td className="t3">{date(o.cree_le)}</td>
      </tr>
      {echec ? (
        <tr>
          <td className="gb-echec-td" colSpan={7}>
            <span className="gb-echec">
              <Icone nom="chevron-right" />
              {o.resultat?.reason ?? o.recu?.reason}{" "}
              {o.action.startsWith("core.preview.")
                ? "La production n'a pas été touchée."
                : o.action.startsWith("core.compose.")
                  ? o.resultat?.compose?.phase && o.resultat.compose.phase !== "verification"
                    ? "L'agent ne revient pas en arrière seul : revenir se signe depuis la pile compose."
                    : "Rien n'a été touché sur le serveur."
                  : "L'ancienne version a continué de servir."}
            </span>
          </td>
        </tr>
      ) : null}
    </>
  );
}
