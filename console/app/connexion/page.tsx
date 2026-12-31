"use client";
// Connexion (planche v8 : C:connexion ; cadre et mesures du site public : docs/ecrans/site/connexion.py). Passkeys seulement ; aucune donnée avant authentification.
// Trois moyens (cet appareil, un téléphone à proximité, une clé de sécurité) ; l'adresse de l'espace sert
// au code de secours (« Appareil perdu ? »), qui ouvre UNE session sans passkey, le temps d'en ajouter une.
// Lot F (§44) : si l'espace a un fournisseur d'identité (SSO), « Continuer avec <fournisseur> » mène chez lui ; la
// session ainsi ouverte fait entrer, elle ne signe rien (les passkeys signent).

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { Entree } from "@/components/Entree";
import { Icone } from "@/components/Icone";
import { type HoteVue, MarqueEntree } from "@/components/MarqueEspace";
import { api } from "@/lib/api";
import { obtenirPasskey, PasskeyAnnulee, passkeysDisponibles } from "@/lib/webauthn";

const CLE_ESPACE = "kantama.espace";
const SLUG = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
type AnnonceSso = { sso: boolean; nom?: string; obligatoire?: boolean; desactive_formule?: boolean };

function nomAuthentificateur(): string {
  if (typeof navigator === "undefined") return "une passkey";
  const ua = navigator.userAgent;
  if (/Windows/.test(ua)) return "Windows Hello";
  if (/iPhone|iPad/.test(ua)) return "Face ID";
  if (/Mac OS X/.test(ua)) return "Touch ID";
  if (/Android/.test(ua)) return "l'empreinte de ce téléphone";
  return "une passkey";
}

