"use client";
// Lot M : budgets de coûts, dans l'écran Coûts. Un budget est mensuel et tient dans UNE devise : seuls les coûts de sa
// devise y comptent, les autres sont montrés à part, jamais convertis. Seuils réglables (50, 80, 100 % par défaut) →
// alertes ; projection de fin de mois linéaire sur les relevés réels, avec sa méthode. Un budget n'ordonne rien et ne
// bloque rien : les économies proposées sont des ordres à PRÉPARER puis signer (tiroir habituel).

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { PanneauAttente } from "@/components/planche";
import { NOMS_PLATEFORMES } from "@/components/Plateforme";
import { TiroirOrdre } from "@/components/TiroirOrdre";
import { api, ErreurApi, type OrdreVue } from "@/lib/api";
import { type BudgetsVue, type BudgetVue, largeur, lireSeuils, niveau, pct, phraseProjection, portee } from "@/lib/budgets";
import { useFlux } from "@/lib/flux";
import { date } from "@/lib/ordre";
import { libelleMois, montant } from "./Couts";

type Saisie = { id: string | null; libelle: string; projet: string; plateforme: string; montant: string; devise: string; seuils: string; panne: boolean };

/** Jauge sobre : remplissage au pourcentage consommé (borné à 100 %), repères aux seuils, couleur au plus haut seuil franchi. */
export function Jauge({ p, seuils, titre }: { p: string | null; seuils: number[]; titre?: string }) {
  return (
    <span className={`bu-j ${niveau(p, seuils)}`} role="img" aria-label={titre ?? `${pct(p)} du budget`} data-jauge={p ?? ""}>
      <i style={{ width: largeur(p) }} />
      {seuils
        .filter((s) => s < 100)
        .map((s) => (
          <b key={s} style={{ left: `${s}%` }} />
        ))}
    </span>
  );
}

function Projection({ b }: { b: BudgetVue }) {
  const p = b.etat.projection;
  const [ouvert, setOuvert] = useState(false);
  if (!p.disponible) return <span className="t4" data-projection="indisponible">Projection indisponible : {p.raison}.</span>;
  if (p.mois_termine) return <span className="t3">Mois terminé : montant constaté.</span>;
  return (
    <span className="bu-pr" data-projection={p.montant}>
      <span className={p.depasse ? "ambre" : "t2"}>
        Projection : {montant(p.montant, b.devise)} en fin de mois ({pct(p.pct)})
      </span>
      <button type="button" className="bt disc" onClick={() => setOuvert((x) => !x)} aria-expanded={ouvert}>
        Méthode
      </button>
      {ouvert ? (
        <span className="bu-me">
          <span>{p.methode}</span>
          {p.fixes && Number(p.fixes) > 0 ? <span className="mono">Coûts fixes saisis : {p.fixes} {b.devise}</span> : null}
          {p.lignes.map((l) => (
            <span key={`${l.projet}/${l.libelle}`} className="mono">
              {phraseProjection(l, b.devise)} (relevé du {date(l.releve_le)})
            </span>
          ))}
        </span>
      ) : null}
    </span>
  );
}

