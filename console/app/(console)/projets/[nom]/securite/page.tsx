"use client";
// SecureCode (lot 1) : failles des images, secrets et mauvaises configurations du code, trouvés PAR L'AGENT (Trivy en
// conteneur épinglé, sans socket Docker, en lecture seule). Aucune valeur de secret n'arrive ici : fichier, ligne, règle.
// « Analyser maintenant » demande une analyse à l'agent ; il ne la fait que si son kantama.yaml la déclare.

import { useParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Kpi, useMinuterie } from "@/components/projet/Graphes";
import { useSousMenu } from "@/components/projet/SousMenu";
import { api, ErreurApi } from "@/lib/api";
import {
  configurations,
  couvertureConfigurations,
  couvertureFailles,
  couvertureRapport,
  couvertureSecrets,
  duree,
  failles,
  type Gravite,
  GRAVITES,
  incomplet,
  LIBELLES,
  lienFaille,
  pourquoiVide,
  secrets,
  ton,
  type VueAnalyses,
} from "@/lib/analyses-securite";
import { age } from "@/lib/suivi";
import "../projet.css";

type Onglet = "failles" | "secrets" | "configurations" | "historique";

function message(e: unknown, defaut: string): string {
  return e instanceof Error && e.message ? e.message : defaut;
}

function Pastille({ g }: { g: Gravite }) {
  return <span className={`k-sc-g k-sc-${g.toLowerCase()}`}>{LIBELLES[g]}</span>;
}

