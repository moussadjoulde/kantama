"use client";
// Cadre de la connexion et de l'inscription, tel que le site public (docs/ecrans/site/connexion.py,
// inscription.py) : formulaire Supabase à gauche, panneau tramé Neon à droite, adaptatif (une colonne
// sous 860 px). Styles recopiés par outils/site.py (app/(site)/_genere/entree.ts) ; les formulaires,
// eux, restent ceux de la console (passkeys, code de secours). Sombre seulement, comme la maquette.

import Link from "next/link";
import { CSS_ENTREE, CSS_INSCRIPTION } from "@/app/(site)/_genere/entree";
import { useSombre } from "@/lib/theme";
import { Icone } from "./Icone";
import { Signe } from "./marque";

function Citation() {
  return (
    <blockquote className="au-q">
      <span className="au-gu">“</span>
      <p>Rien ne s&apos;exécute en production sans votre signature. Pas même par nous.</p>
      <footer>
        <span className="au-av">
          <Signe />
        </span>
        <span>
          <b>La promesse de Kantama</b>
          <small>l&apos;agent refuse tout ordre non signé</small>
        </span>
      </footer>
    </blockquote>
  );
}

/** Panneau de droite de l'inscription (inscription.py) : ce que l'on obtient dès aujourd'hui. */
export function CeQueVousObtenez() {
  const lignes: [string, string, string][] = [
    ["shield-check", "Rien sans votre signature", "Chaque geste de production devient un ordre signé, vérifié par l'agent."],
    ["server", "Un agent par serveur", "Installé en une commande, comparé par son empreinte, sans port ouvert."],
    ["layout-dashboard", "Toute la production", "Vos projets, quel que soit l'hébergeur, sur un seul écran."],
    ["gift", "Gratuit, sans limite", "Membres, projets et agents illimités, toutes les fonctions, toutes les garanties de signature."],
  ];
  return (
    <div className="au-gr">
      <h2>Ce que vous obtenez, dès aujourd&apos;hui</h2>
      {lignes.map(([i, t, d]) => (
        <div key={t}>
          <Icone nom={i} />
          <span>
            <b>{t}</b>
            <p>{d}</p>
          </span>
        </div>
      ))}
    </div>
  );
}

export function Entree({ children, droite, inscription = false }: { children: React.ReactNode; droite?: React.ReactNode; inscription?: boolean }) {
  useSombre();
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: CSS_ENTREE + (inscription ? CSS_INSCRIPTION : "") }} />
      <div className="au">
        <section className="au-f">
          <header className="au-h">
            <Link className="au-lg" href="/">
              <Signe />
              <b>kantama</b>
            </Link>
          </header>
          <div className="au-c">{children}</div>
          <p className="au-cg">
            En continuant, vous acceptez les <Link href="/legal#conditions">Conditions d&apos;utilisation</Link> et la{" "}
            <Link href="/legal#confidentialite">Politique de confidentialité</Link> de Kantama. Aucun mot de passe : votre passkey ne quitte jamais l&apos;appareil.
          </p>
        </section>
        <section className="au-d">
          <Link className="au-doc" href="/documentation">
            <Icone nom="book-open" />
            Documentation
          </Link>
          {droite ?? <Citation />}
        </section>
      </div>
    </>
  );
}
