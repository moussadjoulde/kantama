"use client";
// Rejoindre un espace (équipe, lot B) : la personne invitée ouvre le lien reçu (/invitation?code=…), crée SON
// compte avec SA passkey, sans mot de passe, comme à l'inscription. Ensuite elle attend : un gestionnaire compare
// avec elle le code à 6 chiffres affiché ici et approuve avec sa passkey (components/session.tsx, écran d'attente).

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { Entree } from "@/components/Entree";
import { Icone } from "@/components/Icone";
import { api } from "@/lib/api";
import { creerPasskey, PasskeyAnnulee, passkeysDisponibles } from "@/lib/webauthn";

type Apercu = { espace: { slug: string; nom: string }; par: string | null; nom: string | null; expire_le: number };

function libelleParDefaut(): string {
  if (typeof navigator === "undefined") return "Cet ordinateur";
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/Android/.test(ua)) return "Téléphone Android";
  if (/Mac OS X/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "PC Windows";
  return "Cet ordinateur";
}

function Rejoindre() {
  const router = useRouter();
  const params = useSearchParams();
  const [code, setCode] = useState(params.get("code") ?? "");
  const [apercu, setApercu] = useState<Apercu | null>(null);
  const [nom, setNom] = useState("");
  const [email, setEmail] = useState("");
  const [libelle, setLibelle] = useState(libelleParDefaut);
  const [enCours, setEnCours] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);

  async function consulter(c: string) {
    setErreur(null);
    try {
      const a = await api.post<Apercu>("/v1/invitations/consulter", { code: c });
      setApercu(a);
      if (a.nom && !nom) setNom(a.nom);
    } catch (e) {
      setApercu(null);
      setErreur(e instanceof Error ? e.message : "Invitation illisible.");
    }
  }
  useEffect(() => {
    if (params.get("code")) consulter(params.get("code")!);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function creer(e: React.FormEvent) {
    e.preventDefault();
    setErreur(null);
    if (!passkeysDisponibles()) {
      setErreur("Ce navigateur ne gère pas les passkeys. Utilisez un navigateur récent.");
      return;
    }
    setEnCours(true);
    try {
      const o = await api.post<{ defi_id: string; options: Record<string, unknown> }>("/v1/invitations/options", { code, nom, email, libelle });
      const credential = await creerPasskey(o.options);
      await api.post("/v1/invitations/verifier", { defi_id: o.defi_id, credential });
      router.replace("/");
    } catch (err) {
      setErreur(err instanceof PasskeyAnnulee ? "Création annulée sur l'appareil : aucun compte n'a été créé." : err instanceof Error ? err.message : "Création impossible.");
      setEnCours(false);
    }
  }

  return (
    <Entree inscription>
      <h1>Rejoindre un espace</h1>
      <p className="au-s">
        {apercu ? (
          <>
            {apercu.par ?? "Un membre"} vous invite dans l&apos;espace <b>{apercu.espace.nom}</b>. Aucun mot de passe : votre appareil crée votre passkey.
          </>
        ) : (
          "Saisissez le code d'invitation reçu."
        )}
      </p>
      {apercu ? (
        <form onSubmit={creer}>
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
                <b>Lire votre code d&apos;approbation</b> à la personne qui vous invite : elle approuve avec sa passkey.
              </span>
            </li>
            <li>
              <span className="n">3</span>
              <span>
                <b>Signer selon votre rôle</b> — les serveurs de l&apos;espace vous reconnaissent une fois l&apos;ordre d&apos;ajout signé.
              </span>
            </li>
          </ul>
          <button type="submit" className="au-b" disabled={enCours} data-rejoindre>
            {enCours ? (
              "En attente de votre appareil…"
            ) : (
              <>
                <Icone nom="key-round" /> Créer ma passkey et rejoindre
              </>
            )}
          </button>
        </form>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            consulter(code);
          }}
        >
          <div className="au-ch">
            <label htmlFor="code">Code d&apos;invitation</label>
            <div className="au-in">
              <input id="code" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="XXXX-XXXX-XXXX" required autoComplete="off" spellCheck={false} />
            </div>
          </div>
          <button type="submit" className="au-b">
            Continuer
          </button>
        </form>
      )}
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      <p className="au-n">
        Déjà membre ? <Link href="/connexion">Se connecter</Link>
      </p>
    </Entree>
  );
}

export default function PageInvitation() {
  return (
    <Suspense>
      <Rejoindre />
    </Suspense>
  );
}
