"use client";
// Formule de l'espace : formule actuelle, usage par rapport aux limites, essai Équipe, retour à Solo.
// Les droits viennent de la table unique du central (GET /v1/formule) : rien n'est recopié ici. Comme le
// webhook et la page de statut, un changement de formule se fait avec la session (aucune signature) : il ne
// change ni qui signe ni ce qu'un agent accepte, et une limite ne bloque jamais un ordre.
// Lot C : « Passer à Équipe » (paiement chez le prestataire, revérifié par le central), abonnement, factures,
// avis d'impayé (Facturation.tsx).
// Lot D : rétention de l'Activité en vigueur, avertissement avant un retour à Solo, zone dangereuse « Résilier
// l'espace » et, une fois résilié, la lecture seule et la réouverture (Resiliation.tsx).

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { PanneauAttente } from "@/components/planche";
import { useSession } from "@/components/session";
import { api, type DroitsFormule, type FactureVue, type FormuleVue, type RessourceFormule } from "@/lib/api";
import { useFlux } from "@/lib/flux";
import { AvisImpaye, FenetrePaiement, PanneauFacturation, RetourPaiement, useFacturation } from "./Facturation";
import { ZoneResiliation } from "./Resiliation";
import "./formule.css";

const RESSOURCES: { id: RessourceFormule; nom: string; lien?: string }[] = [
  { id: "projets", nom: "Projets", lien: "/" },
  { id: "agents", nom: "Agents", lien: "/agents" },
  { id: "membres", nom: "Membres", lien: "/membres" },
];
const NOUVEAU: Record<RessourceFormule, string> = { projets: "nouveau projet", agents: "nouvel agent", membres: "nouveau membre" };
const RESTAURATIONS = { manuelle: "selon kantama.yaml", hebdomadaire: "chaque semaine", quotidienne: "chaque jour" } as const;
const ORIGINES: Record<FormuleVue["origine"], string> = {
  defaut: "formule gratuite",
  essai: "essai sans moyen de paiement",
  administration: "accordée par l'administration de Kantama",
  paiement: "payée",
};

const jour = (t: number) => new Date(t * 1000).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" });
const limite = (n: number | null) => (n === null ? "illimités" : String(n));
const oui = (b: boolean) => (b ? "oui" : "—");
const duree = (j: number) => (j >= 365 ? "1 an" : `${j} jours`);

/** Lignes du comparatif. `pret` : la fonction existe déjà dans Kantama (sinon « à venir », dit tel quel). */
const LIGNES: { nom: string; valeur: (d: DroitsFormule) => string; pret: boolean }[] = [
  { nom: "Membres", valeur: (d) => limite(d.membres), pret: true },
  { nom: "Projets", valeur: (d) => limite(d.projets), pret: true },
  { nom: "Agents", valeur: (d) => limite(d.agents), pret: true },
  { nom: "Rôles et signataires par environnement", valeur: (d) => oui(d.roles_par_environnement), pret: true },
  { nom: "Rétention de l'Activité", valeur: (d) => duree(d.retention_journaux_j), pret: true },
  { nom: "Essais de restauration automatiques", valeur: (d) => RESTAURATIONS[d.restaurations], pret: true },
  { nom: "Export de l'Activité", valeur: (d) => oui(d.export_activite), pret: true },
  { nom: "Domaine et marque personnalisés", valeur: (d) => oui(d.domaine_personnalise), pret: true },
  { nom: "Authentification unique (SSO)", valeur: (d) => oui(d.sso), pret: true },
  { nom: "Agent en mode hors ligne", valeur: (d) => oui(d.hors_ligne), pret: true },
  { nom: "Alertes par SMS (pannes)", valeur: (d) => oui(d.alertes_sms), pret: true },
  { nom: "Provisionnement SCIM", valeur: (d) => oui(d.scim), pret: true },
];

type Geste = "essai" | "solo" | null;