function Securite() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const [v, setV] = useState<VueAnalyses | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [envoi, setEnvoi] = useState(false);
  const [onglet, setOnglet] = useState<Onglet>("failles");
  const [filtre, setFiltre] = useState<Gravite | null>(null);
  const tic = useMinuterie(30);
  const charger = useCallback(async () => {
    try {
      setV(await api.get<VueAnalyses>(`/v1/projets/${encodeURIComponent(nom)}/analyses-securite`));
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof ErreurApi && e.statut === 404 ? "Projet inconnu." : message(e, "Lecture impossible."));
    }
  }, [nom]);
  useEffect(() => {
    charger();
  }, [charger, tic]);
  // Analyse en cours chez l'agent : relecture toutes les 5 s jusqu'au rapport.
  const enCours = v?.etat.en_cours ?? false;
  useEffect(() => {
    if (!enCours) return;
    const t = setInterval(charger, 5000);
    return () => clearInterval(t);
  }, [enCours, charger]);

  const d = v?.derniere ?? null;
  const r = d?.rapport ?? null;
  const s = d?.resume ?? null;
  useSousMenu("securite", [
    { groupe: "Cibles analysées", items: (r?.targets ?? []).map((c) => ({ nom: `${c.kind === "image" ? "Image" : "Code"} · ${c.name}`, href: "#sc-cibles", etat: c.error ? ("alerte" as const) : ("ok" as const) })) },
  ]);

  const analyser = async () => {
    setEnvoi(true);
    setErreur(null);
    setInfo(null);
    try {
      await api.post(`/v1/projets/${encodeURIComponent(nom)}/analyses-securite`, {});
      setInfo("Analyse demandée : l'agent télécharge la base de failles puis analyse les images et le code (quelques minutes).");
      await charger();
    } catch (e) {
      setErreur(message(e, "Demande impossible."));
    } finally {
      setEnvoi(false);
    }
  };

  const listeFailles = r ? failles(r, filtre) : [];
  const listeSecrets = r ? secrets(r) : [];
  const listeConfigs = r ? configurations(r) : [];
  // Rapport plafonné : listes incomplètes, totaux exacts. L'écart se dit dans chaque onglet.
  const manqueFailles = r ? incomplet(couvertureRapport(r, filtre)) : null;
  const manqueSecrets = r ? incomplet(couvertureSecrets(r), "listés") : null;
  const manqueConfigs = r ? incomplet(couvertureConfigurations(r)) : null;
  const onglets: { cle: Onglet; texte: string; n?: number }[] = [
    { cle: "failles", texte: "Failles", n: r ? GRAVITES.reduce((a, g) => a + (s?.[g] ?? 0), 0) : undefined },
    { cle: "secrets", texte: "Secrets", n: s?.secrets },
    { cle: "configurations", texte: "Configurations", n: s?.misconfigs },
    { cle: "historique", texte: "Historique", n: v?.historique.length },
  ];

  return (
    <>
      <div className="tt k-sc-tt">
        <div>
          <h1>Sécurité du code</h1>
          <p>
            <i className={`d ${s ? (ton(s) === "ok" ? "ok" : ton(s) === "ambre" ? "alerte" : "panne") : ""}`} />
            {d
              ? `Analysé par l'agent ${age(d.recu_le)} · ${duree(d.duree_ms)} · Trivy ${d.version}${d.base_le ? ` · base du ${new Date(d.base_le).toLocaleDateString("fr-FR")}` : ""}`
              : v
                ? pourquoiVide(v.etat)
                : "Chargement…"}
          </p>
        </div>
        {v?.etat.annonce && v.etat.active ? (
          <button type="button" className="bt sec" disabled={envoi || enCours || !v.etat.connecte} onClick={analyser} aria-describedby="sc-etat">
            <Icone nom={enCours ? "loader" : "shield-check"} />
            {enCours ? "Analyse en cours…" : envoi ? "Demande…" : "Analyser maintenant"}
          </button>
        ) : null}
      </div>
      <p id="sc-etat" className="k-sc-note" aria-live="polite">
        {v && enCours ? "L'agent analyse en ce moment : la page se met à jour d'elle-même." : null}
        {v && !v.etat.connecte && v.etat.agent ? "L'agent n'est pas connecté : l'analyse attendra sa prochaine échéance." : null}
        {info && !enCours ? info : null}
      </p>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}

      {d && s && r ? (
        <>
          <div className="kpis k5 k-sc-kpis">
            <Kpi lib="Critiques" val={String(s.CRITICAL)} ton={s.CRITICAL ? "rouge" : ""} note="failles" />
            <Kpi lib="Élevées" val={String(s.HIGH)} ton={s.HIGH ? "ambre" : ""} note="failles" />
            <Kpi lib="Moyennes · faibles" val={`${s.MEDIUM} · ${s.LOW}`} note="failles" />
            <Kpi lib="Secrets" val={String(s.secrets)} ton={s.secrets ? "rouge" : ""} note="valeurs jamais envoyées" />
            <Kpi lib="Configurations" val={String(s.misconfigs)} ton={s.misconfigs ? "ambre" : ""} note="Dockerfile, compose…" />
          </div>
          {r.error ? (
            <p className="k-err" role="alert">
              <Icone nom="alert-triangle" />
              {r.error}
            </p>
          ) : null}
          {r.truncated ? (
            <div className="k-sc-tronque" role="status">
              <Icone nom="circle-alert" />
              <p>
                <b>Rapport plafonné : {r.truncated} constat{r.truncated > 1 ? "s" : ""} de moindre gravité non transmis par l&apos;agent.</b> Les totaux et
                les compteurs de cette page restent exacts ; seules les listes sont incomplètes (colonne « Listées »). Le détail complet se lit sur le serveur
                avec Trivy : voir la documentation, « Sécurité du code ».
              </p>
            </div>
          ) : null}

          <section className="pn" id="sc-cibles">
            <header className="pn-t">
              <b>Cibles analysées</b>
              <span className="pn-d">images des services déclarés et dossier du projet, en lecture seule</span>
            </header>
            <div className="pn-c k-sc-defil">
              <table className="tb">
                <thead>
                  <tr>
                    <th>Cible</th>
                    <th>Référence</th>
                    <th>Critiques</th>
                    <th>Élevées</th>
                    <th>Secrets</th>
                    <th>Listées</th>
                    <th>État</th>
                  </tr>
                </thead>
                <tbody>
                  {r.targets.map((c) => {
                    const cv = couvertureFailles(c);
                    return (
                      <tr key={`${c.kind}-${c.name}-${c.ref}`}>
                        <td>
                          <Icone nom={c.kind === "image" ? "box" : "file-code"} /> {c.kind === "image" ? "Image" : "Code"} · {c.name}
                        </td>
                        <td className="mono k-sc-ref">{c.ref || <span className="t3">—</span>}</td>
                        <td className="mono">{c.counts?.CRITICAL ?? 0}</td>
                        <td className="mono">{c.counts?.HIGH ?? 0}</td>
                        <td className="mono">{c.secrets_count}</td>
                        <td className={`mono${cv.listees < cv.total ? " ambre" : ""}`} title={cv.listees < cv.total ? "Liste incomplète (rapport plafonné) : le total reste exact." : undefined}>
                          {cv.listees < cv.total ? `${cv.listees} / ${cv.total}` : cv.total}
                        </td>
                        <td>{c.error ? <span className="ambre">{c.error}</span> : "analysée"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <div className="seg k-sc-onglets" role="tablist" aria-label="Constats">
            {onglets.map((o) => (
              <button key={o.cle} type="button" role="tab" id={`sc-t-${o.cle}`} aria-controls={`sc-p-${o.cle}`} aria-selected={onglet === o.cle} className={onglet === o.cle ? "on" : ""} onClick={() => setOnglet(o.cle)}>
                {o.texte}
                {o.n !== undefined ? <span className="k-sc-n">{o.n}</span> : null}
              </button>
            ))}
          </div>

          {onglet === "failles" ? (
            <section className="pn" role="tabpanel" id="sc-p-failles" aria-labelledby="sc-t-failles">
              <header className="pn-t">
                <b>Failles des paquets</b>
                <span className="seg" role="radiogroup" aria-label="Gravité">
                  {[null, ...GRAVITES.slice(0, 4)].map((g) => (
                    <button key={g ?? "toutes"} type="button" role="radio" aria-checked={filtre === g} className={filtre === g ? "on" : ""} onClick={() => setFiltre(g as Gravite | null)}>
                      {g ? LIBELLES[g as Gravite] : "Toutes"}
                    </button>
                  ))}
                </span>
              </header>
              <div className="pn-c k-sc-defil">
                {listeFailles.length ? (
                  <table className="tb">
                    <thead>
                      <tr>
                        <th>Gravité</th>
                        <th>Faille</th>
                        <th>Paquet</th>
                        <th>Installée</th>
                        <th>Corrigée en</th>
                        <th>Où</th>
                      </tr>
                    </thead>
                    <tbody>
                      {listeFailles.map((f) => {
                        const lien = lienFaille(f);
                        return (
                          <tr key={`${f.cible}-${f.id}-${f.package}-${f.installed}-${f.in}`}>
                            <td>
                              <Pastille g={f.severity} />
                            </td>
                            <td>
                              {lien ? (
                                <a className="mono" href={lien} target="_blank" rel="noreferrer noopener">
                                  {f.id}
                                </a>
                              ) : (
                                <span className="mono">{f.id}</span>
                              )}
                              {f.title ? <div className="k-sc-titre">{f.title}</div> : null}
                            </td>
                            <td className="mono">{f.package}</td>
                            <td className="mono">{f.installed}</td>
                            <td className="mono">{f.fixed || <span className="t3">pas encore</span>}</td>
                            <td className="k-sc-ou">
                              {f.cible}
                              <div className="mono t3">{f.in}</div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                ) : (
                  <p className="k-sc-vide">
                    {manqueFailles
                      ? "Aucune faille de cette gravité n'a été transmise : le rapport plafonné ne liste que les plus graves."
                      : filtre
                        ? `Aucune faille de gravité « ${LIBELLES[filtre].toLowerCase()} ».`
                        : "Aucune faille connue dans les paquets analysés."}
                  </p>
                )}
                {manqueFailles ? <p className="k-sc-note k-sc-manque">{manqueFailles} (rapport plafonné : les moins graves ne sont pas transmises, le total est exact).</p> : null}
              </div>
            </section>
          ) : null}

          {onglet === "secrets" ? (
            <section className="pn" role="tabpanel" id="sc-p-secrets" aria-labelledby="sc-t-secrets">
              <header className="pn-t">
                <b>Secrets écrits dans le code ou les images</b>
                <span className="pn-d">la valeur n&apos;a jamais quitté le serveur : seuls le fichier, la ligne et la règle sont connus ici</span>
              </header>
              <div className="pn-c k-sc-defil">
                {listeSecrets.length ? (
                  <table className="tb">
                    <thead>
                      <tr>
                        <th>Gravité</th>
                        <th>Fichier</th>
                        <th>Type de secret</th>
                        <th>Où</th>
                      </tr>
                    </thead>
                    <tbody>
                      {listeSecrets.map((x) => (
                        <tr key={`${x.cible}-${x.file}-${x.line}-${x.rule}`}>
                          <td>
                            <Pastille g={x.severity} />
                          </td>
                          <td className="mono">
                            {x.file}:{x.line}
                          </td>
                          <td>
                            {x.title || x.rule}
                            <div className="mono t3">{x.rule}</div>
                          </td>
                          <td>{x.cible}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p className="k-sc-vide">Aucun secret reconnu dans les fichiers lisibles.</p>
                )}
                {manqueSecrets ? <p className="k-sc-note k-sc-manque">{manqueSecrets} (rapport plafonné : le total est exact).</p> : null}
                {listeSecrets.length ? (
                  <p className="k-sc-note">Un secret trouvé est à considérer comme exposé : changez-le chez son fournisseur, puis retirez-le du fichier (et de l&apos;historique Git).</p>
                ) : null}
              </div>
            </section>
          ) : null}

          {onglet === "configurations" ? (
            <section className="pn" role="tabpanel" id="sc-p-configurations" aria-labelledby="sc-t-configurations">
              <header className="pn-t">
                <b>Mauvaises configurations</b>
                <span className="pn-d">Dockerfile, fichiers compose et autres fichiers d&apos;infrastructure</span>
              </header>
              <div className="pn-c k-sc-defil">
                {listeConfigs.length ? (
                  <table className="tb">
                    <thead>
                      <tr>
                        <th>Gravité</th>
                        <th>Fichier</th>
                        <th>Règle</th>
                        <th>Constat</th>
                      </tr>
                    </thead>
                    <tbody>
                      {listeConfigs.map((x) => (
                        <tr key={`${x.cible}-${x.file}-${x.id}`}>
                          <td>
                            <Pastille g={x.severity} />
                          </td>
                          <td className="mono">{x.file}</td>
                          <td className="mono">
                            {x.url ? (
                              <a href={x.url} target="_blank" rel="noreferrer noopener">
                                {x.id}
                              </a>
                            ) : (
                              x.id
                            )}
                          </td>
                          <td>{x.title}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p className="k-sc-vide">{manqueConfigs ? "Aucune configuration transmise : le rapport plafonné ne les liste pas toutes." : "Aucune mauvaise configuration relevée."}</p>
                )}
                {manqueConfigs ? <p className="k-sc-note k-sc-manque">{manqueConfigs} (rapport plafonné : le total est exact).</p> : null}
              </div>
            </section>
          ) : null}

          {onglet === "historique" ? (
            <section className="pn" role="tabpanel" id="sc-p-historique" aria-labelledby="sc-t-historique">
              <header className="pn-t">
                <b>Analyses reçues</b>
                <span className="pn-d">les 30 dernières</span>
              </header>
              <div className="pn-c k-sc-defil">
                <table className="tb">
                  <thead>
                    <tr>
                      <th>Reçue</th>
                      <th>Origine</th>
                      <th>Critiques</th>
                      <th>Élevées</th>
                      <th>Secrets</th>
                      <th>Durée</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(v?.historique ?? []).map((h) => (
                      <tr key={h.id}>
                        <td>{new Date(h.recu_le * 1000).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" })}</td>
                        <td>{h.declencheur === "request" ? "demandée" : "planifiée"}</td>
                        <td className="mono">{h.resume.CRITICAL ?? 0}</td>
                        <td className="mono">{h.resume.HIGH ?? 0}</td>
                        <td className="mono">{h.resume.secrets ?? 0}</td>
                        <td>{h.erreur ? <span className="ambre">{h.erreur}</span> : duree(h.duree_ms)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}
        </>
      ) : v ? (
        <section className="pn">
          <header className="pn-t">
            <b>Aucune analyse reçue</b>
          </header>
          <div className="pn-c k-sc-vide-bloc">
            <p>{pourquoiVide(v.etat)}</p>
            <pre className="mono k-sc-yaml">{"# kantama.yaml\nsecurity:\n  scan: true       # l'agent analyse les images et le code\n  schedule: daily  # ou weekly"}</pre>
            <p className="t3">
              L&apos;agent lance Trivy dans un conteneur sans accès à Docker ni écriture sur le serveur ; seule la base de failles est téléchargée. Aucune valeur de secret ne
              quitte le serveur.
            </p>
          </div>
        </section>
      ) : null}
    </>
  );
}

export default function PageSecurite() {
  return (
    <Suspense>
      <Securite />
    </Suspense>
  );
}
