"use client";
// Lot N6 : console de base de données en LECTURE SEULE. L'agent exécute la requête dans le conteneur postgres déclaré, dans
// une transaction READ ONLY, bornée en temps et en lignes, et masque les colonnes sensibles ; le central relaie et inscrit au
// journal qui a lu quoi. Rien ici ne change la base.

import { useParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { useSousMenu } from "@/components/projet/SousMenu";
import { api, ErreurApi } from "@/lib/api";
import "../../../plateformes.css";
import "../projet.css";

type Base = {
  name: string; label: string; service: string; database: string; user: string; env: string; free: boolean; timeout_s: number | null;
  mask: string[]; queries: { id: string; label: string; sql: string }[]; max_rows: number;
};
type Vue = { bases: Base[]; console_sql: "declarees" | "libres"; formule: string; gestionnaire: boolean };
type Resultat = { columns: string[]; rows: string[][]; truncated: boolean; masked_columns: string[]; duration_ms: number | null; read_only: boolean; sql: string };

function Bases() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const [v, setV] = useState<Vue | null>(null);
  const [choix, setChoix] = useState<string | null>(null);
  const [sql, setSql] = useState("");
  const [res, setRes] = useState<Resultat | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [envoi, setEnvoi] = useState(false);
  const charger = useCallback(async () => {
    try {
      setV(await api.get<Vue>(`/v1/projets/${encodeURIComponent(nom)}/bases`));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Lecture impossible.");
    }
  }, [nom]);
  useEffect(() => {
    charger();
  }, [charger]);
  const b = v?.bases.find((x) => x.name === choix) ?? v?.bases[0] ?? null;
  useSousMenu("bases", [{ groupe: "Bases", items: (v?.bases ?? []).map((x) => ({ nom: x.label || x.name, href: `#base-${x.name}`, actif: x.name === b?.name })) }]);

  const lancer = async (corps: { requete?: string; sql?: string }) => {
    if (!b) return;
    setEnvoi(true);
    setErreur(null);
    try {
      setRes(await api.post<Resultat>(`/v1/projets/${encodeURIComponent(nom)}/bases/${encodeURIComponent(b.name)}/lecture`, corps));
    } catch (e) {
      setRes(null);
      setErreur(e instanceof ErreurApi ? e.message : "Lecture impossible.");
    } finally {
      setEnvoi(false);
    }
  };
  const libres = !!b?.free && v?.console_sql === "libres" && v.gestionnaire;

  return (
    <>
      <div className="tt">
        <div>
          <h1>Base de données</h1>
          <p>
            <i className={`d ${b ? "ok" : ""}`} />
            {b
              ? `${b.database} · ${b.user} · ${b.env} · lecture seule garantie par l'agent (transaction READ ONLY, ${b.timeout_s ?? 10} s, ${b.max_rows} lignes au plus)`
              : "Aucune base déclarée (bloc databases de kantama.yaml)"}
          </p>
        </div>
        {v && v.bases.length > 1 ? (
          <span className="tp k-tp">
            <span className="tp-g">
              {v.bases.map((x) => (
                <button key={x.name} type="button" className="tp-l" aria-pressed={x.name === b?.name} onClick={() => (setChoix(x.name), setRes(null))}>
                  {x.label || x.name}
                </button>
              ))}
            </span>
          </span>
        ) : null}
      </div>
      {b ? (
        <section className="pn cu-pn" id={`base-${b.name}`}>
          <header className="pn-t">
            <b>Requêtes déclarées</b>
            <span className="pn-d">colonnes masquées : {b.mask.join(", ")}</span>
          </header>
          <div className="pn-c">
            {b.queries.length ? (
              <table className="tb">
                <tbody>
                  {b.queries.map((q) => (
                    <tr key={q.id} data-requete={q.id}>
                      <td>
                        <b>{q.label}</b>
                        <div className="mono t4 k-sql-texte">{q.sql}</div>
                      </td>
                      <td className="num">
                        <button type="button" className="bt sec" disabled={envoi} onClick={() => lancer({ requete: q.id })}>
                          <Icone nom="play" />
                          Lancer
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="gc-p">Aucune requête déclarée pour cette base.</p>
            )}
          </div>
        </section>
      ) : null}
      {b ? (
        <section className="pn cu-pn">
          <header className="pn-t">
            <b>Requête libre</b>
            <span className="pn-d">
              {!b.free
                ? "non permise pour cette base (free: true dans kantama.yaml)"
                : v?.console_sql !== "libres"
                  ? `vient avec Équipe (formule actuelle : ${v?.formule})`
                  : !v.gestionnaire
                    ? "réservée aux gestionnaires de l'espace"
                    : "SELECT, WITH, VALUES, TABLE ou EXPLAIN · une seule instruction · inscrite au journal"}
            </span>
          </header>
          {libres ? (
            <form className="k-sql" onSubmit={(e) => (e.preventDefault(), lancer({ sql }))}>
              <textarea aria-label="Requête SQL" className="mono" rows={5} maxLength={4000} spellCheck={false} value={sql} onChange={(e) => setSql(e.target.value)}
                placeholder="select status, count(*) from orders group by status" />
              <div className="gc-bts">
                <button type="submit" className="bt sec" disabled={envoi || !sql.trim()}>
                  <Icone nom="play" />
                  {envoi ? "Lecture…" : "Lire"}
                </button>
              </div>
            </form>
          ) : null}
        </section>
      ) : null}
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {res ? (
        <section className="pn cu-pn" data-resultat>
          <header className="pn-t">
            <b>Résultat</b>
            <span className="pn-d">
              {res.rows.length} ligne{res.rows.length > 1 ? "s" : ""}
              {res.truncated ? " (bornées)" : ""}
              {res.duration_ms !== null ? ` · ${res.duration_ms} ms` : ""}
              {res.masked_columns.length ? ` · masquées par l'agent : ${res.masked_columns.join(", ")}` : ""}
            </span>
          </header>
          <div className="pn-c k-sql-res">
            <table className="tb">
              <thead>
                <tr>
                  {res.columns.map((c, i) => (
                    <th key={i}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {res.rows.map((l, i) => (
                  <tr key={i}>
                    {l.map((x, j) => (
                      <td key={j} className="mono">
                        {x}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </>
  );
}

export default function PageBases() {
  return (
    <Suspense>
      <Bases />
    </Suspense>
  );
}
