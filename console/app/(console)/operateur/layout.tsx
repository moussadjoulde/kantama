"use client";
// Back-office opérateur : la plateforme vue par son exploitant. Pour tout autre compte, la section n'existe pas
// (le central répond 404 à chaque route ; ici, la page « introuvable »).

import Link from "next/link";
import { notFound, usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { lireOperateur } from "@/lib/operateur";
import "./operateur.css";

const GROUPES = [
  { titre: "Plateforme", onglets: [
    { href: "/operateur", texte: "Vue d'ensemble", icone: "layout-dashboard" },
    { href: "/operateur/espaces", texte: "Espaces", icone: "building-2" },
    { href: "/operateur/utilisateurs", texte: "Comptes", icone: "users" },
    { href: "/operateur/sessions", texte: "Sessions", icone: "monitor-smartphone" },
  ] },
  { titre: "Exploitation", onglets: [
    { href: "/operateur/ordres", texte: "Ordres", icone: "file-signature" },
    { href: "/operateur/agents", texte: "Agents", icone: "server" },
    { href: "/operateur/alertes", texte: "Alertes", icone: "bell" },
    { href: "/operateur/integrations", texte: "Intégrations", icone: "plug" },
    { href: "/operateur/retours", texte: "Retours", icone: "message-square" },
    { href: "/operateur/documentation", texte: "Documentation", icone: "book-open" },
  ] },
  { titre: "Commerce", onglets: [
    { href: "/operateur/forfaits", texte: "Forfaits", icone: "badge-check" },
    { href: "/operateur/facturation", texte: "Facturation", icone: "receipt" },
  ] },
  { titre: "Contrôle", onglets: [
    { href: "/operateur/securite", texte: "Sécurité", icone: "shield-alert" },
    { href: "/operateur/journal", texte: "Journal", icone: "scroll-text" },
    { href: "/operateur/reglages", texte: "Réglages", icone: "settings" },
  ] },
];

export default function MiseEnPageOperateur({ children }: { children: React.ReactNode }) {
  const chemin = usePathname();
  const [acces, setAcces] = useState<"attente" | "oui" | "non">("attente");
  // Offre libre (central auto-hébergé) : pas de forfaits ni de facturation (le central répond 404).
  const [offre, setOffre] = useState<"libre" | "payante">("payante");
  const [erreur, setErreur] = useState<string | null>(null);

  useEffect(() => {
    lireOperateur<{ email: string; offre?: "libre" | "payante" }>("/v1/operateur/moi").then(
      (m) => {
        setAcces(m ? "oui" : "non");
        if (m?.offre) setOffre(m.offre);
      },
      (e) => setErreur(e instanceof Error ? e.message : String(e)),
    );
  }, []);

  if (acces === "non") notFound();
  if (erreur) {
    return (
      <p className="k-err" role="alert">
        <Icone nom="alert-triangle" />
        {erreur}
      </p>
    );
  }
  if (acces === "attente") return <div className="k-attente k-pouls op-attente" aria-busy="true" />;

  return (
    <div className="op">
      <nav className="op-nav" aria-label="Back-office opérateur">
        {GROUPES.filter((g) => offre === "payante" || g.titre !== "Commerce").map((g) => (
          <div key={g.titre} className="op-nav-g" role="group" aria-label={g.titre}>
            <span className="op-nav-t">{g.titre}</span>
            {g.onglets.map((o) => {
              const actif = o.href === "/operateur" ? chemin === "/operateur" : chemin.startsWith(o.href);
              return (
                <Link key={o.href} href={o.href} className={actif ? "on" : undefined} aria-current={actif ? "page" : undefined}>
                  <Icone nom={o.icone} />
                  {o.texte}
                </Link>
              );
            })}
          </div>
        ))}
      </nav>
      <p className="op-aveugle">
        <Icone nom="shield-check" />
        Vous gérez la plateforme, pas les serveurs des clients : aucun secret n&apos;est lisible ici et aucun ordre ne se signe au nom d&apos;un espace. Chaque
        geste est confirmé par votre passkey et inscrit au journal.
      </p>
      {children}
    </div>
  );
}
