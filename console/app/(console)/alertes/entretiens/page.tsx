"use client";
// §68 : entretiens planifiés. Pendant la plage, les alertes qui s'ouvrent pour le projet naissent en sommeil, sans
// notification ; encore actives à la fin (+ 5 min), elles se réveillent. Sécurité, signalements et coûts ne sont jamais
// mis en sourdine. Ce n'est pas un ordre : rien n'est fait sur le serveur, tout est au journal.

import { useCallback, useEffect, useMemo, useState } from "react";
import { Icone } from "@/components/Icone";
import { useSession } from "@/components/session";
import { api, ErreurApi, type EntretienVue } from "@/lib/api";
import "../alertes.css";
import "./entretiens.css";

const DUREES: [number, string][] = [
  [1800, "30 min"],
  [3600, "1 h"],
  [7200, "2 h"],
  [14400, "4 h"],
  [43200, "12 h"],
];
const ETATS: Record<EntretienVue["etat"], string> = { en_cours: "en cours", a_venir: "à venir", termine: "terminé", annule: "annulé" };

function local(t: number): string {
  const d = new Date(t * 1000);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}
function quand(t: number): string {
  return new Date(t * 1000).toLocaleString("fr-FR", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}
function message(e: unknown): string {
  if (e instanceof ErreurApi && e.statut === 403) return "Réservé au propriétaire de l'espace et aux membres qui signent dans tous les environnements.";
  return e instanceof Error ? e.message : "Opération impossible.";
}

export default function Entretiens() {
  const { projets } = useSession();
  const noms = useMemo(() => (projets ?? []).map((p) => p.nom), [projets]);
  const [liste, setListe] = useState<EntretienVue[] | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [projet, setProjet] = useState("");
  const [tout, setTout] = useState(true);
  const [debut, setDebut] = useState(() => local(Math.ceil(Date.now() / 1000 / 900) * 900 + 3600));
  const [duree, setDuree] = useState(3600);
  const [motif, setMotif] = useState("");
  const [occupe, setOccupe] = useState<string | null>(null);
  const [aTerminer, setATerminer] = useState<string | null>(null);

  const charger = useCallback(async () => {
    try {
      setListe((await api.get<{ entretiens: EntretienVue[] }>("/v1/entretiens")).entretiens);
    } catch (e) {
      setErreur(message(e));
    }
  }, []);
  useEffect(() => {
    charger();
    const i = setInterval(charger, 30000);
    return () => clearInterval(i);
  }, [charger]);
  useEffect(() => {
    if (!projet && noms.length) setProjet(noms[0]);
  }, [noms, projet]);

  async function geste(cle: string, f: () => Promise<unknown>) {
    setOccupe(cle);
    setErreur(null);
    try {
      await f();
      await charger();
    } catch (e) {
      setErreur(message(e));
    } finally {
      setOccupe(null);
    }
  }
  const planifier = () => {
    const d = tout ? Math.floor(Date.now() / 1000) : Math.floor(new Date(debut).getTime() / 1000);
    return geste("plan", async () => {
      await api.post("/v1/entretiens", { projet, debut: d, fin: d + duree, motif });
      setMotif("");
    });
  };
  const actifs = (liste ?? []).filter((e) => e.etat === "en_cours" || e.etat === "a_venir");
  const passes = (liste ?? []).filter((e) => e.etat === "termine" || e.etat === "annule");

  const ligne = (e: EntretienVue) => {
    const fin = e.termine_le && e.termine_le > e.debut ? Math.min(e.fin, e.termine_le) : e.fin;
    return (
      <li key={e.id} className={`en-l en-${e.etat}`}>
        <span className={`et ${e.etat === "en_cours" ? "et-alerte" : "et-n"}`}>
          <i className={`d ${e.etat === "en_cours" ? "alerte" : ""}`} />
          {ETATS[e.etat]}
        </span>
        <div className="en-c">
          <b>{e.projet}</b>
          <span className="t3">
            {quand(e.debut)} → {quand(fin)}
            {e.motif ? ` · ${e.motif}` : ""}
          </span>
          <span className="t4">
            planifié par {e.cree_par || "—"}
            {e.alertes ? ` · ${e.alertes} alerte${e.alertes > 1 ? "s" : ""} mise${e.alertes > 1 ? "s" : ""} en sommeil` : ""}
          </span>
        </div>
        {e.etat === "en_cours" || e.etat === "a_venir" ? (
          aTerminer === e.id ? (
            <span className="en-a">
              <button type="button" className="bt disc" onClick={() => setATerminer(null)}>
                Garder
              </button>
              <button type="button" className="bt sec" disabled={occupe !== null} onClick={() => geste(`t:${e.id}`, () => api.post(`/v1/entretiens/${e.id}/terminer`, {})).then(() => setATerminer(null))}>
                {e.etat === "en_cours" ? "Terminer maintenant" : "Annuler l'entretien"}
              </button>
            </span>
          ) : (
            <span className="en-a">
              {e.etat === "en_cours" ? (
                <button type="button" className="bt disc" disabled={occupe !== null} onClick={() => geste(`p:${e.id}`, () => api.put(`/v1/entretiens/${e.id}`, { fin: e.fin + 1800 }))}>
                  +30 min
                </button>
              ) : null}
              <button type="button" className="bt disc" disabled={occupe !== null} onClick={() => setATerminer(e.id)}>
                {e.etat === "en_cours" ? "Terminer" : "Annuler"}
              </button>
            </span>
          )
        ) : null}
      </li>
    );
  };

  return (
    <>
      <div className="tt">
        <div>
          <h1>Entretiens planifiés</h1>
          <p>
            <i className={`d ${actifs.some((e) => e.etat === "en_cours") ? "alerte" : ""}`} />
            {actifs.some((e) => e.etat === "en_cours")
              ? `Entretien en cours : ${actifs.filter((e) => e.etat === "en_cours").map((e) => e.projet).join(", ")} — ses alertes s'ouvrent en sommeil`
              : "Annoncez une intervention : les alertes du projet s'ouvrent en sommeil pendant la plage, sans notification"}
          </p>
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
          <b>Planifier un entretien</b>
          <span className="pn-d">24 h au plus, 90 jours à l&apos;avance au plus</span>
        </header>
        <div className="pn-c en-form">
          <label>
            <span>Projet</span>
            <select value={projet} onChange={(e) => setProjet(e.target.value)}>
              {noms.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>Début</span>
            <span className="en-deb">
              <select value={tout ? "maintenant" : "plus-tard"} onChange={(e) => setTout(e.target.value === "maintenant")}>
                <option value="maintenant">maintenant</option>
                <option value="plus-tard">à une date</option>
              </select>
              {tout ? null : <input type="datetime-local" value={debut} onChange={(e) => setDebut(e.target.value)} />}
            </span>
          </label>
          <label>
            <span>Durée</span>
            <select value={duree} onChange={(e) => setDuree(Number(e.target.value))}>
              {DUREES.map(([s, t]) => (
                <option key={s} value={s}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <label className="en-motif">
            <span>Motif (facultatif)</span>
            <input value={motif} maxLength={200} onChange={(e) => setMotif(e.target.value)} placeholder="ex. migration de la base, montée de version" />
          </label>
          <div className="en-go">
            <button type="button" className="bt sec-bleu" disabled={occupe !== null || !projet} onClick={planifier}>
              <Icone nom="calendar-clock" />
              {occupe === "plan" ? "Enregistrement…" : tout ? "Commencer l'entretien" : "Planifier"}
            </button>
          </div>
        </div>
      </section>

      <section className="pn">
        <header className="pn-t">
          <b>En cours et à venir</b>
          <span className="pn-d">{liste ? `${actifs.length}` : ""}</span>
        </header>
        <div className="pn-c">
          {!liste ? (
            <div className="k-pouls" style={{ height: 64, borderRadius: 8, background: "var(--n2)" }} />
          ) : actifs.length ? (
            <ul className="en-ls">{actifs.map(ligne)}</ul>
          ) : (
            <p className="t3 en-vide">Aucun entretien prévu.</p>
          )}
        </div>
      </section>

      {passes.length ? (
        <section className="pn">
          <header className="pn-t">
            <b>Passés (30 jours)</b>
          </header>
          <div className="pn-c">
            <ul className="en-ls">{passes.map(ligne)}</ul>
          </div>
        </section>
      ) : null}

      <p className="gb-nt">
        <Icone nom="info" />
        <span>
          Pendant la plage, une alerte qui s&apos;ouvre pour le projet reste au journal mais ne part ni au webhook, ni aux téléphones, ni par SMS ou canal. Résolue
          avant la fin, elle se ferme sans bruit ; encore active 5 minutes après la fin, ou à « Terminer », elle se réveille et prévient. Signalements, failles,
          sécurité de l&apos;hôte, budgets et dérive grave ne sont jamais mis en sourdine ; une alerte déjà ouverte avant la plage n&apos;est pas touchée.
        </span>
      </p>
    </>
  );
}
