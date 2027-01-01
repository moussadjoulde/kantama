"use client";
// Facturation (lot C) dans l'écran Formule : passer à Équipe (rythme, puis carte ou mobile money), état de
// l'abonnement, avis d'impayé, historique des factures. Aucun numéro de carte ne passe par ici : le navigateur
// est envoyé sur la page du prestataire, puis revient sur /formule?paiement=… ; la console demande alors au
// central de REVÉRIFIER le paiement auprès du prestataire (le retour lui-même ne prouve rien).

import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { api, montant, type Cycle, type FacturationVue, type FactureVue, type FormuleVue, type MoyenPaiement, type PaiementVue } from "@/lib/api";
import { useFlux } from "@/lib/flux";

const jour = (t: number) => new Date(t * 1000).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" });
const RYTHMES: Record<Cycle, string> = { mois: "Mensuel", an: "Annuel" };
const MOYENS: Record<string, string> = { carte: "carte", mobile_money: "mobile money", virement: "virement" };
const ETATS_FACTURE: Record<FactureVue["etat"], { texte: string; etat: "ok" | "alerte" | "panne" | "" }> = {
  payee: { texte: "payée", etat: "ok" },
  a_regler: { texte: "à régler", etat: "alerte" },
  annulee: { texte: "annulée", etat: "" },
  brouillon: { texte: "brouillon", etat: "" },
  abandonnee: { texte: "abandonnée", etat: "" },
};
const CONTACT = "entreprise@kantama.app";

/** Ce que la console dit au retour de la page du prestataire, d'après la revérification du central. */
function messageRetour(p: PaiementVue | null, abandon: boolean): { ton: "ok" | "info" | "err"; texte: string } | null {
  if (!p) return null;
  if (p.etat === "valide") return { ton: "ok", texte: `Paiement confirmé par le prestataire (${p.montant_texte}). La facture est dans l'historique ci-dessous.` };
  if (p.etat === "echoue") return { ton: "err", texte: `Paiement refusé${p.detail ? ` : ${p.detail}` : ""}. Rien n'a changé et rien n'a été débité.` };
  if (p.etat === "en_double") return { ton: "info", texte: "Ce paiement arrive pour une facture déjà réglée : l'administration de Kantama le remboursera." };
  if (p.etat === "a_verifier") return { ton: "info", texte: "Le prestataire a confirmé un paiement qui ne correspond pas à la facture : il sera vérifié à la main." };
  if (abandon) return { ton: "info", texte: "Paiement abandonné sur la page du prestataire : rien n'a été débité, la formule n'a pas changé." };
  return { ton: "info", texte: "Paiement en cours de confirmation auprès du prestataire…" };
}

export function useFacturation() {
  const [v, setV] = useState<FacturationVue | null>(null);
  const charger = useCallback(async () => {
    try {
      setV(await api.get<FacturationVue>("/v1/facturation"));
    } catch {
      /* l'écran Formule dit déjà l'erreur de lecture */
    }
  }, []);
  useEffect(() => {
    charger();
  }, [charger]);
  useFlux((e) => {
    if (e.type.startsWith("facturation.") || e.type.startsWith("formule.")) charger();
  });
  return { v, charger };
}

/** Retour de la page du prestataire : ?paiement=…[&abandon=1]. Revérifie, puis relit tant que c'est en attente. */
export function RetourPaiement({ apres }: { apres: () => void }) {
  const [p, setP] = useState<PaiementVue | null>(null);
  const [abandon, setAbandon] = useState(false);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const id = q.get("paiement");
    if (!id) return;
    setAbandon(q.get("abandon") === "1");
    let fini = false;
    let n = 0;
    const verifier = async () => {
      try {
        const r = await api.post<PaiementVue>(`/v1/facturation/paiements/${encodeURIComponent(id)}/verification`);
        setP(r);
        if (r.etat !== "en_attente" || q.get("abandon") === "1" || ++n >= 20) {
          fini = true;
          apres();
          window.history.replaceState(null, "", "/formule");
        }
      } catch {
        fini = true;
      }
    };
    verifier();
    const minuterie = setInterval(() => (fini ? clearInterval(minuterie) : verifier()), 3000);
    return () => clearInterval(minuterie);
  }, [apres]);
  const m = messageRetour(p, abandon);
  if (!m) return null;
  return (
    <p className={m.ton === "err" ? "k-err" : "k-ok fo-retour"} role="status" data-retour-paiement={p?.etat}>
      <Icone nom={m.ton === "ok" ? "circle-check" : m.ton === "err" ? "alert-triangle" : "info"} />
      {m.texte}
    </p>
  );
}