export function FormulePayante() {
  const [f, setF] = useState<FormuleVue | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [geste, setGeste] = useState<Geste>(null);
  const [occupe, setOccupe] = useState(false);
  const { v: fa, charger: chargerFa } = useFacturation();
  const [paiement, setPaiement] = useState<"passage" | FactureVue | null>(null);
  const resilie = !!useSession().moi.resiliation;

  const charger = useCallback(async () => {
    try {
      setF(await api.get<FormuleVue>("/v1/formule"));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Formule illisible.");
    }
  }, []);
  useEffect(() => {
    charger();
  }, [charger]);
  useFlux((e) => {
    if (e.type.startsWith("formule.") || e.type.startsWith("projet.") || e.type.startsWith("agent.")) charger();
  });

  async function faire(chemin: string, methode: "post" | "delete" = "post") {
    setOccupe(true);
    setErreur(null);
    try {
      setF(methode === "post" ? await api.post<FormuleVue>(chemin) : await api.delete<FormuleVue>(chemin));
      setGeste(null);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Changement impossible.");
    } finally {
      setOccupe(false);
    }
  }

  const apresRetour = useCallback(() => {
    charger();
    chargerFa();
  }, [charger, chargerFa]);

  const t = Date.now() / 1000;
  const impaye = fa?.abonnement?.etat === "impaye";
  const payable = !!fa && (fa.moyens.carte.disponible || fa.moyens.mobile_money.disponible);
  const retourImmediat = !f?.periode_payee_jusqua || f.periode_payee_jusqua <= t || f.origine === "essai";

  return (
    <>
      <div className="tt">
        <div>
          <h1>Formule</h1>
          <p>Ce que permet la formule de l&apos;espace · les garanties de signature sont les mêmes dans toutes les formules</p>
        </div>
      </div>

      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}

      <RetourPaiement apres={apresRetour} />

      {f?.avis && (f.avis.genre === "impaye" || f.avis.genre === "impaye_solo") ? (
        <AvisImpaye
          avis={f.avis}
          v={fa}
          occupe={occupe}
          onLu={() => faire("/v1/formule/avis/lu")}
          onRegler={() => (fa?.a_regler ? setPaiement(fa.a_regler) : undefined)}
        />
      ) : f?.avis ? (
        <section className="pn fo-avis" role="status">
          <header className="pn-t">
            <Icone nom="info" />
            <b>{f.avis.genre === "essai_termine" ? "L'essai Équipe est terminé" : "La formule de l'espace a changé"}</b>
            <span className="pn-d">le {jour(f.avis.at)}</span>
          </header>
          <div className="pn-c">
            <p className="gc-p">
              L&apos;espace est revenu à la formule Solo. Rien n&apos;a été supprimé : projets, agents et sauvegardes restent en place, et leurs ordres se
              signent et s&apos;exécutent comme avant. Seuls les ajouts au-delà des limites de Solo sont refusés ; l&apos;Activité est désormais gardée{" "}
              {f.retention?.solo_j ?? 7} jours.
            </p>
            <button type="button" className="bt sec" disabled={occupe} onClick={() => faire("/v1/formule/avis/lu")}>
              <Icone nom="check" />
              J&apos;ai lu
            </button>
          </div>
        </section>
      ) : null}

      {f ? (
        <div className="fo-g" key="formule">
          <section className="pn">
            <header className="pn-t">
              <b>Formule {f.libelle}</b>
              <span className="pn-d">{ORIGINES[f.origine]}</span>
            </header>
            {f.essai?.actif || f.programme ? (
              <div className="pn-c">
                {f.essai?.actif ? (
                  <div className="gc-kv">
                    <span>
                      <Icone nom="hourglass" />
                      Essai Équipe
                    </span>
                    <b className="fo-v">
                      {f.essai.jours_restants} jour{f.essai.jours_restants > 1 ? "s" : ""} restant{f.essai.jours_restants > 1 ? "s" : ""} · jusqu&apos;au {jour(f.essai.fin)}
                    </b>
                  </div>
                ) : null}
                {f.programme ? (
                  <div className="gc-kv">
                    <span>
                      <Icone nom="calendar-clock" />
                      Retour à Solo programmé
                    </span>
                    <b className="fo-v">le {jour(f.programme.le)}</b>
                  </div>
                ) : null}
                {f.origine === "essai" && f.essai?.actif ? (
                  <p className="gc-p fo-p">À la fin de l&apos;essai, l&apos;espace revient seul à Solo, sans rien supprimer. Aucun moyen de paiement n&apos;est demandé.</p>
                ) : null}
              </div>
            ) : null}
            {f.retention ? (
              <div className="pn-c" data-retention={f.retention.activite_j}>
                <div className="gc-kv">
                  <span>
                    <Icone nom="history" />
                    Activité gardée
                  </span>
                  <b className="fo-v">
                    {duree(f.retention.activite_j)} · <Link href="/activite">journal, ordres et reçus</Link>
                  </b>
                </div>
                {f.hors_ligne?.droit ? (
                  <div className="gc-kv" data-hors-ligne={f.hors_ligne.max_s}>
                    <span>
                      <Icone nom="cloud-off" />
                      Ordres en différé
                    </span>
                    <b className="fo-v">
                      <select
                        aria-label="Validité maximale des ordres en différé"
                        value={String(f.hors_ligne.max_s)}
                        disabled={occupe || resilie}
                        onChange={async (e) => {
                          setOccupe(true);
                          setErreur(null);
                          try {
                            await api.put("/v1/espace/hors-ligne", { max_s: Number(e.target.value) });
                            await charger();
                          } catch (x) {
                            setErreur(x instanceof Error ? x.message : "Réglage refusé.");
                          } finally {
                            setOccupe(false);
                          }
                        }}
                      >
                        {[3600, 21600, 86400, 172800, 259200].filter((x) => x <= f.hors_ligne!.plafond_s).map((x) => (
                          <option key={x} value={String(x)}>
                            jusqu&apos;à {x / 3600} h
                          </option>
                        ))}
                      </select>{" "}
                      · signés, puis remis par fichier à un serveur coupé du central
                    </b>
                  </div>
                ) : null}
                <div className="gc-kv">
                  <span>
                    <Icone nom="flask-conical" />
                    Essais de restauration
                  </span>
                  <b className="fo-v">
                    {f.restaurations_minimum_s
                      ? `au moins un essai réussi ${f.restaurations_minimum_s <= 86400 ? "chaque jour" : "chaque semaine"}, pour chaque sauvegarde`
                      : "selon test_every (kantama.yaml)"}
                  </b>
                </div>
              </div>
            ) : null}
            <table className="tb fo-t">
              <thead>
                <tr>
                  <th>Usage</th>
                  <th className="num">Utilisé</th>
                  <th className="num">Limite</th>
                  <th>État</th>
                </tr>
              </thead>
              <tbody>
                {RESSOURCES.map((r) => {
                  const max = f.droits[r.id];
                  const n = f.usage[r.id];
                  const etat = max === null ? "ok" : n > max ? "panne" : n >= max ? "alerte" : "ok";
                  return (
                    <tr key={r.id} data-ressource={r.id}>
                      <td>{r.lien ? <Link href={r.lien}>{r.nom}</Link> : r.nom}</td>
                      <td className="num mono">{n}</td>
                      <td className="num mono">{limite(max)}</td>
                      <td>
                        <span className={`et et-${etat}`}>
                          <i className={`d ${etat}`} />
                          {etat === "panne" ? "au-delà de la formule" : etat === "alerte" ? "limite atteinte" : "place disponible"}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div className="pn-c">
              {f.depassements.length ? (
                <p className="gc-p fo-p" data-depassement>
                  Au-delà de la formule : rien n&apos;est bloqué ni supprimé, les ordres se signent et s&apos;exécutent comme avant. Aucun{" "}
                  {f.depassements.map((r) => NOUVEAU[r]).join(" ni ")} ne peut être ajouté tant que l&apos;usage dépasse la limite.
                </p>
              ) : null}

              {f.projets_en_attente.length ? (
                <>
                  <div className="lb">Projets en attente de place</div>
                  <p className="gc-p fo-p">
                    Annoncés par un agent alors que la formule était pleine : gardés tels quels, ils entrent d&apos;eux-mêmes dès qu&apos;une place se libère (projet
                    retiré, agent révoqué) ou avec une formule supérieure.
                  </p>
                  {f.projets_en_attente.map((p) => (
                    <div className="gc-kv" key={p.nom} data-attente={p.nom}>
                      <span>
                        <i className="d alerte" />
                        <b>{p.nom}</b>
                      </span>
                      <span className="t3">depuis le {jour(p.depuis)}</span>
                    </div>
                  ))}
                </>
              ) : null}

              <div className="gc-bts" hidden={resilie}>
                <span>
                  {fa?.passage_possible && fa.gestionnaire && payable ? (
                    <button type="button" className={f.essai_possible ? "bt sec" : "bt bleu"} disabled={occupe} onClick={() => setPaiement("passage")}>
                      <Icone nom="credit-card" />
                      Passer à Équipe
                    </button>
                  ) : null}
                  {f.essai_possible ? (
                    <button type="button" className="bt bleu" disabled={occupe} onClick={() => setGeste("essai")}>
                      <Icone nom="sparkles" />
                      Essayer Équipe {f.essai_duree_j} jours
                    </button>
                  ) : null}
                  {f.formule !== "solo" && !f.programme ? (
                    <button type="button" className="bt sec" disabled={occupe} onClick={() => setGeste("solo")}>
                      <Icone nom="undo-2" />
                      Revenir à Solo
                    </button>
                  ) : null}
                  {f.programme && !impaye ? (
                    <button type="button" className="bt disc" disabled={occupe} onClick={() => faire("/v1/formule/programme", "delete")}>
                      <Icone nom="x" />
                      Annuler le retour à Solo
                    </button>
                  ) : null}
                </span>
              </div>
              {f.formule === "solo" && !f.essai_possible && !resilie ? (
                <p className="gc-p fo-p">
                  L&apos;essai Équipe a déjà été pris pour cet espace.
                  {fa && !payable ? (
                    <>
                      {" "}
                      Le paiement n&apos;est pas configuré sur ce serveur central : pour passer à Équipe ou Entreprise, écrivez à{" "}
                      <span className="mono">entreprise@kantama.app</span>.
                    </>
                  ) : (
                    " Entreprise : sur devis, à entreprise@kantama.app."
                  )}
                </p>
              ) : null}
              {fa && !fa.gestionnaire && fa.passage_possible ? (
                <p className="gc-p fo-p">Seuls le propriétaire et les membres qui signent partout peuvent passer l&apos;espace à Équipe.</p>
              ) : null}
            </div>
          </section>

          <section className="pn">
            <header className="pn-t">
              <b>Ce que comprend chaque formule</b>
            </header>
            <div className="fo-tw">
              <table className="tb fo-t fo-c">
                <thead>
                  <tr>
                    <th />
                    {f.formules.map((x) => (
                      <th key={x.nom} className={x.nom === f.formule ? "fo-on" : undefined} aria-current={x.nom === f.formule ? "true" : undefined}>
                        {x.libelle}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {LIGNES.map((l) => (
                    <tr key={l.nom}>
                      <td>
                        {l.nom}
                        {l.pret ? null : <small className="t3 fo-av">à venir</small>}
                      </td>
                      {f.formules.map((x) => (
                        <td key={x.nom} className={x.nom === f.formule ? "fo-on" : undefined}>
                          {l.valeur(x)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="pn-c">
              <p className="gc-p fo-p">
                Passkeys, deux appareils pour les actions sensibles, nombre à choisir, sceau, expiration, reçus signés et journal chaîné : identiques dans toutes
                les formules. En Solo, les essais de restauration restent ceux que déclare <span className="mono">test_every</span>. Les lignes « à venir » ne
                sont pas encore construites ; la formule les ouvrira à leur arrivée.
              </p>
            </div>
          </section>
        </div>
      ) : erreur ? null : (
        // Squelette : les deux panneaux de la grille, à leur place (remplacés sans rien pousser à l'arrivée).
        <div className="fo-g" key="attente">
          <PanneauAttente titre="Formule" lignes={9} />
          <PanneauAttente titre="Ce que comprend chaque formule" lignes={12} />
        </div>
      )}

      {f && fa ? <PanneauFacturation v={fa} /> : null}

      {f ? <ZoneResiliation onChange={apresRetour} /> : null}

      {paiement && f && fa ? <FenetrePaiement v={fa} f={f} facture={paiement === "passage" ? null : paiement} onFermer={() => setPaiement(null)} /> : null}

      {geste && f ? (
        <>
          <div className="vl" onClick={() => setGeste(null)} />
          <div className="mo" role="dialog" aria-modal="true" aria-labelledby="fo-mo-t" style={{ width: 480 }}>
            <div className="mo-h">
              <Icone nom={geste === "essai" ? "sparkles" : "undo-2"} />
              <b id="fo-mo-t">{geste === "essai" ? `Essayer Équipe ${f.essai_duree_j} jours` : "Revenir à Solo"}</b>
              <button type="button" className="dt-x" aria-label="Fermer" onClick={() => setGeste(null)}>
                <Icone nom="x" />
              </button>
            </div>
            <div className="mo-c">
              {geste === "essai" ? (
                <>
                  <p className="gc-p">
                    L&apos;espace passe à Équipe tout de suite, sans moyen de paiement : projets, agents et membres illimités. L&apos;essai ne se prend qu&apos;une fois.
                  </p>
                  <p className="gc-p">À la fin des {f.essai_duree_j} jours, il revient seul à Solo. Rien n&apos;est supprimé ; un avis le dira ici.</p>
                </>
              ) : (
                <>
                  <p className="gc-p">
                    {retourImmediat ? "Le retour à Solo prend effet tout de suite." : `Le retour à Solo prendra effet à la fin de la période payée, le ${jour(f.periode_payee_jusqua!)}.`}
                    {f.origine === "essai" ? " L'essai s'arrête et ne pourra pas être repris." : ""}
                  </p>
                  <p className="gc-p">
                    Ce qui dépasse les limites de Solo reste en service et ses ordres se signent comme avant ; seuls les nouveaux ajouts seront refusés.
                  </p>
                  {f.retention && f.retention.activite_j > f.retention.solo_j ? (
                    <p className="gc-p fo-avert" data-avertissement-retention>
                      <Icone nom="alert-triangle" />
                      <span>
                        <b>L&apos;Activité de plus de {f.retention.solo_j} jours sera effacée</b>{" "}
                        {retourImmediat ? "à la purge suivante" : "à la purge qui suivra le retour"} (journal, ordres et reçus ; elle est gardée {duree(f.retention.activite_j)} aujourd&apos;hui). Exportez-la d&apos;abord depuis la page{" "}
                        <Link href="/activite">Activité</Link> si vous voulez la garder.
                      </span>
                    </p>
                  ) : null}
                </>
              )}
            </div>
            <div className="mo-f">
              <button type="button" className="bt sec" onClick={() => setGeste(null)}>
                Annuler
              </button>
              <button
                type="button"
                className={geste === "essai" ? "bt bleu" : "bt sec"}
                disabled={occupe}
                onClick={() => faire(geste === "essai" ? "/v1/formule/essai" : "/v1/formule/retour-solo")}
              >
                {geste === "essai" ? "Commencer l'essai" : retourImmediat ? "Revenir à Solo" : "Programmer le retour"}
              </button>
            </div>
          </div>
        </>
      ) : null}
    </>
  );
}
