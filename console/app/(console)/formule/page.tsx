"use client";
// Espace : ce que l'espace garde et ce qu'il comprend. Kantama est libre et gratuit (D411) : une seule formule,
// « Libre », tout compris et sans limite ; plus d'essai, de changement de formule ni de facturation. La page garde
// son adresse (/formule) pour les liens déjà donnés. Lot D : rétention de l'Activité, zone dangereuse « Résilier
// l'espace » et, une fois résilié, la lecture seule et la réouverture (Resiliation.tsx).

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { PanneauAttente } from "@/components/planche";
import { useSession } from "@/components/session";
import { api, type FormuleVue, type RessourceFormule } from "@/lib/api";
import { useFlux } from "@/lib/flux";
import { ZoneResiliation } from "./Resiliation";
import "./formule.css";

const RESSOURCES: { id: RessourceFormule; nom: string; lien: string }[] = [
  { id: "projets", nom: "Projets", lien: "/" },
  { id: "agents", nom: "Agents", lien: "/agents" },
  { id: "membres", nom: "Membres", lien: "/membres" },
];

const jour = (t: number) => new Date(t * 1000).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" });
const duree = (j: number) => (j >= 365 ? "1 an" : `${j} jours`);

/** Ce que comprend l'espace : tout, pour tout le monde. */
const INCLUS = [
  "Membres, projets et agents sans limite",
  "Rôles et signataires par environnement",
  "Export complet de l'Activité (reçus signés)",
  "Domaine et marque personnalisés",
  "Authentification unique (SSO) et provisionnement SCIM",
  "Agent en mode hors ligne, ordres en différé",
  "Alertes par SMS, canaux de notification",
  "Politiques, procédures, ordres planifiés, accès d'urgence",
  "Conformité, revue des accès, budgets et coûts",
];

export default function PageEspace() {
  const [f, setF] = useState<FormuleVue | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);
  const resilie = !!useSession().moi.resiliation;

  const charger = useCallback(async () => {
    try {
      setF(await api.get<FormuleVue>("/v1/formule"));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Espace illisible.");
    }
  }, []);
  useEffect(() => {
    charger();
  }, [charger]);
  useFlux((e) => {
    if (e.type.startsWith("projet.") || e.type.startsWith("agent.") || e.type.startsWith("membre.")) charger();
  });

  return (
    <>
      <div className="tt">
        <div>
          <h1>Espace</h1>
          <p>Kantama est libre et gratuit : tout est compris, sans limite, avec les mêmes garanties de signature pour tous</p>
        </div>
      </div>

      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}

      {f ? (
        <div className="fo-g" key="espace">
          <section className="pn">
            <header className="pn-t">
              <b>Ce que garde l&apos;espace</b>
            </header>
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
                </tr>
              </thead>
              <tbody>
                {RESSOURCES.map((r) => (
                  <tr key={r.id} data-ressource={r.id}>
                    <td>
                      <Link href={r.lien}>{r.nom}</Link>
                    </td>
                    <td className="num mono">{f.usage[r.id]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {f.projets_en_attente.length ? (
              <div className="pn-c">
                <div className="lb">Projets en attente</div>
                {f.projets_en_attente.map((p) => (
                  <div className="gc-kv" key={p.nom} data-attente={p.nom}>
                    <span>
                      <i className="d alerte" />
                      <b>{p.nom}</b>
                    </span>
                    <span className="t3">depuis le {jour(p.depuis)}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </section>

          <section className="pn">
            <header className="pn-t">
              <b>Libre : tout est compris</b>
            </header>
            <div className="pn-c">
              {INCLUS.map((x) => (
                <div className="gc-kv" key={x}>
                  <span>
                    <Icone nom="check" />
                    {x}
                  </span>
                </div>
              ))}
              <p className="gc-p fo-p">
                Passkeys, deux appareils pour les actions sensibles, nombre à choisir, sceau, expiration, reçus signés et journal chaîné : identiques pour
                tous. Le code est ouvert (AGPL-3.0) et le central s&apos;installe chez vous.
              </p>
            </div>
          </section>
        </div>
      ) : erreur ? null : (
        <div className="fo-g" key="attente">
          <PanneauAttente titre="Ce que garde l'espace" lignes={6} />
          <PanneauAttente titre="Libre : tout est compris" lignes={9} />
        </div>
      )}

      {f ? <ZoneResiliation onChange={charger} /> : null}
    </>
  );
}