function Connexion() {
  const router = useRouter();
  const params = useSearchParams();
  const suite = params.get("suite");
  const [enCours, setEnCours] = useState<string | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [espace, setEspace] = useState("");
  const [secours, setSecours] = useState(false);
  const [code, setCode] = useState("");
  const [aide, setAide] = useState(false);
  const [nom, setNom] = useState("une passkey");
  const [hote, setHote] = useState<HoteVue | null>(null);
  const [sso, setSso] = useState<AnnonceSso | null>(null);

  useEffect(() => {
    api.get<HoteVue>("/v1/hote").then(
      (h) => {
        setHote(h);
        if (!h.principal && h.espace) setEspace(h.espace.slug);
      },
      () => undefined,
    );
  }, []);

  useEffect(() => {
    setNom(nomAuthentificateur());
    const donne = params.get("espace");
    if (donne) return setEspace(donne.toLowerCase());
    try {
      setEspace(localStorage.getItem(CLE_ESPACE) ?? "");
    } catch {
      /* rien de retenu */
    }
  }, [params]);

  // Lot F : l'espace saisi (ou celui du domaine) propose-t-il un fournisseur d'identité ?
  const slug = espace.trim().toLowerCase();
  useEffect(() => {
    if (!SLUG.test(slug)) return setSso(null);
    let fini = false;
    const t = setTimeout(() => {
      api.get<AnnonceSso>(`/v1/sso/espace/${encodeURIComponent(slug)}`).then(
        (a) => !fini && setSso(a.sso ? a : null),
        () => !fini && setSso(null),
      );
    }, 250);
    return () => {
      fini = true;
      clearTimeout(t);
    };
  }, [slug]);

  function versFournisseur() {
    setEnCours("sso");
    try {
      localStorage.setItem(CLE_ESPACE, slug);
    } catch {
      /* sans stockage */
    }
    const dest = suite && suite.startsWith("/") && !suite.startsWith("//") ? suite : "/";
    window.location.assign(`/v1/sso/debut?espace=${encodeURIComponent(slug)}&suite=${encodeURIComponent(dest)}`);
  }

  const apres = () => {
    const dest = suite && suite.startsWith("/") && !suite.startsWith("//") ? suite : "/";
    // Lot E : sur un domaine personnalisé, « / » sans session redirige vers la connexion ; le routeur garderait
    // cette redirection en cache. Navigation complète : la console est rendue avec la session neuve.
    if (hote && !hote.principal) window.location.replace(dest);
    else router.replace(dest);
  };

  async function continuer(indice?: "hybrid" | "security-key") {
    setErreur(null);
    if (!passkeysDisponibles()) {
      setErreur("Ce navigateur ne gère pas les passkeys. Utilisez un navigateur récent (Chrome, Edge, Safari, Firefox).");
      return;
    }
    setEnCours(indice ?? "appareil");
    try {
      const o = await api.post<{ defi_id: string; options: Record<string, unknown> }>("/v1/session/options");
      // L'indice oriente la fenêtre du système (téléphone à proximité, clé de sécurité) ; il ne change rien à la vérification.
      const credential = await obtenirPasskey(indice ? { ...o.options, hints: [indice] } : o.options);
      await api.post("/v1/session/verifier", { defi_id: o.defi_id, credential });
      apres();
    } catch (e) {
      setErreur(e instanceof PasskeyAnnulee ? "Connexion annulée sur l'appareil." : e instanceof Error ? e.message : "Connexion impossible.");
      setEnCours(null);
    }
  }

  async function avecCode(e: React.FormEvent) {
    e.preventDefault();
    setErreur(null);
    setEnCours("code");
    try {
      await api.post("/v1/session/secours", { espace: espace.trim().toLowerCase(), code });
      try {
        localStorage.setItem(CLE_ESPACE, espace.trim().toLowerCase());
      } catch {
        /* sans stockage */
      }
      router.replace("/appareils?ajout=1");
    } catch (err) {
      setErreur(err instanceof Error ? err.message : "Code refusé.");
      setEnCours(null);
    }
  }

  function envoyer(e: React.FormEvent) {
    if (secours) return avecCode(e);
    e.preventDefault();
    try {
      if (espace.trim()) localStorage.setItem(CLE_ESPACE, espace.trim().toLowerCase());
    } catch {
      /* sans stockage */
    }
    continuer();
  }

  return (
    <Entree>
      <MarqueEntree hote={hote} />
      <h1>Bon retour</h1>
      <p className="au-s">Connectez-vous à votre espace</p>
      <div className="au-pile">
        {sso && !sso.desactive_formule ? (
          <button type="button" className="au-m" onClick={versFournisseur} disabled={!!enCours} data-sso={sso.nom}>
            <Icone nom="building-2" />
            {enCours === "sso" ? `Ouverture de ${sso.nom}…` : `Continuer avec ${sso.nom}`}
          </button>
        ) : null}
        {sso?.obligatoire ? (
          <p className="au-n" style={{ margin: 0, fontSize: 13 }} data-sso-obligatoire>
            Dans cet espace, les membres entrent par {sso.nom} ; la passkey sert ensuite à signer.
          </p>
        ) : null}
        <button type="button" className="au-m" onClick={() => continuer()} disabled={!!enCours}>
          <Icone nom="key-round" />
          {enCours === "appareil" ? "En attente de votre appareil…" : `Continuer avec ${nom}`}
        </button>
        <button type="button" className="au-m" onClick={() => continuer("hybrid")} disabled={!!enCours}>
          <Icone nom="smartphone" />
          {enCours === "hybrid" ? "En attente du téléphone…" : "Continuer avec le téléphone"}
        </button>
        <button type="button" className="au-m" onClick={() => continuer("security-key")} disabled={!!enCours}>
          <Icone nom="usb" />
          {enCours === "security-key" ? "En attente de la clé…" : "Continuer avec une clé de sécurité"}
        </button>
      </div>
      <div className="au-ou">
        <i />
        <span>ou</span>
        <i />
      </div>
      <form onSubmit={envoyer}>
        <div>
          <div className="au-lr">
            <label htmlFor="espace">Adresse de l&apos;espace</label>
            <a href="#oubli" onClick={(e) => (e.preventDefault(), setAide((x) => !x))}>
              Espace oublié ?
            </a>
          </div>
          <div className="au-in">
            <input id="espace" value={espace} onChange={(e) => setEspace(e.target.value.toLowerCase())} placeholder="votre-espace" autoComplete="off" spellCheck={false}
              pattern="[a-z0-9][a-z0-9\-]{1,30}[a-z0-9]" required={secours} />
            <span className="au-suf">.kantama.app</span>
          </div>
        </div>
        {aide ? <p className="k-ok">Inutile de vous en souvenir : votre passkey sait quel espace elle ouvre. Choisissez un des moyens ci-dessus.</p> : null}
        {secours ? (
          <div>
            <div className="au-lr">
              <label htmlFor="code">Code de secours</label>
            </div>
            <div className="au-in">
              <input id="code" value={code} onChange={(e) => setCode(e.target.value)} placeholder="xxxxx-xxxxx" autoComplete="one-time-code" spellCheck={false} required />
            </div>
          </div>
        ) : null}
        <button type="submit" className="au-b" disabled={!!enCours}>
          {enCours === "code" ? "Vérification…" : "Continuer"}
        </button>
      </form>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {hote && !hote.principal ? (
        <p className="au-n" data-arrivee-aide>
          Premier passage sur ce domaine ? Ouvrez-le depuis la console principale (Domaine et marque) : votre appareil y crée sa passkey.
        </p>
      ) : (
        <p className="au-n">
          Pas encore d&apos;espace ? <Link href="/inscription">Créer un espace</Link>
        </p>
      )}
      {sso?.desactive_formule ? (
        <p className="au-n" data-sso-pont>
          Pas encore de passkey ?{" "}
          <a href="#sso" onClick={(e) => (e.preventDefault(), versFournisseur())}>
            Entrer par {sso.nom} pour en créer une
          </a>
        </p>
      ) : null}
      <p className="au-n au-n2">
        Appareil perdu ?{" "}
        <a href="#secours" onClick={(e) => (e.preventDefault(), setSecours((x) => !x))}>
          {secours ? "Revenir aux passkeys" : "Utiliser un code de secours"}
        </a>
      </p>
    </Entree>
  );
}

export default function PageConnexion() {
  return (
    <Suspense>
      <Connexion />
    </Suspense>
  );
}
