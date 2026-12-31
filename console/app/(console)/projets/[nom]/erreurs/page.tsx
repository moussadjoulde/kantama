"use client";
// Erreurs d'un projet (lot 5), reçues au format des SDK Sentry par le central. Regroupées par empreinte ;
// seul un résumé masqué de chaque occurrence est gardé (ni utilisateur, ni IP, ni variables, ni en-têtes).
// Résoudre ou ignorer une erreur n'agit sur aucun serveur : pas de signature, pas de bleu.

import Link from "next/link";
import { useParams } from "next/navigation";
import { Fragment, useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Fantome } from "@/components/planche";
import { api, ErreurApi, type DetailErreur, type ErreursProjet, type EtatErreur } from "@/lib/api";
import { useFlux } from "@/lib/flux";
import { date, heure, ilYA, taille } from "@/lib/ordre";
import "../../../sauvegardes/sauvegardes.css";

const FILTRES: [EtatErreur, string][] = [
  ["non_resolue", "Non résolues"],
  ["resolue", "Résolues"],
  ["ignoree", "Ignorées"],
];

function Barres({ n }: { n: number[] }) {
  const max = Math.max(1, ...n);
  return (
    <span className="er-sp" role="img" aria-label={`${n.reduce((a, b) => a + b, 0)} occurrences sur 24 h`}>
      {n.map((x, i) => (
        <i key={i} className={x ? undefined : "vide"} style={{ height: x ? `${Math.max(12, (x / max) * 100)}%` : undefined }} />
      ))}
    </span>
  );
}

