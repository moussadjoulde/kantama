"use client";

// Liste des tests de fumée d'un rapport (source.smoke) : nom, adresse, code obtenu, durée, essais, raison. Utilisée
// par l'encart de la page Procédures et par le tiroir d'un ordre de déploiement.

import { Icone } from "@/components/Icone";
import type { RapportFumee } from "@/lib/api";
import "./fumee.css";

export function ListeFumee({ rapport }: { rapport: RapportFumee }) {
  return (
    <ul className="tf-l" aria-label="Vérifications">
      {rapport.checks.map((v) => (
        <li key={v.name} data-ok={v.ok ? "oui" : "non"}>
          <Icone nom={v.ok ? "circle-check" : "circle-x"} />
          <span className="mono tf-n">{v.name}</span>
          <span className="t4 tf-u">{v.url}</span>
          <span className="t3">
            {v.status ? `code ${v.status}` : "sans réponse"}
            {v.duration_ms != null ? ` · ${v.duration_ms} ms` : ""}
            {v.attempts && v.attempts > 1 ? ` · ${v.attempts} essais` : ""}
          </span>
          {v.reason ? <span className="tf-r">{v.reason}</span> : null}
        </li>
      ))}
    </ul>
  );
}

/** Section « Tests de fumée » d'un résultat de déploiement (l'ordre lui-même, ou les étapes d'une procédure). */
export function SectionFumee({ rapports }: { rapports: RapportFumee[] }) {
  if (!rapports.length) return null;
  const r = rapports[rapports.length - 1];
  return (
    <div className={`tf-s${r.status === "failed" ? " tf-ko" : ""}`} data-fumee-ordre>
      <b>
        <Icone nom={r.status === "passed" ? "circle-check" : "circle-x"} />
        {r.status === "passed" ? "Tests de fumée réussis" : "Tests de fumée en échec"}
        {r.duration_ms != null ? <span className="t4"> · {Math.round(r.duration_ms / 100) / 10} s</span> : null}
      </b>
      <ListeFumee rapport={r} />
      {r.status === "failed" ? (
        <p className="t3">Le déploiement a bien eu lieu ; le retour arrière au commit d&apos;avant est proposé sur la page Procédures du projet, à relire et signer.</p>
      ) : null}
    </div>
  );
}
