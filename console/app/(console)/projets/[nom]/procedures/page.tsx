"use client";
// Procédures du projet (lot J) : suites d'actions déclarées dans kantama.yaml, toujours faites dans le même ordre,
// signées en UN SEUL ordre. Liste, détail des étapes (paramètres fixés et à choisir), préparation, puis le tiroir
// de l'ordre, qui relit toutes les étapes dans les octets avant la signature. Planifier (Entreprise) : l'heure
// fait partie de ce qui est signé ; c'est l'agent qui l'attend.

import { useParams, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icone } from "@/components/Icone";
import { Enclos } from "@/components/marque";
import { TiroirOrdre } from "@/components/TiroirOrdre";
import { useSousMenu } from "@/components/projet/SousMenu";
import { api, ErreurApi, type Declaration, type OrdreVue, type ProcedureVue, type ProceduresVue } from "@/lib/api";
import { useFlux } from "@/lib/flux";
import { date, estProduction, ilYA, LIBELLES_STATUT } from "@/lib/ordre";
import { dans, depuisChampLocal, fenetre, fuseauAppareil, STATUTS_ETAPE, versChampLocal } from "@/lib/procedure";
import { aide, type Saisie, valeurInitiale, valider } from "../actions/validation";
import { ProchainDeploiement } from "./ProchainDeploiement";
import { TestsFumee } from "./TestsFumee";
import "../actions/actions.css";
import "../projet.css";
import "./procedures.css";

function valeurFixe(v: string | number | boolean): string {
  return typeof v === "boolean" ? (v ? "oui" : "non") : String(v);
}

function Signatures({ niveau }: { niveau: "single" | "double" }) {
  return (
    <span className="ac-s" title={niveau === "double" ? "2 appareils" : "1 signature"} aria-label={niveau === "double" ? "2 appareils" : "1 signature"}>
      <Enclos taille={12} etat="vous" />
      {niveau === "double" ? <Enclos taille={12} etat="vous" /> : null}
    </span>
  );
}