function Historique({ b }: { b: BudgetVue }) {
  return (
    <table className="tb bu-hi">
      <thead>
        <tr>
          {b.historique.map((h) => (
            <th key={h.mois} className="num">
              {libelleMois(h.mois)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        <tr>
          {b.historique.map((h) => (
            <td key={h.mois} className="num" title={h.montant ? `budget ${h.montant} ${b.devise}` : "pas de budget ce mois-là"}>
              <span className="mono">{Number(h.consomme) ? montant(h.consomme, b.devise) : "—"}</span>
              {h.pct ? <Jauge p={h.pct} seuils={b.seuils} titre={`${pct(h.pct)} du budget de ${libelleMois(h.mois)}`} /> : <span className="bu-sans">sans budget</span>}
            </td>
          ))}
        </tr>
      </tbody>
    </table>
  );
}

/** `onPret` : appelé une fois les budgets lus (ou illisibles) ; la page Coûts y règle le chargement de la suite. */
export function Budgets({ onPret }: { onPret?: () => void } = {}) {
  const [v, setV] = useState<BudgetsVue | null>(null);
  const [mois, setMois] = useState<string | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [saisie, setSaisie] = useState<Saisie | null>(null);
  const [erreurChamp, setErreurChamp] = useState<{ champ?: string; message: string } | null>(null);
  const [envoi, setEnvoi] = useState(false);
  const [ordre, setOrdre] = useState<OrdreVue | null>(null);
  const [reglages, setReglages] = useState<{ anomalie_facteur: string; anomalie_jours: string } | null>(null);

  const charger = useCallback(async () => {
    try {
      setV(await api.get<BudgetsVue>(`/v1/budgets${mois ? `?mois=${mois}` : ""}`));
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Budgets illisibles.");
    }
  }, [mois]);
  useEffect(() => {
    charger();
  }, [charger]);
  useFlux((e) => {
    if (e.type.startsWith("cout.") || e.type.startsWith("budget.") || e.type.startsWith("agent.") || e.type.startsWith("alerte.")) charger();
  });
  useEffect(() => {
    // Lien depuis une alerte (#budget-…) : amener le budget à l'écran une fois chargé.
    if (v && typeof window !== "undefined" && window.location.hash.startsWith("#budget-")) document.querySelector(window.location.hash)?.scrollIntoView({ block: "center" });
  }, [v]);

  const pretB = v !== null || erreur !== null;
  useEffect(() => {
    if (pretB) onPret?.();
  }, [pretB, onPret]);
  // En lecture : le panneau à sa place (la liste des coûts, en dessous, n'est plus repoussée à son arrivée).
  if (!v) return erreur ? <p className="k-err" role="alert"><Icone nom="alert-triangle" />{erreur}</p> : <PanneauAttente titre="Budgets" cls="cu-pn bu" droite="mensuels, une devise chacun · alertes aux seuils · rien n'est bloqué" lignes={3} />;
  const ecrire = v.droit && v.gestionnaire && !v.lecture_seule;
  const courant = v.mois === v.mois_courant;
  const noms = NOMS_PLATEFORMES;

  const nouvelle = (): Saisie => ({ id: null, libelle: "", projet: "", plateforme: "", montant: "", devise: v.devises[0] ?? "", seuils: v.seuils_defaut.join(", "), panne: false });
  const modifier = (b: BudgetVue): Saisie => ({
    id: b.id, libelle: b.libelle, projet: b.projet ?? "", plateforme: b.plateforme ?? "", montant: b.montant, devise: b.devise, seuils: b.seuils.join(", "), panne: b.panne_au_depassement,
  });
  const champ = <K extends keyof Saisie>(k: K, val: Saisie[K]) => (setSaisie((x) => (x ? { ...x, [k]: val } : x)), setErreurChamp(null));
  const err = (k: string) => (erreurChamp?.champ === k ? erreurChamp.message : null);

  async function enregistrer() {
    if (!saisie) return;
    const seuils = lireSeuils(saisie.seuils);
    if (!seuils) return setErreurChamp({ champ: "seuils", message: "1 à 5 seuils distincts, de 1 à 200 %" });
    setEnvoi(true);
    try {
      const corps = {
        libelle: saisie.libelle, projet: saisie.projet || null, plateforme: saisie.plateforme || null, montant: saisie.montant.trim(),
        devise: saisie.devise.trim().toUpperCase(), seuils, panne_au_depassement: saisie.panne,
      };
      const r = saisie.id ? await api.put<BudgetsVue>(`/v1/budgets/${encodeURIComponent(saisie.id)}`, corps) : await api.post<BudgetsVue>("/v1/budgets", corps);
      setSaisie(null);
      setMois(null);
      setV(r);
    } catch (e) {
      setErreurChamp(e instanceof ErreurApi ? { champ: e.champ, message: e.message } : { message: "Enregistrement impossible." });
    } finally {
      setEnvoi(false);
    }
  }

  async function retirer(b: BudgetVue) {
    try {
      setV(await api.delete<BudgetsVue>(`/v1/budgets/${encodeURIComponent(b.id)}`));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Retrait impossible.");
    }
  }

  async function preparer(s: BudgetVue["suggestions"][number]) {
    try {
      setOrdre(await api.post<OrdreVue>("/v1/ordres/preparation", { projet: s.projet, env: s.env, action: s.action, params: s.params }));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Préparation impossible.");
    }
  }

  async function regler() {
    if (!reglages) return;
    try {
      await api.put("/v1/budgets/reglages", { anomalie_facteur: reglages.anomalie_facteur, anomalie_jours: Number(reglages.anomalie_jours) });
      setReglages(null);
      charger();
    } catch (e) {
      setErreurChamp(e instanceof ErreurApi ? { champ: e.champ, message: e.message } : { message: "Réglage impossible." });
    }
  }

  const rapport = `/v1/budgets/rapport?mois=${v.mois}`;
  return (
    <section className="pn cu-pn bu" id="budgets">
      <header className="pn-t">
        <b>Budgets</b>
        <span className="pn-d">mensuels, une devise chacun · alertes aux seuils · rien n&apos;est bloqué</span>
        <span className="bu-at">
          <select aria-label="Mois" value={v.mois} onChange={(e) => setMois(e.target.value === v.mois_courant ? null : e.target.value)}>
            {v.mois_disponibles.map((m) => (
              <option key={m} value={m}>
                {libelleMois(m)}
                {m === v.mois_courant ? " · en cours" : ""}
              </option>
            ))}
          </select>
          <a className="bt disc" href={`/v1/budgets/rapport.csv?mois=${v.mois}`} data-rapport-csv>
            <Icone nom="download" />
            CSV
          </a>
          <a className="bt disc" href={`${rapport}&format=html`} target="_blank" rel="noreferrer" data-rapport-imprimable>
            <Icone nom="printer" />
            Rapport du mois
          </a>
          {ecrire && !saisie ? (
            <button type="button" className="bt sec" onClick={() => (setSaisie(nouvelle()), setErreurChamp(null))}>
              <Icone nom="plus" />
              Nouveau budget
            </button>
          ) : null}
        </span>
      </header>
      <div className="pn-c">
        {erreur ? (
          <p className="k-err" role="alert">
            <Icone nom="alert-triangle" />
            {erreur}
          </p>
        ) : null}
        {!v.droit ? (
          <p className="gb-nt bu-nt" data-budgets-formule>
            <Icone nom="info" />
            <span>
              Les budgets de coûts viennent avec Équipe (formule actuelle : {v.formule}). Vos coûts restent lisibles ci-dessous, et le rapport du mois aussi.
              {v.budgets.length ? " Les budgets existants continuent d'avertir ; ils se retirent, ils ne se modifient plus." : ""}{" "}
              <Link href="/formule">Voir les formules</Link>
            </span>
          </p>
        ) : null}

        {saisie ? (
          <form className="cu-form bu-form" onSubmit={(e) => (e.preventDefault(), enregistrer())} data-budget-formulaire>
            <div className="ch">
              <label htmlFor="bu-li">Libellé</label>
              <div className={`in-f${err("libelle") ? " err" : ""}`}>
                <input id="bu-li" value={saisie.libelle} onChange={(e) => champ("libelle", e.target.value)} placeholder="Boutique · mensuel" maxLength={80} autoFocus />
              </div>
              <small className={err("libelle") ? "err" : undefined}>{err("libelle") ?? " "}</small>
            </div>
            <div className="ch">
              <label htmlFor="bu-pj">Projet</label>
              <div className={`in-f${err("projet") ? " err" : ""}`}>
                <select id="bu-pj" value={saisie.projet} onChange={(e) => champ("projet", e.target.value)}>
                  <option value="">Tout l&apos;espace</option>
                  {v.projets.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </div>
              <small className={err("projet") ? "err" : undefined}>{err("projet") ?? " "}</small>
            </div>
            <div className="ch">
              <label htmlFor="bu-pf">Plateforme</label>
              <div className={`in-f${err("plateforme") ? " err" : ""}`}>
                <select id="bu-pf" value={saisie.plateforme} onChange={(e) => champ("plateforme", e.target.value)}>
                  <option value="">Toutes</option>
                  {v.plateformes.map((p) => (
                    <option key={p} value={p}>
                      {noms[p] ?? p}
                    </option>
                  ))}
                </select>
              </div>
              <small className={err("plateforme") ? "err" : undefined}>{err("plateforme") ?? " "}</small>
            </div>
            <div className="ch">
              <label htmlFor="bu-mt">Par mois</label>
              <div className={`in-f mono${err("montant") ? " err" : ""}`}>
                <input id="bu-mt" value={saisie.montant} onChange={(e) => champ("montant", e.target.value)} placeholder="500" inputMode="decimal" />
              </div>
              <small className={err("montant") ? "err" : undefined}>{err("montant") ?? " "}</small>
            </div>
            <div className="ch">
              <label htmlFor="bu-dv">Devise</label>
              <div className={`in-f mono${err("devise") ? " err" : ""}`}>
                <input id="bu-dv" value={saisie.devise} onChange={(e) => champ("devise", e.target.value.toUpperCase())} placeholder="USD" maxLength={3} list="bu-devises" />
                <datalist id="bu-devises">
                  {v.devises.map((d) => (
                    <option key={d} value={d} />
                  ))}
                </datalist>
              </div>
              <small className={err("devise") ? "err" : undefined}>{err("devise") ?? "celle des coûts à compter"}</small>
            </div>
            <div className="ch">
              <label htmlFor="bu-se">Seuils (%)</label>
              <div className={`in-f mono${err("seuils") ? " err" : ""}`}>
                <input id="bu-se" value={saisie.seuils} onChange={(e) => champ("seuils", e.target.value)} placeholder="50, 80, 100" />
              </div>
              <small className={err("seuils") ? "err" : undefined}>{err("seuils") ?? " "}</small>
            </div>
            <label className="bu-ck">
              <input type="checkbox" checked={saisie.panne} onChange={(e) => champ("panne", e.target.checked)} />
              <span>Au dépassement, gravité « panne » : SMS aux membres qui l&apos;ont choisi (sinon : alerte et notification seulement)</span>
            </label>
            <div className="cu-bt">
              <button type="button" className="bt disc" onClick={() => (setSaisie(null), setErreurChamp(null))}>
                Annuler
              </button>
              <button type="submit" className="bt sec" disabled={envoi}>
                {envoi ? "Enregistrement…" : saisie.id ? "Enregistrer" : "Créer le budget"}
              </button>
            </div>
            {erreurChamp && !erreurChamp.champ ? (
              <p className="k-err" role="alert">
                <Icone nom="alert-triangle" />
                {erreurChamp.message}
              </p>
            ) : null}
            <p className="gb-nt bu-nt">
              <span>
                Aucune conversion : un budget en USD ne compte que les coûts en USD ; ceux d&apos;une autre devise sont montrés à part. Pour suivre deux devises, créez un budget par
                devise et par périmètre.
              </span>
            </p>
          </form>
        ) : null}

        {v.budgets.length === 0 && !saisie ? (
          <p className="gc-p">
            Aucun budget. {ecrire ? "Un budget mensuel par projet, par plateforme ou pour tout l'espace, dans la devise de ses coûts." : ""}
          </p>
        ) : null}

        {v.budgets.map((b) => (
          <article key={b.id} className={`bu-b ${niveau(b.etat.pct, b.seuils)}`} id={`budget-${b.id}`} data-budget={b.libelle} data-franchis={b.etat.franchis.join(",")}>
            <div className="bu-l1">
              <b>{b.libelle}</b>
              <span className="t3">{portee(b, noms)}</span>
              <span className="bu-ch mono" data-consomme={b.etat.consomme}>
                {montant(b.etat.consomme, b.devise)} / {montant(b.etat.montant, b.devise)}
              </span>
              <span className={`mono ${niveau(b.etat.pct, b.seuils) === "depasse" ? "rouge" : niveau(b.etat.pct, b.seuils) === "seuil" ? "ambre" : "t2"}`}>{pct(b.etat.pct)}</span>
              {ecrire ? (
                <span className="bu-ac">
                  <button type="button" className="bt disc" onClick={() => (setSaisie(modifier(b)), setErreurChamp(null))} aria-label={`Modifier ${b.libelle}`}>
                    <Icone nom="pencil" />
                  </button>
                  <button type="button" className="bt disc" onClick={() => retirer(b)} aria-label={`Retirer ${b.libelle}`}>
                    <Icone nom="trash-2" />
                  </button>
                </span>
              ) : v.gestionnaire && !v.lecture_seule ? (
                <span className="bu-ac">
                  <button type="button" className="bt disc" onClick={() => retirer(b)} aria-label={`Retirer ${b.libelle}`} title="Budget figé par la formule : il se retire seulement">
                    <Icone nom="trash-2" />
                  </button>
                </span>
              ) : null}
            </div>
            <Jauge p={b.etat.pct} seuils={b.seuils} />
            <div className="bu-l2">
              <span className="t3">
                Seuils {b.seuils.map((s) => `${s} %`).join(" · ")}
                {b.etat.franchis.length ? ` · franchis : ${b.etat.franchis.map((s) => `${s} %`).join(", ")}` : " · aucun franchi"}
                {b.panne_au_depassement ? " · panne au dépassement" : ""}
              </span>
              {courant ? <Projection b={b} /> : null}
            </div>
            {b.etat.hors_devise.length ? (
              <p className="bu-hd" data-hors-devise>
                Non compté (autre devise, jamais converti) : {b.etat.hors_devise.map((h) => montant(h.montant, h.devise)).join(" · ")}
              </p>
            ) : null}
            {b.suggestions.length ? (
              <div className="bu-su">
                <span className="lb">Économies possibles, à signer</span>
                {b.suggestions.map((s) => (
                  <div key={`${s.action}/${JSON.stringify(s.params)}/${s.projet}`} className="bu-sl">
                    <Icone nom={s.genre === "pause" ? "pause" : "eye-off"} />
                    <span>{s.libelle}</span>
                    <button type="button" className="bt sec-bleu" onClick={() => preparer(s)} data-suggestion={s.action}>
                      Préparer
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
            <Historique b={b} />
          </article>
        ))}

        {v.droit ? (
          <div className="cu-notes" data-anomalies>
            {v.anomalies.map((a) => (
              <p key={a.id} className="gb-nt" data-anomalie={a.id}>
                <Icone nom="activity" />
                <span>
                  <b>{a.titre}</b> · {a.detail}
                  {a.etat === "resolue" ? " (résolue)" : ""}
                </span>
              </p>
            ))}
            <p className="gb-nt">
              <Icone nom="activity" />
              <span>
                Anomalie : un coût lu par API qui monte d&apos;au moins ×{v.reglages.anomalie_facteur} en un jour par rapport à la moyenne des {v.reglages.anomalie_jours} jours
                précédents (relevés réels, aucune estimation).{" "}
                {ecrire && !reglages ? (
                  <button type="button" className="bt disc" onClick={() => setReglages({ anomalie_facteur: v.reglages.anomalie_facteur, anomalie_jours: String(v.reglages.anomalie_jours) })}>
                    Régler
                  </button>
                ) : null}
              </span>
            </p>
            {reglages ? (
              <form className="bu-rg" onSubmit={(e) => (e.preventDefault(), regler())}>
                <label>
                  Facteur ×
                  <input className="k-f mono" value={reglages.anomalie_facteur} onChange={(e) => setReglages({ ...reglages, anomalie_facteur: e.target.value })} size={4} />
                </label>
                <label>
                  Jours comparés
                  <input className="k-f mono" value={reglages.anomalie_jours} onChange={(e) => setReglages({ ...reglages, anomalie_jours: e.target.value })} size={3} inputMode="numeric" />
                </label>
                <button type="button" className="bt disc" onClick={() => setReglages(null)}>
                  Annuler
                </button>
                <button type="submit" className="bt sec">
                  Enregistrer
                </button>
                {erreurChamp?.champ?.startsWith("anomalie") ? <small className="err">{erreurChamp.message}</small> : null}
              </form>
            ) : null}
          </div>
        ) : null}
      </div>
      {ordre ? (
        <TiroirOrdre
          ordre={ordre}
          onChange={setOrdre}
          onFermer={() => {
            setOrdre(null);
            setTimeout(charger, 800);
          }}
        />
      ) : null}
    </section>
  );
}
