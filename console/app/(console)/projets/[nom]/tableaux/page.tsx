"use client";
// Lot N11 : tableaux enregistrés du projet. Un tableau regroupe des panneaux ; chaque panneau trace des séries que le central
// garde DÉJÀ (ressources de l'hôte, requêtes PromQL déclarées, latence des sondes). Rien de nouveau n'est lu sur le serveur.

import { useParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Graphe, Panneau, PanneauVide, useMinuterie } from "@/components/projet/Graphes";
import { useSousMenu } from "@/components/projet/SousMenu";
import { api, ErreurApi } from "@/lib/api";
import { reperes } from "@/lib/observation";
import {
  aCorriger, aDesValeurs, cleSerie, type DonneesTableau, libelleFenetre, type PanneauTableau, PANNEAUX_MAX, SERIES_MAX, type Tableau, uniteCommune, type VueTableaux,
} from "@/lib/tableaux";
import "../../../plateformes.css";
import "../projet.css";

type Brouillon = { id: string | null; nom: string; fenetre: number; panneaux: PanneauTableau[] };

function Editeur({ b, v, onChange, onEnregistrer, onAnnuler, onRetirer, envoi }: {
  b: Brouillon; v: VueTableaux; onChange: (b: Brouillon) => void; onEnregistrer: () => void; onAnnuler: () => void; onRetirer: () => void; envoi: boolean;
}) {
  const probleme = aCorriger(b.nom, b.panneaux, v.series);
  const changer = (i: number, p: PanneauTableau) => onChange({ ...b, panneaux: b.panneaux.map((x, k) => (k === i ? p : x)) });
  return (
    <section className="pn cu-pn" data-editeur>
      <header className="pn-t">
        <b>{b.id ? "Modifier le tableau" : "Nouveau tableau"}</b>
        <span className="pn-d">séries gardées par le central sur 8 jours · {PANNEAUX_MAX} panneaux, {SERIES_MAX} séries par panneau</span>
      </header>
      <div className="pn-c k-tab-ed">
        <div className="k-tab-l">
          <div className="ch">
            <label htmlFor="tab-nom">Nom</label>
            <div className="in-f">
              <input id="tab-nom" value={b.nom} maxLength={80} onChange={(e) => onChange({ ...b, nom: e.target.value })} />
            </div>
          </div>
          <div className="ch">
            <label htmlFor="tab-fen">Fenêtre</label>
            <div className="in-f">
              <select id="tab-fen" value={b.fenetre} onChange={(e) => onChange({ ...b, fenetre: Number(e.target.value) })}>
                {v.fenetres.map((f) => (
                  <option key={f} value={f}>
                    {libelleFenetre(f)}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>
        {b.panneaux.map((p, i) => (
          <div className="k-tab-p" key={i} data-panneau-ed={i}>
            <div className="ch">
              <label htmlFor={`tab-p${i}`}>Panneau {i + 1}</label>
              <div className="in-f">
                <input id={`tab-p${i}`} aria-label={`Titre du panneau ${i + 1}`} value={p.titre} maxLength={80} onChange={(e) => changer(i, { ...p, titre: e.target.value })} />
              </div>
            </div>
            {p.series.map((s, j) => (
              <div className="ch" key={j}>
                <label htmlFor={`tab-p${i}-s${j}`}>Série {j + 1}</label>
                <div className="in-f">
                  <select id={`tab-p${i}-s${j}`} aria-label={`Série ${j + 1} du panneau ${i + 1}`} value={cleSerie(s)}
                    onChange={(e) => {
                      const [cle, ...reste] = e.target.value.split("|");
                      changer(i, { ...p, series: p.series.map((x, k) => (k === j ? { cle, etiquette: reste.join("|") } : x)) });
                    }}>
                    {v.series.map((d) => (
                      <option key={cleSerie(d)} value={cleSerie(d)}>
                        {d.libelle}
                        {d.unite ? ` (${d.unite})` : ""}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            ))}
            <div className="k-tab-bts">
              {p.series.length < SERIES_MAX && v.series.length ? (
                <button type="button" className="bt disc" onClick={() => changer(i, { ...p, series: [...p.series, { cle: v.series[0].cle, etiquette: v.series[0].etiquette }] })}>
                  Ajouter une série
                </button>
              ) : null}
              <button type="button" className="bt disc" onClick={() => onChange({ ...b, panneaux: b.panneaux.filter((_, k) => k !== i) })}>
                Retirer le panneau
              </button>
            </div>
          </div>
        ))}
        <div className="k-tab-bts">
          {b.panneaux.length < PANNEAUX_MAX && v.series.length ? (
            <button type="button" className="bt sec"
              onClick={() => onChange({ ...b, panneaux: [...b.panneaux, { titre: v.series[0].libelle, series: [{ cle: v.series[0].cle, etiquette: v.series[0].etiquette }] }] })}>
              <Icone nom="plus" />
              Ajouter un panneau
            </button>
          ) : null}
          <button type="button" className="bt sec" disabled={envoi || !!probleme} title={probleme || undefined} onClick={onEnregistrer}>
            {envoi ? "Enregistrement…" : "Enregistrer"}
          </button>
          <button type="button" className="bt sec" onClick={onAnnuler}>
            Annuler
          </button>
          {b.id ? (
            <button type="button" className="bt disc" onClick={onRetirer}>
              Retirer le tableau
            </button>
          ) : null}
        </div>
        {probleme && b.panneaux.length ? <p className="gc-p t4">{probleme}</p> : null}
        {!v.series.length ? <p className="gc-p t4">Le central ne garde encore aucune série pour ce projet : l&apos;agent doit envoyer ses relevés.</p> : null}
      </div>
    </section>
  );
}

function Tableaux() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const base = `/v1/projets/${encodeURIComponent(nom)}/tableaux`;
  const [v, setV] = useState<VueTableaux | null>(null);
  const [choix, setChoix] = useState<string | null>(null);
  const [d, setD] = useState<DonneesTableau | null>(null);
  const [b, setB] = useState<Brouillon | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [envoi, setEnvoi] = useState(false);
  const tic = useMinuterie(30);
  const charger = useCallback(async () => {
    try {
      const x = await api.get<VueTableaux>(base);
      setV(x);
      setChoix((c) => (c && x.tableaux.some((t) => t.id === c) ? c : (x.tableaux[0]?.id ?? null)));
    } catch (e) {
      setErreur(e instanceof ErreurApi && e.statut === 404 ? "Projet inconnu." : e instanceof Error ? e.message : "Lecture impossible.");
    }
  }, [base]);
  useEffect(() => {
    charger();
  }, [charger]);
  const t = v?.tableaux.find((x) => x.id === choix) ?? null;
  useEffect(() => {
    if (!t) return setD(null);
    api.get<DonneesTableau>(`${base}/${t.id}/donnees`).then(setD, () => setD(null));
  }, [base, t, tic]);
  useSousMenu("tableaux", [{ groupe: "Tableaux", items: (v?.tableaux ?? []).map((x) => ({ nom: x.nom, href: `#tableau-${x.id}`, etat: "ok" as const })) }]);

  const enregistrer = async () => {
    if (!b) return;
    setEnvoi(true);
    setErreur(null);
    try {
      const corps = { nom: b.nom, fenetre: b.fenetre, panneaux: b.panneaux };
      const x = b.id ? await api.put<Tableau>(`${base}/${b.id}`, corps) : await api.post<Tableau>(base, corps);
      setB(null);
      setChoix(x.id);
      await charger();
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Enregistrement impossible.");
    } finally {
      setEnvoi(false);
    }
  };
  const retirer = async () => {
    if (!b?.id) return;
    setEnvoi(true);
    try {
      await api.delete(`${base}/${b.id}`);
      setB(null);
      await charger();
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Retrait impossible.");
    } finally {
      setEnvoi(false);
    }
  };
  const plein = v !== null && v.limite !== null && v.usage >= v.limite;
  const xs = d ? reperes(d.debut, d.fin) : [];

  return (
    <>
      <div className="tt">
        <div>
          <h1>Tableaux</h1>
          <p>
            <i className={`d ${v?.tableaux.length ? "ok" : ""}`} />
            {v
              ? `${v.tableaux.length} tableau${v.tableaux.length > 1 ? "x" : ""} pour ce projet · ${v.limite === null ? "sans limite" : `${v.usage} sur ${v.limite} dans l'espace`} · séries déjà gardées par le central`
              : "Chargement…"}
          </p>
        </div>
        {v && !b ? (
          <span className="tp k-tp">
            <span className="tp-g">
              {v.tableaux.map((x) => (
                <button key={x.id} type="button" className="tp-l" aria-pressed={x.id === choix} onClick={() => setChoix(x.id)}>
                  {x.nom}
                </button>
              ))}
            </span>
            {t ? (
              <button type="button" className="bt sec" onClick={() => setB({ id: t.id, nom: t.nom, fenetre: t.fenetre, panneaux: t.panneaux })}>
                <Icone nom="pen-line" />
                Modifier
              </button>
            ) : null}
            <button type="button" className="bt sec" disabled={plein} title={plein ? "Limite de la formule atteinte : modifiez un tableau existant, ou passez à Équipe" : undefined}
              onClick={() => setB({ id: null, nom: "", fenetre: 21600, panneaux: [] })}>
              <Icone nom="plus" />
              Nouveau tableau
            </button>
          </span>
        ) : null}
      </div>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {b && v ? <Editeur b={b} v={v} onChange={setB} onEnregistrer={enregistrer} onAnnuler={() => setB(null)} onRetirer={retirer} envoi={envoi} /> : null}
      {!b && v && !v.tableaux.length ? (
        <p className="gc-p">
          Aucun tableau. Un tableau regroupe les courbes que vous regardez ensemble : processeur et disque du serveur, une requête PromQL déclarée, la latence
          d&apos;une sonde. {plein ? "La limite de votre formule est atteinte." : ""}
        </p>
      ) : null}
      {!b && t ? (
        <div className="g3 k-tab-g" id={`tableau-${t.id}`} data-tableau={t.id}>
          {(d?.panneaux ?? t.panneaux.map((p) => ({ titre: p.titre, series: [] }))).map((p, i) => (
            <Panneau key={i} titre={p.titre} unite={uniteCommune(p.series)} droite={libelleFenetre(t.fenetre)}>
              {d && aDesValeurs(p) ? (
                <Graphe xs={xs} unite={uniteCommune(p.series)} series={p.series.map((s) => ({ nom: s.libelle, valeurs: s.valeurs }))} />
              ) : (
                <PanneauVide texte={d ? "Aucune mesure gardée sur cette fenêtre." : "Chargement…"} />
              )}
            </Panneau>
          ))}
        </div>
      ) : null}
    </>
  );
}

export default function PageTableaux() {
  return (
    <Suspense>
      <Tableaux />
    </Suspense>
  );
}