/** Les étapes d'une procédure, dans l'ordre, telles que l'agent les annonce. */
function Etapes({ p }: { p: ProcedureVue }) {
  return (
    <ol className="pc-et">
      {p.etapes.map((e, i) => (
        <li key={i} data-etape={i + 1}>
          <span className="pc-n">{i + 1}</span>
          <div>
            <b>{e.label}</b>
            <span className="mono t4">{e.action}</span>
            {Object.keys(e.fixes).length ? (
              <span className="pc-fx">
                {Object.entries(e.fixes).map(([k, v]) => (
                  <span className="pa" key={k} title="fixé par la procédure">
                    <Icone nom="lock" />
                    {k} = {valeurFixe(v)}
                  </span>
                ))}
              </span>
            ) : null}
            {e.a_choisir.length ? <span className="t3 pc-ch">à choisir : {e.a_choisir.map((x) => x.label ?? x.name).join(", ")}</span> : null}
            {!e.connue ? <span className="ambre">absente de la liste fermée annoncée par l&apos;agent</span> : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

function Preparer({ projet, p, v, onFermer, onPrepare }: { projet: string; p: ProcedureVue; v: ProceduresVue; onFermer: () => void; onPrepare: (o: OrdreVue) => void }) {
  const [env, setEnv] = useState(() => p.environnements.find((e) => !estProduction(e)) ?? p.environnements[0]);
  const [saisies, setSaisies] = useState<Saisie[]>(() => p.etapes.map((e) => Object.fromEntries(e.a_choisir.map((x) => [x.name, valeurInitiale(x)]))));
  const [touches, setTouches] = useState<Set<string>>(new Set());
  const [erreurs, setErreurs] = useState<Record<string, string>>({});
  const [erreur, setErreur] = useState<string | null>(null);
  const [enCours, setEnCours] = useState(false);
  const peutPlanifier = v.planifies.droit && v.planifies.agent_a_jour && p.planifiable;
  const [planifier, setPlanifier] = useState(false);
  const [quand, setQuand] = useState(() => versChampLocal(Math.ceil((Date.now() / 1000 + 3600) / 900) * 900));
  const [fen, setFen] = useState(v.planifies.fenetre_defaut_s);
  const decls = p.etapes.map((e) => ({ id: e.action, label: e.label, level: "single", environments: [], params: e.a_choisir }) as unknown as Declaration);
  const verifs = decls.map((d, i) => valider(d, saisies[i]));
  const erreurDe = (i: number, nom: string) => erreurs[`${i}.${nom}`] ?? (touches.has(`${i}.${nom}`) ? verifs[i][1][nom] : undefined);
  const aCorriger = verifs.reduce((n, [, e]) => n + Object.keys(e).length, 0);
  const a = planifier ? depuisChampLocal(quand) : null;

  useEffect(() => {
    const echap = (e: KeyboardEvent) => e.key === "Escape" && !enCours && onFermer();
    document.addEventListener("keydown", echap);
    return () => document.removeEventListener("keydown", echap);
  }, [onFermer, enCours]);

  async function envoyer(e: React.FormEvent) {
    e.preventDefault();
    setErreur(null);
    setTouches(new Set(p.etapes.flatMap((x, i) => x.a_choisir.map((y) => `${i}.${y.name}`))));
    if (aCorriger) return;
    if (planifier && a === null) {
      setErreur("Heure prévue illisible.");
      return;
    }
    setEnCours(true);
    try {
      const corps = { env, etapes: verifs.map(([val]) => val), ...(planifier ? { planifie_a: a, fenetre_s: fen } : {}) };
      onPrepare(await api.post<OrdreVue>(`/v1/projets/${encodeURIComponent(projet)}/procedures/${encodeURIComponent(p.id)}/preparation`, corps));
    } catch (err) {
      if (err instanceof ErreurApi && err.champ) setErreurs({ [err.champ]: err.message.replace(/^Étape \d+ \([^)]*\) : [^:]+ : /, "") });
      else setErreur(err instanceof Error ? err.message : "Préparation impossible.");
      setEnCours(false);
    }
  }

  return (
    <>
      <div className="vl" onClick={() => !enCours && onFermer()} aria-hidden="true" />
      <aside className="ti" style={{ width: 520 }} role="dialog" aria-modal="true" aria-labelledby="pc-titre">
        <form className="ac-form" onSubmit={envoyer} noValidate style={{ display: "contents" }}>
          <div className="ti-h">
            <span className="gb-ti">
              <Icone nom="workflow" />
            </span>
            <div className="ti-ht">
              <span className="t3">Préparer une procédure</span>
              <h2 id="pc-titre">{p.label}</h2>
              <span className="pas">
                <span className="pa">{p.id}</span>
                <span className="pa">
                  <Icone nom="list-checks" />
                  {p.etapes.length} étape{p.etapes.length > 1 ? "s" : ""} · un seul ordre
                </span>
              </span>
            </div>
            <button type="button" className="dt-x" onClick={onFermer} aria-label="Fermer" disabled={enCours}>
              <Icone nom="x" />
            </button>
          </div>
          <div className="ti-c">
            {p.description ? <p className="gc-p">{p.description}</p> : null}
            <div className="ch">
              <label id="pc-env">Environnement</label>
              <div className="gb-seg" role="radiogroup" aria-labelledby="pc-env">
                {p.environnements.map((e) => (
                  <button key={e} type="button" role="radio" aria-checked={env === e} className={env === e ? "on" : ""} onClick={() => setEnv(e)}>
                    {estProduction(e) ? <Icone nom="lock" /> : null}
                    {e} · {p.niveaux[e] === "double" ? "2 signatures" : "1"}
                  </button>
                ))}
              </div>
            </div>
            {p.etapes.map((et, i) => (
              <fieldset className="pc-pr" key={i} data-etape={i + 1}>
                <legend>
                  <span className="pc-n">{i + 1}</span>
                  <b>{et.label}</b> <span className="mono t4">{et.action}</span>
                </legend>
                {Object.entries(et.fixes).map(([k, val]) => (
                  <div className="pc-fixe" key={k}>
                    <span className="t3">{k}</span>
                    <b className="mono">{valeurFixe(val)}</b>
                    <span className="t4">fixé par la procédure</span>
                  </div>
                ))}
                {et.a_choisir.map((x) => {
                  const id = `pc-${i}-${x.name}`;
                  const cle = `${i}.${x.name}`;
                  const err = erreurDe(i, x.name);
                  const val = saisies[i][x.name];
                  const maj = (nv: string | boolean) => {
                    setSaisies((s) => s.map((y, j) => (j === i ? { ...y, [x.name]: nv } : y)));
                    setTouches((t) => new Set(t).add(cle));
                    if (erreurs[cle]) setErreurs(({ [cle]: _, ...reste }) => reste);
                  };
                  if (x.type === "bool") {
                    return (
                      <label key={x.name} className="gb-cb">
                        <input type="checkbox" checked={val === true} onChange={(e) => maj(e.target.checked)} />
                        <span className={`cb${val === true ? " on" : ""}`}>{val === true ? <Icone nom="check" /> : null}</span>
                        {x.label ?? x.name}
                      </label>
                    );
                  }
                  return (
                    <div className="ch" key={x.name}>
                      <label htmlFor={id}>
                        {x.label ?? x.name}
                        {x.required ? <span className="t4"> *</span> : null}
                      </label>
                      <div className={`in-f${x.type === "int" ? " mono" : ""}${err ? " err" : ""}`}>
                        {x.type === "choice" ? (
                          <select id={id} value={typeof val === "string" ? val : ""} onChange={(e) => maj(e.target.value)} aria-invalid={!!err}>
                            <option value="">{x.required ? "Choisir…" : "—"}</option>
                            {(x.choices ?? []).map((c) => (
                              <option key={c} value={c}>
                                {c}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input id={id} value={typeof val === "string" ? val : ""} onChange={(e) => maj(e.target.value)} inputMode={x.type === "int" ? "numeric" : undefined}
                            maxLength={x.max_length || undefined} aria-invalid={!!err} autoComplete="off" spellCheck={false} />
                        )}
                      </div>
                      <small className={err ? "err" : undefined}>{err ?? aide(x)}</small>
                    </div>
                  );
                })}
                {!et.a_choisir.length && !Object.keys(et.fixes).length ? <span className="t4">aucun paramètre</span> : null}
              </fieldset>
            ))}
            {peutPlanifier ? (
              <div className={`hl-v${planifier ? " on" : ""}`} data-planifier>
                <label className="gb-cb">
                  <input type="checkbox" checked={planifier} onChange={(e) => setPlanifier(e.target.checked)} name="planifier" />
                  <span className={`cb${planifier ? " on" : ""}`}>{planifier ? <Icone nom="check" /> : null}</span>
                  Planifier : signer maintenant, exécuter plus tard
                </label>
                {planifier ? (
                  <div className="pc-qd">
                    <label>
                      <span className="t3">Heure prévue · {fuseauAppareil()}</span>
                      <input type="datetime-local" name="planifie_a" value={quand} onChange={(e) => setQuand(e.target.value)} />
                    </label>
                    <label>
                      <span className="t3">Fenêtre d&apos;exécution</span>
                      <select name="fenetre" value={fen} onChange={(e) => setFen(Number(e.target.value))}>
                        {v.planifies.fenetres_s.map((x) => (
                          <option key={x} value={x}>
                            {fenetre(x)} après l&apos;heure
                          </option>
                        ))}
                      </select>
                    </label>
                    <p className="t3">
                      {a ? `${date(a)} (${dans(a - Date.now() / 1000)}). ` : ""}L&apos;heure et la fenêtre font partie de ce que vous signez ; l&apos;agent garde l&apos;ordre et
                      ne l&apos;exécute ni avant, ni après la fenêtre.
                    </p>
                  </div>
                ) : null}
              </div>
            ) : null}
            <p className="gb-nt">
              <Icone nom="file-check" />
              Un seul ordre porte les {p.etapes.length} étapes, dans cet ordre : l&apos;agent les exécute l&apos;une après l&apos;autre et s&apos;arrête à la première en échec.
            </p>
            {erreur ? (
              <p className="k-err" role="alert">
                <Icone nom="alert-triangle" />
                {erreur}
              </p>
            ) : null}
          </div>
          <div className="ti-f">
            <button type="button" className="bt sec grand" onClick={onFermer} disabled={enCours}>
              Annuler
            </button>
            <button type="submit" className="bt sec-bleu grand deux-tiers" disabled={enCours || !env || (aCorriger > 0 && touches.size > 0)}>
              <Enclos taille={14} etat="vous" />
              {enCours ? "Préparation…" : planifier ? "Préparer l'ordre planifié" : `Préparer l'ordre (${p.etapes.length} étapes)`}
            </button>
          </div>
        </form>
      </aside>
    </>
  );
}

export default function Procedures() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const q = useSearchParams();
  const [v, setV] = useState<ProceduresVue | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [choisie, setChoisie] = useState<string | null>(q.get("voir"));
  const [prep, setPrep] = useState<ProcedureVue | null>(null);
  const [ordre, setOrdre] = useState<OrdreVue | null>(null);

  const recharger = useCallback(async () => {
    try {
      setV(await api.get<ProceduresVue>(`/v1/projets/${encodeURIComponent(nom)}/procedures`));
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof ErreurApi && e.statut === 404 ? `Projet « ${nom} » inconnu dans cet espace.` : e instanceof Error ? e.message : "Procédures illisibles.");
    }
  }, [nom]);
  useEffect(() => {
    recharger();
  }, [recharger]);
  useFlux((e) => {
    if (e.type.startsWith("ordre.") || e.type.startsWith("procedure.")) recharger();
  });
  const voir = q.get("voir");
  useEffect(() => {
    if (voir) setChoisie(voir);
  }, [voir]);

  const base = `/projets/${encodeURIComponent(nom)}`;
  useSousMenu("procedures", [{ groupe: "kantama.yaml", items: (v?.procedures ?? []).map((x) => ({ nom: x.label, href: `${base}/procedures?voir=${encodeURIComponent(x.id)}`, actif: x.id === choisie })) }], !!v);

  const ouvrirOrdre = useCallback(async (id: string) => {
    try {
      setOrdre(await api.get<OrdreVue>(`/v1/ordres/${encodeURIComponent(id)}`));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Ordre illisible.");
    }
  }, []);

  const detail = v?.procedures.find((x) => x.id === choisie) ?? v?.procedures[0] ?? null;
  // Lot N12 : arrivée depuis une alerte (« Préparer la procédure ») : le formulaire de préparation s'ouvre, une fois ; rien n'est
  // préparé ni signé sans un geste.
  const preparerDemande = q.get("preparer") === "1";
  const ouvertDepuisAlerte = useRef(false);
  useEffect(() => {
    if (!preparerDemande || ouvertDepuisAlerte.current || !v || !voir) return;
    const x = v.procedures.find((p) => p.id === voir);
    if (x) {
      ouvertDepuisAlerte.current = true;
      setPrep(x);
    }
  }, [preparerDemande, v, voir]);
  const agentPret = v?.agent?.statut === "approved";

  return (
    <>
      <div className="tt">
        <div>
          <h1>Procédures</h1>
          <p>Déclarées dans kantama.yaml · chacune se signe en un seul ordre, ses étapes s&apos;exécutent dans l&apos;ordre</p>
        </div>
      </div>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {!v ? (
        erreur ? null : <div className="k-pouls" style={{ height: 200, borderRadius: 8, background: "var(--n2)" }} />
      ) : (
        <>
          {!v.droit ? (
            <div className="gb-ban" data-formule>
              <Icone nom="lock" />
              <div>
                <b>Procédures : formules Équipe et Entreprise</b>
                <p>
                  Vous voyez les procédures déclarées ; les préparer demande la formule Équipe. <a href="/formule">Voir les formules</a>
                </p>
              </div>
            </div>
          ) : null}
          {!v.agent_a_jour ? (
            <div className="gb-ban" data-agent-ancien>
              <Icone nom="unplug" />
              <div>
                <b>Agent à mettre à jour</b>
                <p>Cet agent ne connaît pas les procédures : il refuserait l&apos;ordre en entier. Mettez-le à jour pour les voir ici.</p>
              </div>
            </div>
          ) : null}
          {v.droit ? <TestsFumee projet={nom} onPrepare={setOrdre} /> : null}
          {v.droit ? <ProchainDeploiement projet={nom} onPrepare={setOrdre} /> : null}
          {v.agent_a_jour && v.procedures.length === 0 ? (
            <section className="pn">
              <header className="pn-t">
                <b>Aucune procédure déclarée</b>
              </header>
              <div className="pn-c">
                <p className="gc-p">
                  Déclarez une suite d&apos;actions dans la section <span className="mono">procedures</span> du kantama.yaml du serveur (identifiant, libellé, étapes et leurs
                  paramètres fixés). L&apos;agent l&apos;annonce ici avec son empreinte.
                </p>
              </div>
            </section>
          ) : null}
          {v.procedures.length ? (
            <div className="gb-g3">
              <div className="gb-col">
                <section className="pn gb-pl">
                  <header className="pn-t">
                    <b>Déclarées dans kantama.yaml</b>
                    <span className="pn-d">{v.procedures.length} procédure{v.procedures.length > 1 ? "s" : ""}</span>
                  </header>
                  <div className="pn-c">
                    <table className="tb gb-act">
                      <thead>
                        <tr>
                          <th>Procédure</th>
                          <th>Étapes</th>
                          <th>Signatures</th>
                          <th>Environnements</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {v.procedures.map((x) => (
                          <tr key={x.id} className={detail?.id === x.id ? "ac-sel" : undefined} onClick={() => setChoisie(x.id)} data-procedure={x.id}>
                            <td>
                              <b className="gb-an">{x.label}</b>
                              <span className="mono t4 gb-ai">{x.id}</span>
                            </td>
                            <td className="mono">{x.etapes.length}</td>
                            <td>
                              <Signatures niveau={Object.values(x.niveaux).includes("double") ? "double" : "single"} />
                            </td>
                            <td className="t3">{x.environnements.join(", ") || "aucun"}</td>
                            <td>
                              <button
                                type="button"
                                className="bt sec"
                                disabled={!agentPret || !v.droit || x.environnements.length === 0 || x.etapes.some((e) => !e.connue)}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setPrep(x);
                                }}
                              >
                                Préparer
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
                <section className="pn gb-pl">
                  <header className="pn-t">
                    <b>Dernières exécutions</b>
                    <span className="pn-d">résultat signé par l&apos;agent, étape par étape</span>
                  </header>
                  <div className="pn-c">
                    {v.recents.length ? (
                      <table className="tb pc-rc">
                        <tbody>
                          {v.recents.map((o) => {
                            const steps = o.resultat?.steps ?? [];
                            return (
                              <tr key={o.id} onClick={() => ouvrirOrdre(o.id)} data-recent={o.id}>
                                <td>
                                  <b>{v.procedures.find((x) => x.id === o.procedure)?.label ?? o.procedure}</b>
                                  <span className="t4"> · {o.env}</span>
                                </td>
                                <td className="t3">{o.planifie ? `planifiée ${date(o.planifie.a)}` : ilYA(o.cree_le)}</td>
                                <td>
                                  {steps.length ? (
                                    <span className="pc-pts" aria-label={steps.map((s) => `étape ${s.step} ${STATUTS_ETAPE[s.status] ?? s.status}`).join(", ")}>
                                      {steps.map((s) => (
                                        <i key={s.step} className={`pc-pt ${s.status}`} title={`${s.step}. ${s.action} · ${STATUTS_ETAPE[s.status] ?? s.status}`} />
                                      ))}
                                    </span>
                                  ) : null}
                                </td>
                                <td className={o.statut === "failed" || o.statut === "refused" ? "ac-ko" : "t3"}>{LIBELLES_STATUT[o.statut] ?? o.statut}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    ) : (
                      <p className="t3 pc-vide">Aucune procédure préparée dans ce projet.</p>
                    )}
                  </div>
                </section>
              </div>
              {detail ? (
                <section className="pn gb-pl" data-detail={detail.id}>
                  <header className="pn-t">
                    <b>{detail.label}</b>
                    <span className="pn-d mono" title={`empreinte de la procédure : ${detail.sha256}`}>
                      {detail.sha256.slice(0, 12)}…
                    </span>
                  </header>
                  <div className="pn-c">
                    {detail.description ? <p className="gc-p">{detail.description}</p> : null}
                    <Etapes p={detail} />
                    <p className="gb-nt">
                      <Icone nom="info" />
                      L&apos;ordre signé porte ces étapes exactes et l&apos;empreinte de la procédure : l&apos;agent refuse une étape ajoutée, retirée ou déplacée, et
                      s&apos;arrête à la première en échec. Chaque étape reste soumise à la politique de l&apos;agent.
                    </p>
                    {!detail.planifiable ? (
                      <p className="t4">Une de ses étapes ne se planifie pas (irréversible) : elle se signe au moment de l&apos;exécuter.</p>
                    ) : null}
                  </div>
                </section>
              ) : null}
            </div>
          ) : null}
        </>
      )}
      {prep && v ? (
        <Preparer
          projet={nom}
          p={prep}
          v={v}
          onFermer={() => setPrep(null)}
          onPrepare={(o) => {
            setPrep(null);
            setOrdre(o);
          }}
        />
      ) : null}
      {ordre ? (
        <TiroirOrdre
          ordre={ordre}
          onFermer={() => {
            setOrdre(null);
            recharger();
          }}
        />
      ) : null}
    </>
  );
}