function Detail({ id }: { id: string }) {
  const [d, setD] = useState<DetailErreur | null>(null);
  useEffect(() => {
    api.get<DetailErreur>(`/v1/erreurs/${encodeURIComponent(id)}`).then(setD, () => setD(null));
  }, [id]);
  if (!d) return <p className="k-pouls t4">chargement…</p>;
  const o = d.occurrences[0];
  if (!o) return <p className="t4">Aucune occurrence gardée (30 jours).</p>;
  const x = o.contenu.exceptions[o.contenu.exceptions.length - 1];
  const env = [o.contenu.execution, o.contenu.systeme, o.contenu.navigateur].filter(Boolean).map((c) => `${c!.nom} ${c!.version ?? ""}`.trim());
  return (
    <div>
      <p className="mono t3 er-ln">
        {date(o.at)} · {o.env ?? "sans environnement"} · {o.version ?? "sans version"}
        {o.contenu.requete ? ` · ${o.contenu.requete.methode ?? ""} ${o.contenu.requete.chemin ?? ""}` : ""}
      </p>
      {env.length || o.contenu.sdk ? (
        <p className="mono t4 er-ln">
          {env.join(" · ")}
          {o.contenu.sdk ? `${env.length ? " · " : ""}${o.contenu.sdk.nom} ${o.contenu.sdk.version ?? ""}` : ""}
        </p>
      ) : null}
      {x ? (
        <ul className="er-pile" aria-label="Pile d'appels, appel le plus récent en premier">
          {[...x.cadres].reverse().slice(0, 12).map((c, i) => (
            <li key={i} className={c.app ? "app" : undefined}>
              {c.module ?? c.fichier} in {c.fonction ?? "?"}
              {c.ligne != null ? `:${c.ligne}` : ""}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mono t3">{o.contenu.message}</p>
      )}
    </div>
  );
}

export default function Erreurs() {
  const { nom: brut } = useParams<{ nom: string }>();
  const nom = decodeURIComponent(brut);
  const [etat, setEtat] = useState<EtatErreur>("non_resolue");
  const [v, setV] = useState<ErreursProjet | null>(null);
  const [inconnu, setInconnu] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);
  const [ouverte, setOuverte] = useState<string | null>(null);
  const [enCours, setEnCours] = useState<string | null>(null);

  const charger = useCallback(async () => {
    try {
      setV(await api.get<ErreursProjet>(`/v1/projets/${encodeURIComponent(nom)}/erreurs?etat=${etat}`));
    } catch (e) {
      if (e instanceof ErreurApi && e.statut === 404) setInconnu(true);
      else setErreur(e instanceof Error ? e.message : "Chargement impossible.");
    }
  }, [nom, etat]);
  useEffect(() => {
    charger();
    const i = setInterval(charger, 10000);
    return () => clearInterval(i);
  }, [charger]);
  useFlux((e) => {
    if (e.type.startsWith("erreur")) charger();
  });

  async function dsn() {
    if (v?.dsn && !window.confirm("Remplacer la clé du DSN ? Les applications qui utilisent l'ancien DSN ne pourront plus envoyer d'erreurs.")) return;
    setEnCours("dsn");
    try {
      await api.post(`/v1/projets/${encodeURIComponent(nom)}/erreurs/dsn`);
      await charger();
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Création impossible.");
    } finally {
      setEnCours(null);
    }
  }

  async function changer(id: string, nouvel: EtatErreur) {
    setEnCours(id);
    try {
      await api.post(`/v1/erreurs/${encodeURIComponent(id)}/etat`, { etat: nouvel });
      await charger();
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Changement impossible.");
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
  const t = Date.now() / 1000;
  const r = v?.regles;

  return (
    <>
      <div className="tt">
        <div>
          <h1>Erreurs</h1>
          <p>Reçues au format Sentry, regroupées par empreinte ; seul un résumé masqué est gardé</p>
        </div>
        <div className="tt-d">
          <span className="seg" role="tablist" aria-label="État des erreurs">
            {FILTRES.map(([e, l]) => (
              <button key={e} type="button" role="tab" aria-selected={e === etat} className={e === etat ? "on" : ""} onClick={() => setEtat(e)}>
                {l} · {v?.comptes[e] ?? 0}
              </button>
            ))}
          </span>
        </div>
      </div>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}

      <section className="pn">
        <header className="pn-t">
          <b>Réception des erreurs</b>
          <span className="pn-d">DSN à donner au SDK Sentry de l&apos;application (Python, JavaScript, …)</span>
        </header>
        <div className="pn-c">
          {v === null ? (
            // En lecture : la rangée du DSN telle qu'elle s'affiche le plus souvent (clé, Copier, Nouvelle clé).
            <div className="er-dsn" aria-busy="true">
              <code>
                <Fantome>http://0123456789abcdef0123456789abcdef@127.0.0.1:8000/0123456789ab</Fantome>
              </code>
              <button type="button" className="bt sec" disabled>
                <Icone nom="copy" />
                Copier
              </button>
              <button type="button" className="bt disc" disabled>
                Nouvelle clé
              </button>
            </div>
          ) : v.dsn ? (
            <div className="er-dsn">
              <code data-dsn>{v.dsn.dsn}</code>
              <button type="button" className="bt sec" onClick={() => navigator.clipboard?.writeText(v.dsn!.dsn)}>
                <Icone nom="copy" />
                Copier
              </button>
              <button type="button" className="bt disc" disabled={!!enCours} onClick={dsn}>
                Nouvelle clé
              </button>
            </div>
          ) : (
            <div className="er-dsn">
              <span className="t3">Aucun DSN : ce projet ne reçoit pas encore d&apos;erreurs.</span>
              <button type="button" className="bt sec" disabled={!!enCours} onClick={dsn}>
                <Icone nom="bug" />
                Créer le DSN
              </button>
            </div>
          )}
          {v === null ? (
            // En lecture : le même paragraphe, valeurs par défaut du central, en fantôme (il passe à la ligne pareil).
            <p className="gc-p">
              <Fantome>
                Enveloppes et ancien format « store », gzip ou deflate · 1 Mo par requête, 256 Ko par événement · 300 événements par minute · alerte à la
                première occurrence d&apos;une erreur, quand elle revient, et en panne à 100 occurrences dans l&apos;heure · occurrences gardées 30 jours.
                Jamais gardés : utilisateur, adresse IP, en-têtes, cookies, corps, variables locales ; e-mails, adresses IP, suites de 6 chiffres et jetons
                évidents sont masqués.
              </Fantome>
            </p>
          ) : r ? (
            <p className="gc-p">
              Enveloppes et ancien format « store », gzip ou deflate · {taille(r.corps_max)} par requête, {taille(r.evenement_max)} par événement ·{" "}
              {r.debit_min} événements par minute · alerte à la première occurrence d&apos;une erreur, quand elle revient, et en panne à {r.recrudescence}{" "}
              occurrences dans l&apos;heure · occurrences gardées {r.retention_j} jours. Jamais gardés : utilisateur, adresse IP, en-têtes, cookies, corps, variables
              locales ; e-mails, adresses IP, suites de 6 chiffres et jetons évidents sont masqués.
            </p>
          ) : null}
        </div>
      </section>

      <section className="pn">
        <header className="pn-t">
          <b>{FILTRES.find((f) => f[0] === etat)?.[1]}</b>
          <span className="pn-d">{v ? `${v.occurrences_24h} occurrence${v.occurrences_24h > 1 ? "s" : ""} sur 24 h` : ""}</span>
        </header>
        <div className="pn-c">
          <table className="tb er-t">
            <thead>
              <tr>
                <th>Erreur</th>
                <th className="num">Occurrences</th>
                <th>24 h</th>
                <th>Première</th>
                <th>Dernière</th>
                <th />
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
              {v && v.erreurs.length === 0 ? (
                <tr>
                  <td colSpan={6} className="t4">
                    Aucune erreur {etat === "non_resolue" ? "non résolue" : etat === "resolue" ? "résolue" : "ignorée"}.
                  </td>
                </tr>
              ) : null}
              {(v?.erreurs ?? []).map((g) => (
                <Fragment key={g.id}>
                  <tr className="er-l" onClick={() => setOuverte((o) => (o === g.id ? null : g.id))} tabIndex={0} onKeyDown={(e) => e.key === "Enter" && setOuverte((o) => (o === g.id ? null : g.id))}>
                    <td>
                      <i className={`d ${g.niveau === "error" || g.niveau === "fatal" ? "panne" : "alerte"}`} />
                      <span className="er-ti">{g.titre}</span>
                      {g.lieu ? <span className="er-li">{g.lieu}</span> : null}
                    </td>
                    <td className="num mono">{g.compte}</td>
                    <td>
                      <Barres n={g.heures} />
                    </td>
                    <td className="t3">{date(g.premiere)}</td>
                    <td className="t3">
                      {heure(g.derniere)} <span className="t4">· {ilYA(g.derniere, t)}</span>
                      {g.environnements.length ? <span className="er-li">{g.environnements.join(", ")}</span> : null}
                    </td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <span className="er-bts">
                        {g.etat !== "resolue" ? (
                          <button type="button" className="bt sec" disabled={enCours === g.id} onClick={() => changer(g.id, "resolue")}>
                            Résolue
                          </button>
                        ) : null}
                        {g.etat !== "ignoree" ? (
                          <button type="button" className="bt disc" disabled={enCours === g.id} onClick={() => changer(g.id, "ignoree")}>
                            Ignorer
                          </button>
                        ) : null}
                        {g.etat !== "non_resolue" ? (
                          <button type="button" className="bt disc" disabled={enCours === g.id} onClick={() => changer(g.id, "non_resolue")}>
                            Rouvrir
                          </button>
                        ) : null}
                      </span>
                    </td>
                  </tr>
                  {ouverte === g.id ? (
                    <tr>
                      <td colSpan={6} className="er-det">
                        <Detail id={g.id} />
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
