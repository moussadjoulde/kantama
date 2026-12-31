"use client";
// Lot N2 : la pile de suivi EXISTANTE du serveur (Prometheus, Loki, GlitchTip, Uptime Kuma, Umami), lue par l'agent en
// local : aucune de ces adresses n'est ouverte ni appelée par le central. Les requêtes PromQL et les flux Loki sont ceux de
// kantama.yaml ; la console ne choisit qu'un flux déclaré et un texte. Lecture seule : rien ici ne se signe.

import { useParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Graphe, Panneau, PanneauVide, useMinuterie } from "@/components/projet/Graphes";
import { useSousMenu } from "@/components/projet/SousMenu";
import { api, ErreurApi } from "@/lib/api";
import { reperes } from "@/lib/observation";
import {
  age, dispo, etatRequete, GENRES, LIBELLES_MONITEUR, phraseSeuils, type ReponseLoki, type SourceSuivi, valeur, type VueSuivi,
} from "@/lib/suivi";
import "../../../plateformes.css";
import "../projet.css";

const pastille = (e: "ok" | "alerte" | "panne") => (e === "ok" ? "ok" : e);

function EnTeteSource({ s }: { s: SourceSuivi }) {
  return (
    <span className="pn-d">
      <i className={`d ${s.ok ? "ok" : (s.echecs ?? 0) >= 3 ? "alerte" : ""}`} /> {GENRES[s.kind]} · <span className="mono">{s.url}</span> · {s.at ? age(s.at) : "jamais lu"}
    </span>
  );
}

function Erreur({ s }: { s: SourceSuivi }) {
  return s.error ? (
    <p className="k-err" role="status">
      <Icone nom="alert-triangle" />
      {s.error}
      {s.token && /non saisi/.test(s.error) ? " — à saisir dans Variables, cible " + s.name : ""}
    </p>
  ) : null;
}

