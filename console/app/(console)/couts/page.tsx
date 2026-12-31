"use client";
// Lot 6 : coûts de tout l'espace, par projet, plateforme et mois (lecture ; la saisie se fait par projet).
// Lot M : budgets mensuels (une devise chacun), seuils, projection, anomalies, rapport du mois.

import Link from "next/link";
import { Fragment, useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { PanneauAttente } from "@/components/planche";
import { api, type CoutsVue } from "@/lib/api";
import { useFlux } from "@/lib/flux";
import { Budgets } from "./Budgets";
import { NotesCouts, TableauCouts } from "./Couts";
import "../plateformes.css";

export default function CoutsEspace() {
  const [v, setV] = useState<CoutsVue | null>(null);
  const [mois, setMois] = useState(6);
  const [erreur, setErreur] = useState<string | null>(null);
  const [budgetsPret, setBudgetsPret] = useState(false);
  const surBudgets = useCallback(() => setBudgetsPret(true), []);

  const charger = useCallback(async () => {
    try {
      setV(await api.get<CoutsVue>(`/v1/couts?mois=${mois}`));
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Coûts illisibles.");
    }
  }, [mois]);

  useEffect(() => {
    charger();
  }, [charger]);
  useFlux((e) => {
    if (e.type.startsWith("cout.") || e.type.startsWith("agent.")) charger();
  });

  return (
    <>
      <div className="tt">
        <div>
          <h1>Coûts</h1>
          <p>par projet, plateforme et mois · chaque chiffre avec sa source · aucun chiffre estimé ni converti</p>
        </div>
        <span className="seg" role="radiogroup" aria-label="Période">
          {[3, 6, 12].map((n) => (
            <button key={n} type="button" role="radio" aria-checked={n === mois} className={n === mois ? "on" : ""} onClick={() => setMois(n)}>
              {n} mois
            </button>
          ))}
        </span>
      </div>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      <Budgets onPret={surBudgets} />
      {/* Les coûts (sous les budgets) sont neufs chaque fois que les budgets ou les coûts arrivent : ils ne sont jamais
          repoussés par le panneau des budgets qui prend sa hauteur au-dessus d'eux. */}
      <Fragment key={`${budgetsPret ? "b" : "-"}${v ? "c" : "-"}`}>
      {!v || !budgetsPret ? (
        <PanneauAttente titre="Tous les projets" cls="cu-pn" lignes={6} />
      ) : (
        <section className="pn cu-pn">
          <header className="pn-t">
            <b>Tous les projets</b>
            <span className="pn-d">{v.projets.length} projet{v.projets.length > 1 ? "s" : ""}</span>
          </header>
          <div className="pn-c">
            {v.lignes.length === 0 ? (
              <p className="gc-p">
                Aucun coût connu : déclarez un connecteur avec <span className="mono">costs</span> dans kantama.yaml (Vercel, GitHub), ou saisissez un coût mensuel fixe
                depuis la page Coûts d&apos;un projet.
              </p>
            ) : (
              <TableauCouts v={v} parProjet />
            )}
            <NotesCouts v={v} />
            {v.projets.length ? (
              <div className="cu-notes">
                <p className="gb-nt">
                  <Icone nom="plus" />
                  <span>
                    Saisir un coût :{" "}
                    {v.projets.map((p, i) => (
                      <span key={p}>
                        {i ? " · " : ""}
                        <Link href={`/projets/${encodeURIComponent(p)}/couts`}>{p}</Link>
                      </span>
                    ))}
                  </span>
                </p>
              </div>
            ) : null}
          </div>
        </section>
      )}
      </Fragment>
    </>
  );
}
