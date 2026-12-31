"use client";
// Étape 3 : « Services non suivis » (Réglages du projet). Uniquement ce que l'agent annonce : les services Docker
// Compose qu'il voit et que kantama.yaml ne déclare pas, et le manifeste qu'il propose (validé par l'agent, aucune
// valeur de variable). Rien n'est appliqué d'ici : le fichier s'écrit sur le serveur, puis la dérive s'accepte.

import Link from "next/link";
import { useState } from "react";
import { Icone } from "@/components/Icone";
import type { Decouverte as DecouverteVue } from "@/lib/observation";
import { ilYA } from "@/lib/ordre";

const MANIFESTE = "/etc/kantama/kantama.yaml";

export function Decouverte({ d, base, versionAgent }: { d: DecouverteVue | null | undefined; base: string; versionAgent: string | null }) {
  const [copie, setCopie] = useState<"yaml" | "cmd" | null>(null);
  if (!d) {
    return (
      <p className="t3 dc-vide">
        {versionAgent
          ? `L'agent (version ${versionAgent}) n'annonce pas encore ce qu'il voit dans Docker : agent antérieur à la découverte, ou première lecture en cours (quelques minutes après sa connexion).`
          : "Aucun agent rattaché à ce projet."}
      </p>
    );
  }
  const p = d.proposal;
  // Le serveur a d'autres projets compose : la commande doit nommer celui de la proposition.
  const commande = `sudo kantama agent decouvrir${p && d.other_projects.length ? ` --compose-projet ${p.compose_projet}` : ""} --ecrire ${MANIFESTE}`;
  const copier = async (texte: string, quoi: "yaml" | "cmd") => {
    try {
      await navigator.clipboard.writeText(texte);
      setCopie(quoi);
      setTimeout(() => setCopie(null), 2000);
    } catch {
      setCopie(null);
    }
  };
  return (
    <div className="dc">
      <p className="t3">
        Lu par l&apos;agent dans Docker {ilYA(d.at)}
        {d.projects !== null ? ` · ${d.projects} projet${d.projects > 1 ? "s" : ""} Docker Compose sur le serveur` : ""}. Lecture seule ; aucune valeur de variable n&apos;est lue.
      </p>
      {d.error ? <p className="k-err">{d.error}</p> : null}
      {d.untracked.length ? (
        <dl className="pr dc-liste">
          {d.untracked.map((s) => (
            <div key={`${s.projet}/${s.service}`}>
              <dt className="mono">{s.service}</dt>
              <dd>
                <span className="mono t3 dc-image">{s.image}</span>
                <span className="t4">{s.etat}</span>
                {s.postgres ? <span className="t4">PostgreSQL</span> : null}
                {s.construit ? <span className="t4">construit sur le serveur</span> : null}
              </dd>
            </div>
          ))}
        </dl>
      ) : !d.error ? (
        <p className="dc-ok">
          <i className="d ok" /> Tous les services Docker Compose du projet sont déclarés dans kantama.yaml.
        </p>
      ) : null}
      {d.other_projects.length ? (
        <p className="t4">Autres projets Docker Compose sur ce serveur, sans lien avec ce kantama.yaml : {d.other_projects.join(", ")}.</p>
      ) : null}
      {p && d.untracked.length ? (
        <>
          <details className="dc-prop">
            <summary>
              Proposition de kantama.yaml · projet compose <span className="mono">{p.compose_projet}</span> · {p.services.length} service{p.services.length > 1 ? "s" : ""}
              {p.backups.length ? ` · sauvegarde ${p.backups.join(", ")}` : ""}
              {p.source ? " · déploiement depuis Git" : ""}
            </summary>
            <pre className="dc-yaml">{p.yaml}</pre>
            <button type="button" className="bt sec" onClick={() => copier(p.yaml, "yaml")}>
              <Icone nom={copie === "yaml" ? "check" : "copy"} />
              {copie === "yaml" ? "Copié" : "Copier le manifeste"}
            </button>
          </details>
          <ol className="dc-etapes">
            <li>
              Sur le serveur, écrivez la proposition (l&apos;ancien fichier est gardé en <span className="mono">kantama.yaml.avant-decouverte</span>) ; complétez-la à la main avec vos actions métier :
              <div className="cmd dc-cmd">
                <span>{commande}</span>
              </div>
              <button type="button" className="bt sec" onClick={() => copier(commande, "cmd")}>
                <Icone nom={copie === "cmd" ? "check" : "copy"} />
                {copie === "cmd" ? "Copiée" : "Copier la commande"}
              </button>
            </li>
            <li>
              Redémarrez l&apos;agent : il applique le manifeste chargé à son démarrage. <span className="mono">sudo systemctl restart kantama-agent</span>
            </li>
            <li>
              Dans <Link href={`${base}/derive`}>Dérive</Link>, acceptez l&apos;écart « kantama.yaml » comme nouvelle référence (deux appareils).
            </li>
          </ol>
        </>
      ) : null}
    </div>
  );
}