/** Avis d'impayé (en tête de l'écran) : la facture, la fin de la grâce, et « Régler la facture ». */
export function AvisImpaye({ avis, v, onRegler, onLu, occupe }: { avis: NonNullable<FormuleVue["avis"]>; v: FacturationVue | null; onRegler: () => void; onLu: () => void; occupe: boolean }) {
  if (avis.genre === "impaye_solo") {
    return (
      <section className="pn fo-avis" role="status" data-avis="impaye_solo">
        <header className="pn-t">
          <Icone nom="receipt" />
          <b>Facture non réglée : l&apos;espace est revenu à Solo</b>
          <span className="pn-d">le {jour(avis.at)}</span>
        </header>
        <div className="pn-c">
          <p className="gc-p">
            Les {v?.grace_j ?? 7} jours de grâce sont passés. Rien n&apos;est supprimé ni bloqué : projets, agents, membres, journal et sauvegardes restent en place, et
            leurs ordres se signent et s&apos;exécutent comme avant. La facture est annulée ; seuls les ajouts au-delà des limites de Solo sont refusés.
          </p>
          <button type="button" className="bt sec" disabled={occupe} onClick={onLu}>
            <Icone nom="check" />
            J&apos;ai lu
          </button>
        </div>
      </section>
    );
  }
  const f = v?.a_regler;
  return (
    <section className="pn fo-avis fo-impaye" role="alert" data-avis="impaye">
      <header className="pn-t">
        <Icone nom="receipt" />
        <b>Facture {avis.facture} à régler</b>
        <span className="pn-d">échéance du {jour(avis.at)}</span>
      </header>
      <div className="pn-c">
        <p className="gc-p">
          {f ? `${f.total_texte} · ` : ""}L&apos;espace garde Équipe jusqu&apos;au <b>{avis.jusqua ? jour(avis.jusqua) : "—"}</b>, puis revient à Solo si la facture
          n&apos;est pas réglée. Rien ne sera supprimé, et aucun ordre n&apos;est bloqué, ni maintenant ni après.
        </p>
        <div className="gc-bts">
          <span>
            {v?.gestionnaire && f ? (
              <button type="button" className="bt bleu" disabled={occupe} onClick={onRegler}>
                <Icone nom="credit-card" />
                Régler la facture
              </button>
            ) : null}
            {f ? (
              <a className="bt sec" href={`/v1/facturation/factures/${f.id}/document`} target="_blank" rel="noopener">
                <Icone nom="external-link" />
                Voir la facture
              </a>
            ) : null}
          </span>
        </div>
        {v && !v.gestionnaire ? <p className="gc-p fo-p">Seuls le propriétaire et les membres qui signent partout peuvent régler une facture.</p> : null}
      </div>
    </section>
  );
}

