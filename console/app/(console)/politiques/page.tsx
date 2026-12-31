"use client";
// Politiques signées (lot I, docs/protocole-central-agent.md §47, décisions D206 et suivantes) : périodes de gel,
// plages horaires, règles par environnement et par action. Elles sont inscrites CHEZ CHAQUE AGENT et appliquées par
// lui avant le reçu, même si le central est injoignable ; cet écran ne fait que les montrer et préparer les ordres
// signés qui les changent (serrer : une passkey ; desserrer : deux appareils). Pièces des réglages, sans maquette.

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Icone } from "@/components/Icone";
import { Enclos } from "@/components/marque";
import { Fantome, PanneauAttente } from "@/components/planche";
import { TiroirOrdre } from "@/components/TiroirOrdre";
import { useSession } from "@/components/session";
import { api, type ComparaisonPolitique, type OrdreVue, type PolitiqueAgentVue, type PolitiquesPreparees, type PolitiquesVue } from "@/lib/api";
import { useFlux, useInventaire } from "@/lib/flux";
import { apercu, dateLocale, fuseauValable, JOURS, JOURS_FR, LIBELLES_SECOURS, phraseRegle, type DocumentPolitique, type Jour, type Plage, type Regle, type Verdict } from "@/lib/politique";
import { erreurSection, resumeSection } from "@/lib/urgence";
import "../domaine/domaine.css";
import "../authentification-unique/sso.css";
import "./politiques.css";

