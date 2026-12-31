"use client";
// Créer un espace (cadre et textes du site public : docs/ecrans/site/inscription.py). Les champs « Votre nom »
// et « Nom de cet appareil » de la console restent : le central en a besoin pour la passkey.

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { CeQueVousObtenez, Entree } from "@/components/Entree";
import { Icone } from "@/components/Icone";
import { api } from "@/lib/api";
import { creerPasskey, PasskeyAnnulee, passkeysDisponibles } from "@/lib/webauthn";

function libelleParDefaut(): string {
  if (typeof navigator === "undefined") return "Cet ordinateur";
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/Android/.test(ua)) return "Téléphone Android";
  if (/Mac OS X/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "PC Windows";
  return "Cet ordinateur";
}

export default function Inscription() {
  const router = useRouter();
  const [espace, setEspace] = useState("");
  const [nom, setNom] = useState("");
  const [email, setEmail] = useState("");
  const [libelle, setLibelle] = useState(libelleParDefaut);
  const [enCours, setEnCours] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);

  async function creer(e: React.FormEvent) {
    e.preventDefault();
    setErreur(null);
    if (!passkeysDisponibles()) {
      setErreur("Ce navigateur ne gère pas les passkeys. Utilisez un navigateur récent.");
      return;
    }
    setEnCours(true);
    try {
      const o = await api.post<{ defi_id: string; options: Record<string, unknown> }>("/v1/comptes/inscription/options", { espace, nom, email, libelle });
      const credential = await creerPasskey(o.options);
      await api.post("/v1/comptes/inscription/verifier", { defi_id: o.defi_id, credential });
      router.replace("/agents?premier=1");
    } catch (err) {
      setErreur(err instanceof PasskeyAnnulee ? "Création annulée sur l'appareil : aucun espace n'a été créé." : err instanceof Error ? err.message : "Création impossible.");
      setEnCours(false);
    }
  }

  return (
    <Entree inscription droite={<CeQueVousObtenez />}>
      <h1>Créer votre espace</h1>
      <p className="au-s">Trois minutes, aucun mot de passe.</p>
      <div className="au-et" aria-hidden="true">
        <span className="on" />
        <span />
        <span />
      </div>
      <form onSubmit={creer} noValidate={false}>
        <div className="au-ch">
          <label htmlFor="espace">Adresse de l&apos;espace</label>
          <div className="au-in">
            <input id="espace" value={espace} onChange={(e) => setEspace(e.target.value.toLowerCase())} placeholder="votre-espace" required
              pattern="[a-z0-9][a-z0-9\-]{1,30}[a-z0-9]" autoComplete="off" spellCheck={false} />
            <span className="au-suf">.kantama.app</span>
          </div>
          <small>Lettres minuscules, chiffres et tirets. Elle ne pourra plus changer.</small>
        </div>
        <div className="au-ch">
          <label htmlFor="nom">Votre nom</label>
          <div className="au-in">
            <input id="nom" value={nom} onChange={(e) => setNom(e.target.value)} placeholder="Prénom N." required maxLength={120} autoComplete="name" />
          </div>
        </div>
        <div className="au-ch">
          <label htmlFor="email">E-mail</label>
          <div className="au-in">
            <input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="vous@exemple.com" required autoComplete="email" />
          </div>
          <small>Jamais utilisé pour se connecter.</small>
        </div>
        <div className="au-ch">
          <label htmlFor="libelle">Nom de cet appareil</label>
          <div className="au-in">
            <input id="libelle" value={libelle} onChange={(e) => setLibelle(e.target.value)} required maxLength={120} />
          </div>
        </div>
        <ul className="au-li">
          <li>
            <span className="n">1</span>
            <span>
              <b>Créer la passkey de cet appareil</b> — Windows Hello, Touch ID ou une clé.
            </span>
          </li>
          <li>
            <span className="n">2</span>
            <span>
              <b>Lier votre téléphone</b> — le second appareil, obligatoire en production.
            </span>
          </li>
          <li>
            <span className="n">3</span>
            <span>
              <b>Noter vos codes de secours</b> — affichés une seule fois.
            </span>
          </li>
        </ul>
        <button type="submit" className="au-b" disabled={enCours}>
          {enCours ? (
            "En attente de votre appareil…"
          ) : (
            <>
              <Icone nom="key-round" /> Créer ma passkey
            </>
          )}
        </button>
      </form>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      <p className="au-n">
        Déjà un espace ? <Link href="/connexion">Se connecter</Link>
      </p>
    </Entree>
  );
}