function Prometheus({ s, v }: { s: SourceSuivi; v: VueSuivi }) {
  const xs = reperes(v.debut, v.fin);
  return (
    <section className="pn cu-pn" id={`source-${s.name}`} data-source={s.name}>
      <header className="pn-t">
        <b>{s.label || s.name}</b>
        <EnTeteSource s={s} />
      </header>
      <div className="pn-c">
        <Erreur s={s} />
        <table className="tb">
          <thead>
            <tr>
              <th>Requête déclarée</th>
              <th className="num">Valeur</th>
              <th>Seuils (kantama.yaml)</th>
              <th>Séries</th>
            </tr>
          </thead>
          <tbody>
            {(s.queries ?? []).map((q) => {
              const e = etatRequete(q);
              return (
                <tr key={q.id} data-requete={q.id}>
                  <td>
                    <i className={`d ${pastille(e)}`} /> {q.label} <small className="t4 mono">{q.id}</small>
                  </td>
                  <td className={`num mono${e === "ok" ? "" : ` k-hote-${e}`}`}>{q.error ? <span className="t4">erreur</span> : valeur(q.value, q.unit)}</td>
                  <td className="t3">{phraseSeuils(q) || "aucun"}</td>
                  <td className="t4 mono" title={q.error ?? q.series.map((x) => `${x.labels} = ${valeur(x.value)}`).join("\n")}>
                    {q.error ? q.error.slice(0, 80) : `${q.series.length} série${q.series.length > 1 ? "s" : ""}`}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div className="g3 k-suivi-g">
          {(s.queries ?? []).map((q) => {
            const serie = v.series.find((x) => x.cle === "prom" && x.etiquette === `${s.name}/${q.id}`);
            return (
              <Panneau key={q.id} titre={q.label} unite={q.unit}>
                {serie && serie.moy.some((x) => x !== null) ? (
                  <Graphe xs={xs} unite={q.unit} seuil={q.critical ?? q.warn ?? undefined} series={[{ nom: q.id, valeurs: serie.moy }]} legende={false} />
                ) : (
                  <PanneauVide texte="Pas encore de valeur relevée sur cette fenêtre." h={120} />
                )}
              </Panneau>
            );
          })}
        </div>
      </div>
    </section>
  );
}

function Kuma({ s }: { s: SourceSuivi }) {
  return (
    <section className="pn cu-pn" id={`source-${s.name}`} data-source={s.name}>
      <header className="pn-t">
        <b>{s.label || s.name}</b>
        <EnTeteSource s={s} />
      </header>
      <div className="pn-c">
        <Erreur s={s} />
        {(s.monitors ?? []).length ? (
          <table className="tb">
            <thead>
              <tr>
                <th>Moniteur</th>
                <th>État</th>
                <th className="num">Temps de réponse</th>
                <th className="num">Disponibilité · 24 h</th>
                <th>Dernier message</th>
              </tr>
            </thead>
            <tbody>
              {(s.monitors ?? []).map((m) => (
                <tr key={m.id} data-moniteur={m.name}>
                  <td>{m.name}</td>
                  <td>
                    <i className={`d ${m.status === "up" ? "ok" : m.status === "down" ? "panne" : m.status === "pending" ? "alerte" : ""}`} /> {LIBELLES_MONITEUR[m.status]}
                  </td>
                  <td className="num mono">{m.ping === null ? "—" : `${valeur(m.ping)} ms`}</td>
                  <td className="num mono">{dispo(m.uptime_24h)}</td>
                  <td className="t4">{m.msg || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="gc-p">Aucun moniteur sur cette page de statut.</p>
        )}
      </div>
    </section>
  );
}

function GlitchTip({ s }: { s: SourceSuivi }) {
  return (
    <section className="pn cu-pn" id={`source-${s.name}`} data-source={s.name}>
      <header className="pn-t">
        <b>{s.label || s.name}</b>
        <EnTeteSource s={s} />
      </header>
      <div className="pn-c">
        <Erreur s={s} />
        {(s.issues ?? []).length ? (
          <table className="tb">
            <thead>
              <tr>
                <th>Problème non résolu</th>
                <th className="num">Occurrences</th>
                <th className="num">Utilisateurs</th>
                <th>Vu pour la dernière fois</th>
              </tr>
            </thead>
            <tbody>
              {(s.issues ?? []).map((i) => (
                <tr key={i.id} data-probleme={i.short_id}>
                  <td className="k-suivi-titre">
                    <span className="mono t4">{i.short_id}</span> {i.title}
                    {i.culprit ? <small className="t4"> · {i.culprit}</small> : null}
                  </td>
                  <td className="num mono">{i.count}</td>
                  <td className="num mono">{i.users}</td>
                  <td className="t3">{i.last_seen ? new Date(i.last_seen).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" }) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : s.ok ? (
          <p className="gc-p">Aucun problème non résolu.</p>
        ) : null}
      </div>
    </section>
  );
}

function Umami({ s }: { s: SourceSuivi }) {
  const u = s.umami;
  const cases: [string, number | null | undefined][] = [
    ["Visiteurs · 24 h", u?.visitors], ["Pages vues · 24 h", u?.pageviews], ["Visites · 24 h", u?.visits], ["En ce moment", u?.active],
  ];
  return (
    <section className="pn cu-pn" id={`source-${s.name}`} data-source={s.name}>
      <header className="pn-t">
        <b>{s.label || s.name}</b>
        <EnTeteSource s={s} />
      </header>
      <div className="pn-c">
        <Erreur s={s} />
        {u ? (
          <div className="kpis k-suivi-k">
            {cases.map(([lib, x]) => (
              <div className="kpi" key={lib}>
                <span className="kpi-l">{lib}</span>
                <span className="kpi-v">
                  <b>{x === null || x === undefined ? "—" : valeur(x)}</b>
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
}

function Loki({ s, nom }: { s: SourceSuivi; nom: string }) {
  const [flux, setFlux] = useState(0);
  const [texte, setTexte] = useState("");
  const [heures, setHeures] = useState(1);
  const [rep, setRep] = useState<ReponseLoki | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [envoi, setEnvoi] = useState(false);
  const chercher = async () => {
    setEnvoi(true);
    setErreur(null);
    try {
      const jusqua = Date.now();
      const q = new URLSearchParams({ source: s.name, flux: String(flux), texte, depuis: String(jusqua - heures * 3600_000), jusqua: String(jusqua), limite: "200" });
      setRep(await api.get<ReponseLoki>(`/v1/projets/${encodeURIComponent(nom)}/suivi/loki?${q}`));
    } catch (e) {
      setErreur(e instanceof ErreurApi ? e.message : "Recherche impossible.");
    } finally {
      setEnvoi(false);
    }
  };
  return (
    <section className="pn cu-pn" id={`source-${s.name}`} data-source={s.name}>
      <header className="pn-t">
        <b>{s.label || s.name}</b>
        <EnTeteSource s={s} />
      </header>
      <form className="cu-form k-suivi-loki" onSubmit={(e) => (e.preventDefault(), chercher())}>
        <div className="ch">
          <label htmlFor={`lk-f-${s.name}`}>Flux déclaré</label>
          <div className="in-f mono">
            <select id={`lk-f-${s.name}`} value={flux} onChange={(e) => setFlux(Number(e.target.value))}>
              {(s.streams ?? []).map((f, i) => (
                <option key={f} value={i}>
                  {f}
                </option>
              ))}
            </select>
          </div>
          <small>seuls les sélecteurs de kantama.yaml</small>
        </div>
        <div className="ch">
          <label htmlFor={`lk-t-${s.name}`}>Texte cherché</label>
          <div className="in-f">
            <input id={`lk-t-${s.name}`} value={texte} maxLength={200} onChange={(e) => setTexte(e.target.value)} placeholder="paiement refusé" />
          </div>
          <small>texte exact, jamais une requête</small>
        </div>
        <div className="ch">
          <label htmlFor={`lk-h-${s.name}`}>Période</label>
          <div className="in-f">
            <select id={`lk-h-${s.name}`} value={heures} onChange={(e) => setHeures(Number(e.target.value))}>
              {[1, 6, 24, 72, 168].map((h) => (
                <option key={h} value={h}>
                  {h < 24 ? `${h} h` : `${h / 24} j`}
                </option>
              ))}
            </select>
          </div>
          <small> </small>
        </div>
        <div className="cu-bt">
          <button type="submit" className="bt sec" disabled={envoi}>
            {envoi ? "Recherche…" : "Chercher"}
          </button>
        </div>
      </form>
      <div className="pn-c">
        <Erreur s={s} />
        {erreur ? (
          <p className="k-err" role="alert">
            <Icone nom="alert-triangle" />
            {erreur}
          </p>
        ) : null}
        {rep ? (
          rep.lines.length ? (
            <>
              <p className="gc-p">
                {rep.total} ligne{rep.total > 1 ? "s" : ""}
                {rep.truncated ? " (les plus récentes)" : ""} · masquées par l&apos;agent avant d&apos;être envoyées · <span className="mono">{rep.query}</span>
              </p>
              <ol className="k-suivi-lignes">
                {rep.lines.map((l, i) => (
                  <li key={i}>
                    <span className="mono t4">{new Date(l.at).toLocaleTimeString("fr-FR")}</span>
                    <span className="mono t4">{l.labels}</span>
                    <span className="mono">{l.text}</span>
                  </li>
                ))}
              </ol>
            </>
          ) : (
            <p className="gc-p">Aucune ligne sur cette période.</p>
          )
        ) : null}
      </div>
    </section>
  );
}

function Suivi() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const [v, setV] = useState<VueSuivi | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [force, setForce] = useState(0);
  const [demande, setDemande] = useState<string | null>(null);
  const tic = useMinuterie(30);
  const charger = useCallback(async () => {
    try {
      setV(await api.get<VueSuivi>(`/v1/projets/${encodeURIComponent(nom)}/suivi?fenetre=21600`));
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof ErreurApi && e.statut === 404 ? "Projet inconnu." : e instanceof Error ? e.message : "Lecture impossible.");
    }
  }, [nom]);
  useEffect(() => {
    charger();
  }, [charger, tic, force]);
  useSousMenu("suivi", [
    {
      groupe: "Sources",
      items: (v?.sources ?? []).map((s) => ({ nom: s.label || s.name, href: `#source-${s.name}`, etat: s.ok ? ("ok" as const) : (s.echecs ?? 0) >= 3 ? ("alerte" as const) : "" })),
    },
  ]);
  const actualiser = async () => {
    try {
      await api.post(`/v1/projets/${encodeURIComponent(nom)}/suivi/actualiser`);
      setDemande("Relecture demandée à l'agent.");
      setTimeout(() => setForce((x) => x + 1), 3000);
    } catch (e) {
      setDemande(e instanceof Error ? e.message : "Demande impossible.");
    }
  };

  if (erreur && !v) return <p className="k-err">{erreur}</p>;
  return (
    <>
      <div className="tt">
        <div>
          <h1>Suivi</h1>
          <p>
            <i className={`d ${v?.sources.length && v.sources.every((s) => s.ok) ? "ok" : ""}`} />
            {v?.sources.length
              ? `${v.sources.length} source${v.sources.length > 1 ? "s" : ""} lue${v.sources.length > 1 ? "s" : ""} par l'agent, en local · ${v.lu_le ? age(v.lu_le) : ""}`
              : "Aucune source de suivi déclarée (bloc observability de kantama.yaml)"}
          </p>
        </div>
        <span className="tp k-tp">
          <span className="tp-g">
            <button type="button" className="tp-l" onClick={actualiser} disabled={!v?.sources.length}>
              <Icone nom="refresh-cw" />
              Relire maintenant
            </button>
          </span>
        </span>
      </div>
      {demande ? <p className="k-ok">{demande}</p> : null}
      {v?.alertes.length ? (
        <Panneau titre="Alertes du suivi" droite={<span className="t4">{v.alertes.length} en cours</span>}>
          <ul className="k-hote-al">
            {v.alertes.map((a) => (
              <li key={a.id}>
                <i className={`d ${a.gravite === "panne" ? "panne" : "alerte"}`} />
                <span>
                  <b>{a.titre}</b>
                  <small>{a.detail}</small>
                </span>
              </li>
            ))}
          </ul>
        </Panneau>
      ) : null}
      {v && !v.sources.length ? (
        <p className="gc-p">
          Déclarez dans kantama.yaml les services de suivi du serveur (Prometheus, Loki, GlitchTip, Uptime Kuma, Umami) : l&apos;agent les lit à leur
          adresse locale, sans ouvrir de port, et seulement les requêtes déclarées.
        </p>
      ) : null}
      {(v?.sources ?? []).map((s) =>
        s.kind === "prometheus" ? (
          <Prometheus key={s.name} s={s} v={v!} />
        ) : s.kind === "uptime_kuma" ? (
          <Kuma key={s.name} s={s} />
        ) : s.kind === "glitchtip" ? (
          <GlitchTip key={s.name} s={s} />
        ) : s.kind === "umami" ? (
          <Umami key={s.name} s={s} />
        ) : (
          <Loki key={s.name} s={s} nom={nom} />
        ),
      )}
      {erreur ? <p className="k-err">{erreur}</p> : null}
    </>
  );
}

export default function PageSuivi() {
  return (
    <Suspense>
      <Suivi />
    </Suspense>
  );
}
