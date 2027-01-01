"use client";
// Back-office opérateur · vue d'ensemble : chiffres réels de la plateforme et santé du central.

import { useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Panneau, PanneauAttente, Titre } from "@/components/planche";
import { depuis, lireOperateur, octets, somme, type VueOperateur } from "@/lib/operateur";

const STATUTS: Record<string, string> = {
  draft: "brouillons", waiting: "en attente de signature", sent: "transmis", accepted: "exécutés", refused: "refusés", expired: "expirés", abandoned: "abandonnés",
};

function Ordres({ titre, n }: { titre: string; n: Record<string, number> }) {
  const total = Object.values(n).reduce((a, b) => a + b, 0);
  return (
    <Panneau titre={titre} droite={`${total} ordre${total > 1 ? "s" : ""}`}>
      {total === 0 ? (
        <p className="op-vide">Aucun ordre sur la période.</p>
      ) : (
        <dl className="op-def">
          {Object.entries(n)
            .sort((a, b) => b[1] - a[1])
            .map(([k, v]) => (
              <div key={k} style={{ display: "contents" }}>
                <dt>{STATUTS[k] ?? k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
        </dl>
      )}
    </Panneau>
  );
}

export default function VueOperateurPage() {
  const [v, setV] = useState<VueOperateur | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);

  useEffect(() => {
    lireOperateur<VueOperateur>("/v1/operateur/vue").then(setV, (e) => setErreur(e instanceof Error ? e.message : String(e)));
  }, []);

  return (
    <>
      <Titre h1="Plateforme" sous="Kantama vu par son exploitant · chiffres lus dans la base du central, à l'instant" />
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {!v ? (
        <PanneauAttente titre="Chiffres de la plateforme" lignes={4} />
      ) : (
        <>
          <div className="op-tuiles">
            <div className="op-tuile">
              <b>{v.espaces.actifs}</b>
              <span>
                espaces actifs · {v.espaces.suspendus} suspendu{v.espaces.suspendus > 1 ? "s" : ""} · {v.espaces.resilies} résilié{v.espaces.resilies > 1 ? "s" : ""}
              </span>
            </div>
            <div className="op-tuile">
              <b>{v.utilisateurs}</b>
              <span>comptes (retirés exclus)</span>
            </div>
            <div className="op-tuile">
              <b>
                {v.agents.en_ligne} / {v.agents.approuves}
              </b>
              <span>agents en ligne (battement de moins de 2 min) / approuvés</span>
            </div>
            <div className="op-tuile">
              <b>{v.alertes_ouvertes}</b>
              <span>alertes ouvertes, tous espaces</span>
            </div>
            <div className="op-tuile">
              <b>{v.revenus_mois.length ? v.revenus_mois.map((r) => somme(r.total, r.devise)).join(" · ") : "—"}</b>
              <span>factures payées ce mois-ci</span>
            </div>
          </div>
          <div className="op-grille">
            <Ordres titre="Ordres · 24 h" n={v.ordres.h24} />
            <Ordres titre="Ordres · 7 jours" n={v.ordres.j7} />
            <Panneau titre="Serveur central">
              <dl className="op-def">
                <dt>Version</dt>
                <dd className="mono">{v.central.version ?? "non renseignée (KANTAMA_VERSION)"}</dd>
                <dt>Migration appliquée</dt>
                <dd className="mono">{v.central.alembic ?? "inconnue"}</dd>
                <dt>Taille de la base</dt>
                <dd>{octets(v.central.base_octets)}</dd>
                <dt>Démarré</dt>
                <dd>{depuis(v.central.demarre_le, v.central.maintenant)}</dd>
              </dl>
            </Panneau>
          </div>
        </>
      )}
    </>
  );
}
