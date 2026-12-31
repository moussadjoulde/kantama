"use client";
// Lot 5 : éléments partagés des pages Sauvegardes (projet et vue d'ensemble).

import { Enclos } from "@/components/marque";
import type { EssaiSauvegarde } from "@/lib/api";
import { date, dureeMs, heure, taille } from "@/lib/ordre";

export const DECLENCHE: Record<string, string> = { order: "sur ordre signé", schedule: "planifiée" };

export function EtatEssai({ e, jamais = "jamais essayée" }: { e?: EssaiSauvegarde | null; jamais?: string }) {
  if (!e) return <span className="et et-alerte"><i className="d alerte" />{jamais}</span>;
  if (e.status === "failed") return <span className="et et-panne"><i className="d panne" />échec · {heure(e.at)}</span>;
  return <span className="et et-ok"><i className="d ok" />réussi · {date(e.at)}</span>;
}

/** Les étapes d'un essai, telles que l'agent les a signées (rien d'inventé : ce qui manque n'est pas montré). */
export function EtapesEssai({ e }: { e: EssaiSauvegarde }) {
  const ok = e.status === "succeeded";
  return (
    <ol className="gb-pas gb-pas-ok">
      <li>
        <Enclos part={1} taille={14} etat="signe" />
        <b>Empreinte vérifiée</b>
        <span className="mono">{e.backup_id ?? "—"} · sha256 {(e.backup_sha256 ?? "").slice(0, 12)}…</span>
      </li>
      {e.image ? (
        <li>
          <Enclos part={1} taille={14} etat="signe" />
          <b>Restauration dans un conteneur jetable</b>
          <span className="mono">{e.image} · sans réseau</span>
        </li>
      ) : null}
      {e.tables != null || e.files != null ? (
        <li>
          <Enclos part={1} taille={14} etat={ok ? "signe" : "expire"} />
          <b>Vérifications</b>
          <span>
            {e.tables != null ? `${e.tables} table${e.tables > 1 ? "s" : ""} sur ${e.expected_tables ?? "?"}` : `${e.files} fichier${(e.files ?? 0) > 1 ? "s" : ""} relus`}
            {e.rows != null ? ` · ${e.rows.toLocaleString("fr-FR")} lignes comptées` : ""}
            {e.bytes != null ? ` · ${taille(e.bytes)}` : ""}
          </span>
        </li>
      ) : null}
      {e.check ? (
        <li>
          <Enclos part={1} taille={14} etat={e.check_value != null ? "signe" : "expire"} />
          <b>Requête témoin</b>
          <span className="mono">
            {e.check} → {e.check_value ?? "—"}
          </span>
        </li>
      ) : null}
      {!ok ? (
        <li>
          <Enclos part={1} taille={14} etat="expire" />
          <b>Échec</b>
          <span className="rouge">{e.reason}</span>
        </li>
      ) : null}
      <li>
        <Enclos part={1} taille={14} etat="signe" />
        <b>{e.image ? "Conteneur détruit" : "Rien n'a été écrit"}</b>
        <span>
          {heure(e.at)} · {dureeMs(e.duration_ms)} · {DECLENCHE[e.trigger] ?? e.trigger}
        </span>
      </li>
    </ol>
  );
}