/** Panneau Facturation : abonnement, prochaine échéance, historique des factures. */
export function PanneauFacturation({ v }: { v: FacturationVue }) {
  const ab = v.abonnement && v.abonnement.etat !== "termine" ? v.abonnement : null;
  const ech = v.prochaine_echeance;
  const prorata = ech?.lignes.filter((l) => l.genre === "prorata") ?? [];
  return (
    <section className="pn fo-fa" data-facturation>
      <header className="pn-t">
        <Icone nom="receipt" />
        <b>Facturation</b>
        <span className="pn-d">{ab ? (ab.etat === "impaye" ? "facture à régler" : "abonnement actif") : "aucun abonnement"}</span>
      </header>
      <div className="pn-c">
        {ab ? (
          <>
            <div className="gc-kv" data-abonnement={ab.etat}>
              <span>Abonnement Équipe</span>
              <b className="fo-v">
                {RYTHMES[ab.cycle].toLowerCase()} · {MOYENS[ab.moyen]}
                {ab.moyen === "carte" && ab.carte_enregistree ? " (gardée chez le prestataire)" : ""}
              </b>
            </div>
            <div className="gc-kv">
              <span>Période payée</span>
              <b className="fo-v">
                du {jour(ab.periode_debut)} au {jour(ab.periode_fin)}
              </b>
            </div>
            {ech && ab.etat === "actif" ? (
              <div className="gc-kv" data-prochaine>
                <span>Prochaine échéance</span>
                <b className="fo-v">
                  le {jour(ech.le)} · {ech.membres} membre{ech.membres > 1 ? "s" : ""} actif{ech.membres > 1 ? "s" : ""}
                  {prorata.length ? ` · ${prorata.length} au prorata` : ""} · {montant(ech.total, ech.devise)} aujourd&apos;hui
                </b>
              </div>
            ) : null}
            <p className="gc-p fo-p">
              Facturé d&apos;avance au nombre de membres actifs le jour de l&apos;échéance ; un membre ajouté en cours de période est compté au prorata des jours
              restants, sur la facture suivante. Un membre retiré n&apos;est pas remboursé et ne compte plus ensuite.
              {ab.moyen === "carte" && ab.carte_enregistree ? " La carte est prélevée à l'échéance ; en cas de refus, la facture se règle ici." : ""}
              {ab.moyen !== "carte" ? " À l'échéance, la facture s'affiche ici, à régler." : ""}
            </p>
          </>
        ) : (
          <p className="gc-p">
            Équipe : {montant(v.prix.EUR.mois, "EUR")} par membre et par mois, ou {montant(v.prix.EUR.an, "EUR")} par membre et par an
            {v.prix.GNF.mois ? ` (en francs guinéens : ${montant(v.prix.GNF.mois, "GNF")} par mois${v.prix.GNF.an ? `, ${montant(v.prix.GNF.an, "GNF")} par an` : ""})` : ""}.
            Facturée d&apos;avance au nombre de membres actifs ; un membre ajouté en cours de période est compté au prorata, sur la facture suivante.
          </p>
        )}
      </div>
      {v.factures.length ? (
        <table className="tb fo-t" data-factures>
          <thead>
            <tr>
              <th>Facture</th>
              <th>Période</th>
              <th className="num">Montant</th>
              <th>État</th>
            </tr>
          </thead>
          <tbody>
            {v.factures.map((f) => {
              const e = ETATS_FACTURE[f.etat];
              return (
                <tr key={f.id} data-facture={f.numero ?? ""}>
                  <td>
                    <a href={`/v1/facturation/factures/${f.id}/document`} target="_blank" rel="noopener" className="mono">
                      {f.numero}
                    </a>
                  </td>
                  <td>{f.periode_debut && f.periode_fin ? `${jour(f.periode_debut)} → ${jour(f.periode_fin)}` : "—"}</td>
                  <td className="num mono">{f.total_texte}</td>
                  <td>
                    <span className={`et et-${e.etat || "ok"}`}>
                      {e.etat ? <i className={`d ${e.etat}`} /> : null}
                      {e.texte}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}
      <div className="pn-c">
        {!v.factures.length ? <p className="gc-p t3">Aucune facture pour l&apos;instant.</p> : null}
        <p className="gc-p fo-p t3">
          La carte se saisit sur la page du prestataire : aucun numéro de carte ne passe par Kantama. Virement en francs guinéens : sur demande, à{" "}
          <span className="mono">{v.contact ?? CONTACT}</span>.
          {v.emetteur_configure ? "" : " Les mentions légales de l'émetteur ne sont pas encore renseignées : les factures le disent."}
        </p>
      </div>
    </section>
  );
}

/** Fenêtre « Passer à Équipe » (rythme puis moyen) ou « Régler la facture » (moyen de sa monnaie). */
export function FenetrePaiement({ v, f, facture, onFermer }: { v: FacturationVue; f: FormuleVue; facture: FactureVue | null; onFermer: () => void }) {
  const [cycle, setCycle] = useState<Cycle>(facture?.cycle ?? "mois");
  const moyensPossibles: MoyenPaiement[] = facture ? (facture.devise === "EUR" ? ["carte"] : ["mobile_money"]) : ["carte", "mobile_money"];
  const premier = moyensPossibles.find((m) => v.moyens[m].cycles[cycle]) ?? moyensPossibles[0];
  const [moyen, setMoyen] = useState<MoyenPaiement>(premier);
  const [occupe, setOccupe] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);
  const possible = v.moyens[moyen].cycles[cycle];
  const devise = moyen === "carte" ? "EUR" : "GNF";
  const unitaire = devise === "EUR" ? v.prix.EUR[cycle] : v.prix.GNF[cycle];
  const n = v.membres_actifs;

  async function continuer() {
    setOccupe(true);
    setErreur(null);
    try {
      const r = facture
        ? await api.post<{ url: string }>(`/v1/facturation/factures/${facture.id}/reglement`, { moyen })
        : await api.post<{ url: string }>("/v1/facturation/passage", { cycle, moyen });
      window.location.assign(r.url); // page hébergée du prestataire
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Paiement impossible pour le moment.");
      setOccupe(false);
    }
  }

  return (
    <>
      <div className="vl" onClick={onFermer} />
      <div className="mo" role="dialog" aria-modal="true" aria-labelledby="fo-pa-t" style={{ width: 500 }}>
        <div className="mo-h">
          <Icone nom={facture ? "receipt" : "credit-card"} />
          <b id="fo-pa-t">{facture ? `Régler la facture ${facture.numero}` : "Passer à Équipe"}</b>
          <button type="button" className="dt-x" aria-label="Fermer" onClick={onFermer}>
            <Icone nom="x" />
          </button>
        </div>
        <div className="mo-c fo-pa">
          {facture ? (
            <p className="gc-p">
              {facture.total_texte}, période du {facture.periode_debut ? jour(facture.periode_debut) : "—"} au {facture.periode_fin ? jour(facture.periode_fin) : "—"}.
            </p>
          ) : (
            <>
              <div className="lb" id="fo-pa-cy">
                Rythme
              </div>
              <div className="seg" role="radiogroup" aria-labelledby="fo-pa-cy">
                {(["mois", "an"] as Cycle[]).map((c) => (
                  <button key={c} type="button" role="radio" aria-checked={cycle === c} className={cycle === c ? "on" : ""} onClick={() => setCycle(c)}>
                    {RYTHMES[c]}
                    {c === "an" ? " · 2 mois offerts" : ""}
                  </button>
                ))}
              </div>
            </>
          )}
          <div className="lb" id="fo-pa-mo">
            Moyen de paiement
          </div>
          <div className="seg" role="radiogroup" aria-labelledby="fo-pa-mo">
            {moyensPossibles.map((m) => (
              <button key={m} type="button" role="radio" aria-checked={moyen === m} className={moyen === m ? "on" : ""} onClick={() => setMoyen(m)}>
                {m === "carte" ? "Carte · euros" : "Mobile money · GNF"}
              </button>
            ))}
          </div>
          {possible ? (
            facture ? null : (
              <p className="gc-p fo-p" data-recap>
                {n} membre{n > 1 ? "s" : ""} actif{n > 1 ? "s" : ""} × {montant(unitaire ?? 0, devise)} = <b>{montant(n * (unitaire ?? 0), devise)}</b>, payé d&apos;avance pour{" "}
                {cycle === "mois" ? "un mois" : "un an"}. L&apos;espace passe à Équipe dès que le prestataire confirme le paiement.
                {f.essai?.actif ? " L'essai s'arrête ; la période payée commence ce jour-là." : ""}
              </p>
            )
          ) : (
            <p className="gc-p fo-p" data-indisponible>
              <Icone nom="info" /> {v.moyens[moyen].raison ?? `Le paiement ${RYTHMES[cycle].toLowerCase()} par ${MOYENS[moyen]} n'est pas disponible.`}
            </p>
          )}
          <p className="gc-p fo-p t3">
            {moyen === "carte"
              ? "Vous saisirez la carte sur la page de Stripe ; Kantama ne voit jamais son numéro. Elle y reste gardée pour l'échéance suivante."
              : "Vous paierez sur la page de Djomy (Orange Money, MTN MoMo). Le paiement n'est retenu qu'une fois confirmé par Djomy."}{" "}
            Virement : sur demande, à <span className="mono">{v.contact ?? CONTACT}</span>.
          </p>
          {erreur ? (
            <p className="k-err" role="alert">
              <Icone nom="alert-triangle" />
              {erreur}
            </p>
          ) : null}
        </div>
        <div className="mo-f">
          <button type="button" className="bt sec" onClick={onFermer}>
            Annuler
          </button>
          <button type="button" className="bt bleu" disabled={occupe || !possible} onClick={continuer}>
            Continuer vers le paiement
          </button>
        </div>
      </div>
    </>
  );
}