const DUREES: { s: number; texte: string }[] = [
  { s: 3600, texte: "1 heure" },
  { s: 4 * 3600, texte: "4 heures" },
  { s: 86400, texte: "24 heures" },
  { s: 3 * 86400, texte: "3 jours" },
  { s: 7 * 86400, texte: "7 jours" },
  { s: 0, texte: "jusqu'à une date…" },
];
const jour = (t: number) => new Date(t * 1000).toLocaleString("fr-FR", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

function Etat({ v, tz }: { v: Verdict; tz: string }) {
  const classe = v.etat === "permis" ? "ok" : v.etat === "refuse" ? "panne" : "alerte";
  const texte =
    v.etat === "permis"
      ? "ouvert"
      : v.etat === "non_protege"
        ? "non protégé"
        : v.etat === "inconnu"
          ? "à vérifier"
          : v.regle === "gel"
            ? `gelé jusqu'au ${v.jusqua ? dateLocale(v.jusqua, tz) : "…"}`
            : v.regle === "plage"
              ? `fermé${v.jusqua ? ` · rouvre ${dateLocale(v.jusqua, tz)}` : ""}`
              : "refusé";
  return (
    <span className={`et et-${classe}`} title={v.raison ?? undefined}>
      <i className={`d ${classe}`} />
      {texte}
    </span>
  );
}

function copieDoc(d: DocumentPolitique | null): DocumentPolitique {
  if (!d) return { version: 1, timezone: "Africa/Conakry", windows: [], rules: [] };
  const c: DocumentPolitique = { version: 1, timezone: d.timezone, windows: d.windows.map((w) => ({ ...w, days: [...w.days] })), rules: d.rules.map((r) => ({ ...r })) };
  if (d.emergency) c.emergency = { ...d.emergency, envs: [...d.emergency.envs], bypass: [...d.emergency.bypass] };
  return c;
}

// Lot L : choix proposés pour la section d'urgence (l'agent accepte 0 à 24 h de carence, 5 min à 1 h de fenêtre).
const CARENCES: [number, string][] = [[0, "aucune"], [900, "15 min"], [1800, "30 min"], [3600, "1 h"], [4 * 3600, "4 h"], [24 * 3600, "24 h"]];
const FENETRES: [number, string][] = [[300, "5 min"], [900, "15 min"], [1800, "30 min"], [3600, "1 h"]];
const FRANCHISSABLES: [string, string][] = [["freeze", "le gel"], ["windows", "les plages horaires"], ["deny", "les actions interdites"]];

export default function Politiques() {
  const { moi } = useSession();
  const [v, setV] = useState<PolitiquesVue | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [avis, setAvis] = useState<string | null>(null);
  const [occupe, setOccupe] = useState<string | null>(null);
  const [ordre, setOrdre] = useState<OrdreVue | null>(null);
  // Gel en un geste.
  const [env, setEnv] = useState("");
  const [duree, setDuree] = useState(86400);
  const [jusqua, setJusqua] = useState("");
  const [raison, setRaison] = useState("");
  // Éditeur de la politique d'un agent.
  const [agentId, setAgentId] = useState<string | null>(null);
  const [doc, setDoc] = useState<DocumentPolitique>(copieDoc(null));
  const [cmp, setCmp] = useState<ComparaisonPolitique | null>(null);
  const [t, setT] = useState(() => Math.floor(Date.now() / 1000));

  const charger = useCallback(async () => {
    try {
      const r = await api.get<PolitiquesVue>("/v1/politiques");
      setV(r);
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Politiques illisibles.");
    }
  }, []);
  useEffect(() => {
    charger();
    const i = setInterval(() => setT(Math.floor(Date.now() / 1000)), 30000);
    return () => clearInterval(i);
  }, [charger]);
  // Un nouvel inventaire (gel appliqué, levé) ou un ordre de politique : on relit.
  useFlux((e) => {
    if (e.type.startsWith("ordre.") || e.type.startsWith("alerte.")) charger();
  });
  useInventaire(() => charger());

  const envs = useMemo(() => [...new Set((v?.agents ?? []).flatMap((a) => a.environnements))], [v]);
  useEffect(() => {
    if (!env && envs.length) setEnv(envs.includes("production") ? "production" : envs[0]);
  }, [env, envs]);
  const agent: PolitiqueAgentVue | null = useMemo(() => {
    const appliquent = (v?.agents ?? []).filter((a) => a.applique);
    return appliquent.find((a) => a.agent.id === agentId) ?? appliquent[0] ?? null;
  }, [v, agentId]);
  const docAgent = agent?.document ?? null;
  const shaAgent = agent?.politique?.sha256 ?? "";
  useEffect(() => {
    setDoc(copieDoc(docAgent));
    setCmp(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent?.agent.id, shaAgent]);
  const modifie = JSON.stringify(doc) !== JSON.stringify(copieDoc(docAgent));
  // Ce que la nouvelle politique desserre (deux appareils), et si la formule la permet : demandé au central.
  useEffect(() => {
    if (!agent || !modifie || !fuseauValable(doc.timezone)) {
      setCmp(null);
      return;
    }
    let vivant = true;
    const id = setTimeout(() => {
      api.post<ComparaisonPolitique>(`/v1/politiques/agents/${encodeURIComponent(agent.agent.id)}/comparer`, { document: doc }).then(
        (c) => vivant && setCmp(c),
        (e) => vivant && setCmp({ desserre: [], niveau: "single", requis: "gel", au_dela: false, fige: false, ...(e instanceof Error ? { erreur: e.message } : {}) } as ComparaisonPolitique),
      );
    }, 300);
    return () => {
      vivant = false;
      clearTimeout(id);
    };
  }, [agent, doc, modifie]);

  async function ouvrir(r: PolitiquesPreparees) {
    const ign = r.ignores.length ? ` ${r.ignores.length} agent(s) non protégé(s) : ${r.ignores.map((x) => x.hote).join(", ")} (à mettre à jour).` : "";
    setAvis(r.ordres.length > 1 ? `${r.ordres.length} ordres préparés, un par agent : signez-les l'un après l'autre (À signer).${ign}` : ign || null);
    if (r.ordres[0]) setOrdre(await api.get<OrdreVue>(`/v1/ordres/${encodeURIComponent(r.ordres[0].id)}`));
  }
  async function agir(nom: string, f: () => Promise<PolitiquesPreparees>) {
    setOccupe(nom);
    setErreur(null);
    setAvis(null);
    try {
      await ouvrir(await f());
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Préparation impossible.");
    } finally {
      setOccupe(null);
    }
  }
  const finGel = duree ? t + duree : jusqua ? Math.floor(new Date(jusqua).getTime() / 1000) : 0;
  const geler = () => agir("gel", () => api.post<PolitiquesPreparees>("/v1/politiques/gel", { env, jusqua: finGel, raison: raison.trim() }));
  const degeler = (e: string, agents?: string[]) => agir(`degel-${e}`, () => api.post<PolitiquesPreparees>("/v1/politiques/degel", { env: e, agents }));
  const definir = () => agent && agir("politique", () => api.post<PolitiquesPreparees>(`/v1/politiques/agents/${encodeURIComponent(agent.agent.id)}/politique`, { document: doc }));
  const effacer = () => agent && agir("effacer", () => api.post<PolitiquesPreparees>(`/v1/politiques/agents/${encodeURIComponent(agent.agent.id)}/effacer`, {}));

  const droit = v?.droit ?? "gel";
  const plagesPermises = droit !== "gel" || (docAgent?.windows.length ?? 0) > 0;
  const reglesPermises = droit === "completes" || (docAgent?.rules.length ?? 0) > 0;
  const fuseaux = useMemo(() => {
    try {
      return (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
    } catch {
      return [];
    }
  }, []);
  const lecture = !!moi.resiliation;
  const majPlage = (i: number, p: Partial<Plage>) => setDoc((d) => ({ ...d, windows: d.windows.map((w, k) => (k === i ? { ...w, ...p } : w)) }));
  const majRegle = (i: number, r: Partial<Regle>) => setDoc((d) => ({ ...d, rules: d.rules.map((x, k) => (k === i ? { ...x, ...r } : x)) }));
  const gels = agent?.politique?.freezes ?? [];

  return (
    <>
      <div className="tt">
        <div>
          <h1>Politiques</h1>
          <p>Gel de production, plages horaires, règles par action · inscrites chez chaque agent et appliquées par lui · changées par ordre signé</p>
        </div>
      </div>

      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {avis ? (
        <p className="gc-p ambre" data-avis>
          {avis} <Link href="/a-signer">À signer</Link>
        </p>
      ) : null}

      <section className="pn so-principe" data-principe>
        <div className="pn-c">
          <p className="gc-p">
            <Enclos part={1} taille={14} etat="vous" /> Chaque agent garde sa politique et juge chaque ordre <b>à son heure</b>, quel que soit le chemin (connexion,
            fichier, ordre en différé) : un ordre valablement signé est refusé pendant un gel, reçu signé à l&apos;appui. Le central ne peut ni l&apos;écrire ni la
            contourner. Serrer se signe à une passkey, desserrer à deux appareils. Toujours permis, pour arrêter les dégâts :{" "}
            {v ? (
              v.secours.map((s) => LIBELLES_SECOURS[s] ?? s).join(", ")
            ) : (
              <Fantome>{Object.values(LIBELLES_SECOURS).join(", ")}</Fantome>
            )}
            .
          </p>
        </div>
      </section>

      {v ? (
        <section className="pn" data-maintenant>
          <header className="pn-t">
            <Icone nom="shield-check" />
            <b>Maintenant</b>
            <span className="pn-d">d&apos;après ce que chaque agent annonce, à son heure</span>
          </header>
          <div className="pn-c">
            {v.agents.length ? (
              <div className="dm-tw">
                <table className="tb po-t">
                  <thead>
                    <tr>
                      <th>Projet · agent</th>
                      {envs.map((e) => (
                        <th key={e}>{e}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {v.agents.map((a) => (
                      <tr key={a.agent.id} data-agent={a.projet} data-applique={a.applique ? "oui" : "non"}>
                        <td>
                          <b>{a.libelle}</b>
                          <span className="t3 mono"> · {a.agent.hote}</span>
                          {!a.applique ? <span className="po-maj">agent à mettre à jour : aucune politique appliquée, il n&apos;est pas protégé</span> : null}
                          {a.politique?.unreadable ? <span className="po-maj">politique illisible sur l&apos;agent : il refuse tout ordre (sauf secours)</span> : null}
                          {a.decalage_s !== null && Math.abs(a.decalage_s) > 60 ? (
                            <span className="po-maj" data-horloge>
                              horloge de l&apos;agent décalée de {Math.round(a.decalage_s)} s : ses gels et ses plages s&apos;appliquent à SON heure
                            </span>
                          ) : null}
                        </td>
                        {envs.map((e) => (
                          <td key={e} data-etat-env={e}>
                            {a.maintenant[e] ? <Etat v={a.maintenant[e]} tz={a.politique?.timezone ?? "UTC"} /> : <span className="t4">—</span>}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="gc-p t3">Aucun agent approuvé : ajoutez un serveur (page Agents).</p>
            )}
          </div>
        </section>
      ) : (
        // Squelette : le panneau « Maintenant » à sa place (la suite n'apparaît qu'avec les données).
        <PanneauAttente titre="Maintenant" icone="shield-check" droite="d'après ce que chaque agent annonce, à son heure" lignes={3} />
      )}

      {v ? (
        <div className="dm-g">
          <section className="pn" data-gel>
            <header className="pn-t">
              <Icone nom="lock" />
              <b>Geler un environnement</b>
              <span className="pn-d">une passkey · toutes formules</span>
            </header>
            <form className="pn-c" onSubmit={(e) => (e.preventDefault(), geler())}>
              <div className="ch">
                <label htmlFor="po-env">Environnement</label>
                <div className="in-f">
                  <select id="po-env" value={env} onChange={(e) => setEnv(e.target.value)} disabled={lecture} data-gel-env>
                    {envs.map((e) => (
                      <option key={e} value={e}>
                        {e}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="ch">
                <label htmlFor="po-duree">Durée</label>
                <div className="in-f">
                  <select id="po-duree" value={String(duree)} onChange={(e) => setDuree(Number(e.target.value))} disabled={lecture} data-gel-duree>
                    {DUREES.map((d) => (
                      <option key={d.s} value={String(d.s)}>
                        {d.texte}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              {duree === 0 ? (
                <div className="ch">
                  <label htmlFor="po-jusqua">Jusqu&apos;au (heure de cet appareil)</label>
                  <div className="in-f">
                    <input id="po-jusqua" type="datetime-local" value={jusqua} onChange={(e) => setJusqua(e.target.value)} disabled={lecture} />
                  </div>
                  <small>30 jours au plus ; on prolonge par un nouveau gel.</small>
                </div>
              ) : null}
              <div className="ch">
                <label htmlFor="po-raison">Raison</label>
                <div className="in-f">
                  <input id="po-raison" value={raison} maxLength={120} onChange={(e) => setRaison(e.target.value)} placeholder="Campagne Tabaski" disabled={lecture} data-gel-raison />
                </div>
              </div>
              <p className="gc-p t3">
                Fin du gel : {finGel ? jour(finGel) : "—"}. Chaque agent qui a cet environnement reçoit son ordre ; le gel s&apos;applique dès son reçu.
              </p>
              <div className="gc-bts">
                <span>
                  <button type="submit" className="bt bleu" disabled={lecture || !!occupe || !env || !raison.trim() || !finGel} data-preparer-gel>
                    <Enclos part={1} taille={14} etat="vous" />
                    {occupe === "gel" ? "Préparation…" : `Geler ${env || "l'environnement"}`}
                  </button>
                </span>
              </div>
            </form>
          </section>

          <section className="pn" data-calendrier>
            <header className="pn-t">
              <Icone nom="calendar-clock" />
              <b>Calendrier des gels</b>
              <span className="pn-d">{v.calendrier.filter((x) => x.actif).length} en cours</span>
            </header>
            <div className="pn-c">
              <Frise calendrier={v.calendrier} envs={envs} t={t} />
              {v.calendrier.length ? (
                <ul className="po-l">
                  {v.calendrier.map((g) => (
                    <li key={`${g.agent}-${g.env}-${g.until}`} data-gel-ligne={g.env} data-actif={g.actif ? "oui" : "non"}>
                      <span className={`et et-${g.actif ? "panne" : "ok"}`}>
                        <i className={`d ${g.actif ? "panne" : "ok"}`} />
                        {g.actif ? "en cours" : "terminé"}
                      </span>
                      <b>{g.env}</b>
                      <span className="t3">
                        {g.projet} · jusqu&apos;au {g.until_local ?? jour(g.until)}
                        {g.reason ? ` · ${g.reason}` : ""}
                      </span>
                      {g.actif && !lecture ? (
                        <button type="button" className="bt sec po-lever" onClick={() => degeler(g.env, [g.agent])} disabled={!!occupe} data-lever-gel={g.env}>
                          Lever le gel · deux appareils
                        </button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="gc-p t3">Aucun gel annoncé par vos agents.</p>
              )}
            </div>
          </section>
        </div>
      ) : null}

      {v && agent ? (
        <section className="pn" data-politique-agent={agent.projet}>
          <header className="pn-t">
            <Icone nom="scroll-text" />
            <b>Politique de l&apos;agent</b>
            <span className="pn-d">
              {v.agents.filter((a) => a.applique).length > 1 ? (
                <select value={agent.agent.id} onChange={(e) => setAgentId(e.target.value)} aria-label="Agent">
                  {v.agents
                    .filter((a) => a.applique)
                    .map((a) => (
                      <option key={a.agent.id} value={a.agent.id}>
                        {a.libelle} · {a.agent.hote}
                      </option>
                    ))}
                </select>
              ) : (
                `${agent.libelle} · ${agent.agent.hote}`
              )}
            </span>
          </header>
          <div className="pn-c">
            <p className="gc-p t3">
              Formule {v.libelle_formule} : {droit === "gel" ? "gel de production" : droit === "plages" ? "gel et plages horaires" : "gel, plages horaires et règles par action"}.{" "}
              {droit !== "completes" ? <Link href="/formule">Voir la formule</Link> : null}
              {agent.politique?.set_at ? ` · politique en place depuis le ${jour(agent.politique.set_at)}` : " · aucune politique signée pour l'instant"}
            </p>
            <div className="ch po-tz">
              <label htmlFor="po-tz">Fuseau de la politique (signé avec elle)</label>
              <div className={`in-f mono${fuseauValable(doc.timezone) ? "" : " err"}`}>
                <input id="po-tz" list="po-fuseaux" value={doc.timezone} onChange={(e) => setDoc((d) => ({ ...d, timezone: e.target.value.trim() }))} disabled={lecture} data-fuseau />
                <datalist id="po-fuseaux">
                  {fuseaux.map((f) => (
                    <option key={f} value={f} />
                  ))}
                </datalist>
              </div>
            </div>

            <div className="lb">Plages horaires</div>
            {!plagesPermises ? <p className="gc-p t3">Les plages horaires demandent la formule Équipe ou Entreprise.</p> : null}
            {doc.windows.length ? (
              <div className="dm-tw">
                <table className="tb po-e">
                  <tbody>
                    {doc.windows.map((w, i) => (
                      <tr key={i} data-plage={i}>
                        <td>
                          <select value={w.env} onChange={(e) => majPlage(i, { env: e.target.value })} disabled={lecture} aria-label="Environnement">
                            {agent.environnements.map((e) => (
                              <option key={e}>{e}</option>
                            ))}
                          </select>
                        </td>
                        <td className="po-j">
                          {JOURS.map((j) => (
                            <label key={j} className={w.days.includes(j) ? "on" : ""}>
                              <input
                                type="checkbox"
                                checked={w.days.includes(j)}
                                disabled={lecture}
                                onChange={(e) => majPlage(i, { days: (e.target.checked ? [...w.days, j] : w.days.filter((x) => x !== j)).sort((a, b) => JOURS.indexOf(a) - JOURS.indexOf(b)) as Jour[] })}
                              />
                              {JOURS_FR[j]}
                            </label>
                          ))}
                        </td>
                        <td className="mono">
                          <input type="time" value={w.from} onChange={(e) => majPlage(i, { from: e.target.value })} disabled={lecture} aria-label="De" /> –{" "}
                          <input type="time" value={w.to === "24:00" ? "23:59" : w.to} onChange={(e) => majPlage(i, { to: e.target.value === "23:59" ? "24:00" : e.target.value })} disabled={lecture} aria-label="À" />
                        </td>
                        <td>
                          <button type="button" className="k-nu" aria-label="Retirer la plage" onClick={() => setDoc((d) => ({ ...d, windows: d.windows.filter((_, k) => k !== i) }))} disabled={lecture}>
                            <Icone nom="x" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="gc-p t3">Aucune plage : les ordres passent à toute heure (hors gel).</p>
            )}
            {droit !== "gel" && !lecture ? (
              <button
                type="button"
                className="bt sec"
                onClick={() => setDoc((d) => ({ ...d, windows: [...d.windows, { env: agent.environnements.includes("production") ? "production" : agent.environnements[0], days: ["mon", "tue", "wed", "thu", "fri"], from: "09:00", to: "17:00" }] }))}
                data-ajouter-plage>
                <Icone nom="plus" />
                Ajouter une plage
              </button>
            ) : null}

            <div className="lb">Règles par action</div>
            {!reglesPermises ? <p className="gc-p t3">Les règles par action demandent la formule Entreprise.</p> : null}
            {doc.rules.length ? (
              <div className="dm-tw">
                <table className="tb po-e">
                  <tbody>
                    {doc.rules.map((r, i) => (
                      <tr key={i} data-regle={i}>
                        <td>
                          <select value={r.env} onChange={(e) => majRegle(i, { env: e.target.value })} disabled={lecture} aria-label="Environnement">
                            {agent.environnements.map((e) => (
                              <option key={e}>{e}</option>
                            ))}
                          </select>
                        </td>
                        <td>
                          <select value={r.action} onChange={(e) => majRegle(i, { action: e.target.value })} disabled={lecture} aria-label="Action">
                            {agent.actions.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.id}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td>
                          <select
                            value={r.deny ? "deny" : String(r.min_signers ?? 2)}
                            onChange={(e) => majRegle(i, e.target.value === "deny" ? { deny: true, min_signers: undefined } : { deny: undefined, min_signers: Number(e.target.value) })}
                            disabled={lecture}
                            aria-label="Effet">
                            <option value="deny">interdite</option>
                            {[2, 3, 4, 5].map((n) => (
                              <option key={n} value={String(n)}>
                                {n} membres distincts
                              </option>
                            ))}
                          </select>
                        </td>
                        <td>
                          <button type="button" className="k-nu" aria-label="Retirer la règle" onClick={() => setDoc((d) => ({ ...d, rules: d.rules.filter((_, k) => k !== i) }))} disabled={lecture}>
                            <Icone nom="x" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="gc-p t3">Aucune règle.</p>
            )}
            {droit === "completes" && !lecture && agent.actions.length ? (
              <button
                type="button"
                className="bt sec"
                onClick={() => setDoc((d) => ({ ...d, rules: [...d.rules, { env: agent.environnements.includes("production") ? "production" : agent.environnements[0], action: agent.actions[0].id, min_signers: 2 }] }))}
                data-ajouter-regle>
                <Icone nom="plus" />
                Ajouter une règle
              </button>
            ) : null}

            <div className="lb">Accès d&apos;urgence</div>
            {!agent.urgence_connue ? (
              <p className="po-n" data-urgence-agent-ancien>
                <Icone nom="shield-alert" />
                Agent à mettre à jour : il ne connaît pas l&apos;accès d&apos;urgence (il refuserait une politique qui en prévoit un).
              </p>
            ) : (
              <div className="po-ur" data-urgence-section>
                <label className="po-ur-c">
                  <input
                    type="checkbox"
                    checked={!!doc.emergency}
                    disabled={lecture || (!doc.emergency && !v.droit_urgence)}
                    onChange={(e) =>
                      setDoc((d) => {
                        const c = { ...d };
                        if (e.target.checked) c.emergency = { envs: agent.environnements.includes("production") ? ["production"] : [agent.environnements[0]], signers: 2, delay: 0, duration: 900, bypass: ["freeze"] };
                        else delete c.emergency;
                        return c;
                      })
                    }
                    data-urgence-activer
                  />
                  Prévoir un accès d&apos;urgence (bris de glace)
                </label>
                {!doc.emergency && !v.droit_urgence ? <span className="t3">Formule Entreprise.</span> : null}
                {doc.emergency ? (
                  <>
                    <p className="t3">
                      Un ordre bloqué par cette politique peut passer outre, une seule fois, signé par des gestionnaires distincts avec une justification. Tous les gestionnaires
                      sont prévenus aussitôt et la revue après coup est obligatoire. Jamais la confiance, les membres ni l&apos;espace.
                    </p>
                    <div className="po-ur-g">
                      <span className="t3">Environnements</span>
                      <span>
                        {agent.environnements.map((e) => (
                          <label key={e}>
                            <input type="checkbox" checked={doc.emergency!.envs.includes(e)} disabled={lecture}
                              onChange={(x) => setDoc((d) => ({ ...d, emergency: { ...d.emergency!, envs: x.target.checked ? [...d.emergency!.envs, e] : d.emergency!.envs.filter((y) => y !== e) } }))} />
                            {e}
                          </label>
                        ))}
                      </span>
                      <span className="t3">Franchit</span>
                      <span>
                        {FRANCHISSABLES.map(([k, l]) => (
                          <label key={k}>
                            <input type="checkbox" checked={doc.emergency!.bypass.includes(k)} disabled={lecture}
                              onChange={(x) => setDoc((d) => ({ ...d, emergency: { ...d.emergency!, bypass: x.target.checked ? [...d.emergency!.bypass, k] : d.emergency!.bypass.filter((y) => y !== k) } }))} />
                            {l}
                          </label>
                        ))}
                      </span>
                      <label className="t3" htmlFor="po-ur-n">Gestionnaires distincts</label>
                      <input id="po-ur-n" type="number" min={2} max={5} value={doc.emergency.signers} disabled={lecture}
                        onChange={(x) => setDoc((d) => ({ ...d, emergency: { ...d.emergency!, signers: Number(x.target.value) } }))} data-urgence-signataires />
                      <label className="t3" htmlFor="po-ur-d">Délai de carence</label>
                      <select id="po-ur-d" value={doc.emergency.delay} disabled={lecture} onChange={(x) => setDoc((d) => ({ ...d, emergency: { ...d.emergency!, delay: Number(x.target.value) } }))} data-urgence-carence>
                        {CARENCES.map(([s, l]) => (
                          <option key={s} value={s}>{l}</option>
                        ))}
                      </select>
                      <label className="t3" htmlFor="po-ur-f">Fenêtre d&apos;exécution</label>
                      <select id="po-ur-f" value={doc.emergency.duration} disabled={lecture} onChange={(x) => setDoc((d) => ({ ...d, emergency: { ...d.emergency!, duration: Number(x.target.value) } }))}>
                        {FENETRES.map(([s, l]) => (
                          <option key={s} value={s}>{l}</option>
                        ))}
                      </select>
                    </div>
                    {erreurSection(doc.emergency, agent.environnements) ? <p className="gc-p ambre">{erreurSection(doc.emergency, agent.environnements)}</p> : <p className="t3">{resumeSection(doc.emergency)}</p>}
                  </>
                ) : null}
              </div>
            )}

            <div className="lb">Que se passerait-il maintenant ?</div>
            <ul className="po-l" data-apercu>
              {agent.environnements.map((e) => {
                const a = fuseauValable(doc.timezone) ? apercu(doc, gels, e, agent.heure_agent) : null;
                const regles = doc.rules.filter((r) => r.env === e);
                return (
                  <li key={e} data-apercu-env={e}>
                    <span className={`et et-${a?.permis ? "ok" : "panne"}`}>
                      <i className={`d ${a?.permis ? "ok" : "panne"}`} />
                      {a ? (a.permis ? "accepté" : "refusé") : "fuseau inconnu"}
                    </span>
                    <b>{e}</b>
                    <span className="t3">
                      un ordre ordinaire · {a?.raison ?? "—"}
                      {regles.length ? ` · ${regles.map((r) => `${r.action} : ${phraseRegle(r)}`).join(" ; ")}` : ""}
                    </span>
                  </li>
                );
              })}
            </ul>

            {modifie ? (
              <div className={`po-cmp${cmp?.niveau === "double" ? " ambre" : ""}`} data-comparaison={cmp?.niveau ?? ""}>
                {cmp ? (
                  cmp.desserre.length ? (
                    <p className="gc-p">
                      <Icone nom="users" /> Cette politique <b>desserre</b> ({cmp.desserre.join(" ; ")}) : elle se signe à <b>deux appareils</b>.
                    </p>
                  ) : (
                    <p className="gc-p">
                      <Icone nom="lock" /> Cette politique ne fait que <b>serrer</b> : une passkey suffit.
                    </p>
                  )
                ) : (
                  <p className="gc-p t3">Comparaison avec la politique en place…</p>
                )}
                {cmp?.au_dela ? <p className="gc-p ambre">Au-delà de la formule {v.libelle_formule} : {cmp.requis === "plages" ? "les plages demandent Équipe" : "les règles demandent Entreprise"}.</p> : null}
                {cmp?.fige ? <p className="gc-p t3">Formule inférieure : cette politique est figée, on peut la desserrer ou l&apos;effacer.</p> : null}
                {cmp?.urgence_au_dela ? <p className="gc-p ambre">Ouvrir ou élargir l&apos;accès d&apos;urgence demande la formule Entreprise.</p> : null}
              </div>
            ) : null}

            {!lecture ? (
              <div className="gc-bts">
                <span>
                  {agent.politique?.set_at || gels.length ? (
                    <button type="button" className="bt disc" onClick={effacer} disabled={!!occupe} data-effacer-politique>
                      Effacer la politique · deux appareils
                    </button>
                  ) : null}
                  <button type="button" className="bt sec" onClick={() => (setDoc(copieDoc(docAgent)), setCmp(null))} disabled={!modifie || !!occupe}>
                    Annuler les changements
                  </button>
                  <button type="button" className="bt bleu" onClick={definir} disabled={!modifie || !!occupe || !fuseauValable(doc.timezone) || !!cmp?.au_dela || !!cmp?.urgence_au_dela || (!!doc.emergency && !!erreurSection(doc.emergency, agent.environnements))} data-preparer-politique>
                    <Enclos part={1} taille={14} etat="vous" />
                    {occupe === "politique" ? "Préparation…" : "Préparer la politique"}
                  </button>
                </span>
              </div>
            ) : null}
            {agent.en_cours.length ? (
              <p className="gc-p t3" data-en-cours>
                En cours : {agent.en_cours.map((o) => `${o.action} (${o.env}, ${o.statut === "draft" ? "à signer" : "transmis"})`).join(" · ")} · <Link href="/a-signer">À signer</Link>
              </p>
            ) : null}
            {agent.politique?.summary && Object.keys(agent.politique.summary).length ? (
              <p className="gc-p t3">En place : {Object.entries(agent.politique.summary).map(([e, s]) => `${e} ${s}`).join(" ; ")} ({agent.politique.timezone}).</p>
            ) : null}
          </div>
        </section>
      ) : v && v.agents.length ? (
        <section className="pn dm-avis" data-aucun-agent-a-jour>
          <div className="pn-c">
            <p className="gc-p">Aucun de vos agents n&apos;applique encore de politique : mettez-les à jour (page Agents) pour pouvoir geler la production.</p>
          </div>
        </section>
      ) : null}

      {ordre ? (
        <TiroirOrdre
          ordre={ordre}
          onFermer={() => {
            setOrdre(null);
            charger();
          }}
          onChange={setOrdre}
        />
      ) : null}
    </>
  );
}

/** Frise des 14 prochains jours : un ruban par environnement, rouge pendant un gel. */
function Frise({ calendrier, envs, t }: { calendrier: PolitiquesVue["calendrier"]; envs: string[]; t: number }) {
  const debut = t - (t % 86400);
  const fin = debut + 14 * 86400;
  const lignes = envs.filter((e) => calendrier.some((g) => g.env === e && g.until > debut));
  if (!lignes.length) return null;
  return (
    <div className="po-fr" aria-label="Gels des 14 prochains jours">
      {lignes.map((e) => (
        <div key={e} className="po-fr-l">
          <span className="mono t3">{e}</span>
          <div className="po-fr-r">
            {calendrier
              .filter((g) => g.env === e && g.until > debut)
              .map((g) => {
                const a = Math.max(debut, g.set_at ?? debut);
                const b = Math.min(fin, g.until);
                return <i key={`${g.agent}-${g.until}`} style={{ left: `${((a - debut) / (fin - debut)) * 100}%`, width: `${Math.max(1.5, ((b - a) / (fin - debut)) * 100)}%` }} title={`${g.projet} · ${g.reason}`} />;
              })}
            <b style={{ left: `${((t - debut) / (fin - debut)) * 100}%` }} />
          </div>
        </div>
      ))}
      <div className="po-fr-l po-fr-j">
        <span />
        <div>
          {Array.from({ length: 14 }, (_, i) => (
            <span key={i}>{new Date((debut + i * 86400) * 1000).toLocaleDateString("fr-FR", { day: "numeric" })}</span>
          ))}
        </div>
      </div>
    </div>
  );
}
