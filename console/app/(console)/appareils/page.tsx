"use client";
// Appareils et passkeys (planche v8 : C:appareils, C:appareil-ajout, C:appareil-retrait).
//
// Chaque agent garde SA liste de confiance : il ne la change que sur ordre signé. Ajouter un appareil
// = créer sa passkey ici, puis préparer pour chaque agent l'ordre core.trust.add, signé par deux appareils
// qu'il connaît déjà. Retirer une passkey = la couper au central (confirmation forte, jamais la dernière),
// puis signer pour chaque agent l'ordre core.trust.remove que la console prépare. Qui connaît quoi est lu
// dans le journal et les résultats signés des agents (/v1/confiance/agents), jamais supposé.

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Icone } from "@/components/Icone";
import { Empreinte, Enclos } from "@/components/marque";
import { Fantome, Panneau, Pastille, TableauAttente, Titre } from "@/components/planche";
import { LogoPlateforme } from "@/components/Plateforme";
import { useSession } from "@/components/session";
import { api, ErreurApi, type EvenementJournal, type PasskeyVue, type ProjetVue } from "@/lib/api";
import { confirmer } from "@/lib/confirmation";
import { useFlux } from "@/lib/flux";
import { idCourt } from "@/lib/ordre";
import { quand } from "@/lib/vue";
import { QrCode } from "@/components/QrCode";
import { creerPasskey, PasskeyAnnulee, passkeysDisponibles } from "@/lib/webauthn";
import "../agents/agents.css";

type Demande = { signees: number; requises: number; expire_le: number; signataires: string[] } | null;
type Passkey = PasskeyVue & { retrait?: Demande; suspendue_le?: number | null; reactivation?: Demande };
/** App mobile : liaison d'un téléphone (serveur/kantama_central/routes_mobile.py). */
type Liaison = {
  id: string; etat: "attente" | "scannee" | "approuvee" | "terminee" | "refusee" | "expiree"; expire_le: number;
  libelle: string | null; plateforme: string | null; code: string | null; approuvee_par: string | null; passkey: string | null;
  ticket?: string; central?: string; qr?: string;
};
type ConfianceAgent = { agent: string; hote: string; projet: string | null; dernier_signe: number | null; passkeys: string[]; a_jour: boolean };
type Codes = { total: number; restants: number; cree_le: number | null; utilises: { rang: number; le: number }[] };
type OrdrePrepare = { id: string; projet: string; agent: string; hote: string };
type Preparation = { ordres: OrdrePrepare[]; sans_ordre: { projet: string; hote: string; raison: string }[] };
const ALGS: Record<number, string> = { [-7]: "ES256", [-257]: "RS256" };

async function lireJournal(): Promise<EvenementJournal[]> {
  const tout: EvenementJournal[] = [];
  let apres = 0;
  for (let i = 0; i < 40; i++) {
    const page = await api.get<EvenementJournal[]>(`/v1/journal?apres=${apres}&limite=500`);
    tout.push(...page);
    if (page.length < 500) break;
    apres = page[page.length - 1].seq;
  }
  return tout;
}

/** Type d'appareil lu dans le nom donné par le membre (rien d'autre ne le dit). */
function typeAppareil(libelle: string): { icone: string; type: string } {
  if (/iphone|android|t[ée]l[ée]phone|pixel|galaxy|smartphone/i.test(libelle)) return { icone: "smartphone", type: "téléphone" };
  if (/ipad|tablette/i.test(libelle)) return { icone: "smartphone", type: "tablette" };
  if (/cl[ée]|yubikey|titan|usb/i.test(libelle)) return { icone: "usb", type: "clé de sécurité" };
  if (/pc|mac|ordinateur|laptop|windows|linux/i.test(libelle)) return { icone: "laptop", type: "ordinateur" };
  return { icone: "key-round", type: "—" };
}

function libelleParDefaut(): string {
  if (typeof navigator === "undefined") return "Nouvel appareil";
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/Android/.test(ua)) return "Téléphone Android";
  if (/Mac OS X/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "PC Windows";
  return "Nouvel appareil";
}

function OrdresPrepares({ p, verbe }: { p: Preparation; verbe: string }) {
  const router = useRouter();
  return (
    <>
      {p.ordres.map((o) => (
        <div className="st-l" key={o.id}>
          <Enclos part={1} taille={20} etat="attente" />
          <div>
            <b>
              {verbe} · {o.hote}
            </b>
            <span>
              {o.projet} · ordre {idCourt(o.id)} · à signer dans les 5 minutes
            </span>
          </div>
          <button type="button" className="bt sec-bleu" onClick={() => router.push(`/appareils?ordre=${encodeURIComponent(o.id)}`, { scroll: false })}>
            Relire et signer
          </button>
        </div>
      ))}
      {p.sans_ordre.map((x) => (
        <div className="st-l" key={x.projet}>
          <Enclos taille={20} etat="expire" />
          <div>
            <b>{x.hote}</b>
            <span className="ambre">{x.raison}</span>
          </div>
        </div>
      ))}
    </>
  );
}


// ── C:appareil-ajout, avec l'app Kantama du téléphone (planche M:lier) ──────
// Le QR porte l'adresse du central et un ticket à usage unique (5 min). Le téléphone qui le scanne reçoit un
// code d'appairage : le MÊME s'affiche ici ; on l'approuve avec la passkey de cet ordinateur ; alors
// seulement le téléphone crée SA passkey. Les agents ne la connaissent qu'après core.trust.add.
function LiaisonTelephone({ liaison, enCours }: { liaison: Liaison; enCours: boolean }) {
  const [t, setT] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const i = setInterval(() => setT(Date.now() / 1000), 1000);
    return () => clearInterval(i);
  }, []);
  const reste = Math.max(0, Math.floor(liaison.expire_le - t));
  const code = liaison.code ? `${liaison.code.slice(0, 3)} ${liaison.code.slice(3)}` : null;
  if (liaison.etat === "attente") {
    return (
      <>
        <div className="lb">Avec votre téléphone</div>
        <div className="qr-l" data-liaison={liaison.qr} style={{ marginTop: 0 }}>
          {liaison.qr ? <QrCode texte={liaison.qr} grand libelle="QR code de liaison du téléphone" /> : null}
          <span>
            Ouvrez l&apos;app Kantama sur le téléphone et scannez ce code. Il ne sert qu&apos;une fois et expire dans {Math.floor(reste / 60)}:{String(reste % 60).padStart(2, "0")}.
          </span>
        </div>
        <dl className="pr">
          <div>
            <dt>Adresse</dt>
            <dd className="mono">{liaison.central}</dd>
          </div>
          <div>
            <dt>Code à saisir à la main</dt>
            <dd className="mono">{liaison.ticket}</dd>
          </div>
        </dl>
      </>
    );
  }
  return (
    <>
      <div className="lb">Le nouvel appareil</div>
      <dl className="pr">
        <div>
          <dt>Nom</dt>
          <dd>{liaison.libelle ?? "—"}</dd>
        </div>
        <div>
          <dt>Demandé depuis</dt>
          <dd>app Kantama · {liaison.plateforme === "android" ? "Android" : liaison.plateforme === "ios" ? "iOS" : "—"}</dd>
        </div>
        <div>
          <dt>Code d&apos;appairage</dt>
          <dd className="mono" data-code-appairage={liaison.code ?? ""}>{code ?? "—"}</dd>
        </div>
      </dl>
      {liaison.etat === "scannee" ? (
        <div className="av-b">
          <b>Vérifiez sur le téléphone</b>
          <span>Le code {code} doit s&apos;afficher sur le téléphone. Si vous n&apos;êtes pas à l&apos;origine de cette demande, refusez.</span>
        </div>
      ) : liaison.etat === "approuvee" ? (
        <div className="av-b">
          <b>Approuvé{liaison.approuvee_par ? ` par ${liaison.approuvee_par}` : ""}</b>
          <span>Le téléphone crée maintenant sa passkey (Face ID ou empreinte). {enCours ? "" : "Ce panneau se met à jour seul."}</span>
        </div>
      ) : null}
    </>
  );
}

// ── C:appareil-ajout ────────────────────────────────────────────────────────
function TiroirAjout({ agents, onFermer, recharger }: { agents: number; onFermer: () => void; recharger: () => void }) {
  const [libelle, setLibelle] = useState(libelleParDefaut);
  // Lot F : créée depuis une session SSO, la passkey attend une approbation (en_attente, code à lire au gestionnaire).
  const [cree, setCree] = useState<{ id: string; libelle: string; alg?: number; en_attente?: boolean; code?: string | null } | null>(null);
  const [prep, setPrep] = useState<Preparation | null>(null);
  const [enCours, setEnCours] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);
  const [liaison, setLiaison] = useState<Liaison | null>(null);
  const telephone = liaison !== null;

  async function lierTelephone() {
    setErreur(null);
    setEnCours(true);
    try {
      setLiaison(await api.post<Liaison>("/v1/liaisons"));
    } catch (err) {
      setErreur(err instanceof Error ? err.message : "Liaison impossible.");
    } finally {
      setEnCours(false);
    }
  }

  const liaisonId = liaison?.id;
  const relireLiaison = useCallback(async () => {
    if (!liaisonId) return;
    try {
      const l = await api.get<Liaison>(`/v1/liaisons/${encodeURIComponent(liaisonId)}`);
      setLiaison((avant) => (avant ? { ...avant, ...l } : l));
      if (l.etat === "terminee" && l.passkey) {
        const toutes = await api.get<PasskeyVue[]>("/v1/passkeys");
        const pk = toutes.find((x) => x.id.startsWith(l.passkey as string));
        if (pk) setCree({ id: pk.id, libelle: pk.libelle, alg: pk.alg });
        recharger();
      }
    } catch {
      /* nouvel essai au prochain tour */
    }
  }, [liaisonId, recharger]);
  const etatLiaison = liaison?.etat;
  useEffect(() => {
    if (!liaisonId || etatLiaison === "terminee" || etatLiaison === "refusee" || etatLiaison === "expiree") return;
    const i = setInterval(relireLiaison, 1500);
    return () => clearInterval(i);
  }, [liaisonId, etatLiaison, relireLiaison]);
  useFlux((e) => {
    if (e.type.startsWith("liaison.") && e.data.liaison === liaisonId) relireLiaison();
  });

  async function approuverLiaison() {
    if (!liaison) return;
    setEnCours(true);
    setErreur(null);
    try {
      const confirmation = await confirmer("liaison.approbation", liaison.id);
      const l = await api.post<Liaison>(`/v1/liaisons/${encodeURIComponent(liaison.id)}/approbation`, { confirmation });
      setLiaison((avant) => (avant ? { ...avant, ...l } : l));
    } catch (err) {
      setErreur(err instanceof PasskeyAnnulee ? "Signature annulée : le téléphone n'est pas lié." : err instanceof Error ? err.message : "Approbation impossible.");
    } finally {
      setEnCours(false);
    }
  }

  async function refuserLiaison() {
    if (!liaison) return;
    setEnCours(true);
    try {
      const l = await api.post<Liaison>(`/v1/liaisons/${encodeURIComponent(liaison.id)}/refus`);
      setLiaison((avant) => (avant ? { ...avant, ...l } : l));
    } catch (err) {
      setErreur(err instanceof Error ? err.message : "Refus impossible.");
    } finally {
      setEnCours(false);
    }
  }

  async function creer(e: React.FormEvent) {
    e.preventDefault();
    setErreur(null);
    if (!passkeysDisponibles()) return setErreur("Ce navigateur ne gère pas les passkeys.");
    setEnCours(true);
    try {
      const o = await api.post<{ defi_id: string; options: Record<string, unknown> }>("/v1/passkeys/options", { libelle });
      const credential = await creerPasskey(o.options);
      const r = await api.post<{ id: string; libelle: string; en_attente?: boolean; code?: string | null }>("/v1/passkeys/verifier", { defi_id: o.defi_id, credential });
      setCree(r);
      recharger();
    } catch (err) {
      setErreur(err instanceof PasskeyAnnulee ? "Ajout annulé sur l'appareil : rien n'a été enregistré." : err instanceof Error ? err.message : "Ajout impossible.");
    } finally {
      setEnCours(false);
    }
  }

  async function approuverMoiMeme() {
    if (!cree) return;
    setEnCours(true);
    setErreur(null);
    try {
      const confirmation = await confirmer("passkey.approbation", cree.id);
      await api.post(`/v1/passkeys/${encodeURIComponent(cree.id)}/approbation`, { confirmation });
      setCree({ ...cree, en_attente: false, code: null });
      recharger();
    } catch (err) {
      setErreur(err instanceof PasskeyAnnulee ? "Confirmation annulée : l'appareil reste en attente." : err instanceof Error ? err.message : "Approbation impossible.");
    } finally {
      setEnCours(false);
    }
  }

  async function diffuser() {
    if (!cree) return;
    setEnCours(true);
    setErreur(null);
    try {
      setPrep(await api.post<Preparation>(`/v1/passkeys/${encodeURIComponent(cree.id)}/diffusion`));
    } catch (err) {
      setErreur(err instanceof Error ? err.message : "Préparation impossible.");
    } finally {
      setEnCours(false);
    }
  }

  return (
    <>
      <div className="vl" onClick={() => !enCours && onFermer()} />
      <aside className="ti" style={{ width: 480 }} role="dialog" aria-modal="true" aria-labelledby="aj-titre">
        <div className="ti-h">
          <Enclos part={cree ? 1 : 0.81} taille={72} etat={cree ? "signe" : "vous"} />
          <div className="ti-ht">
            <span className="t3">Ajouter un appareil de confiance</span>
            <h2 id="aj-titre">{telephone && !cree ? (liaison?.libelle ? `Lier « ${liaison.libelle} »` : "Lier un téléphone") : `Ajouter « ${cree?.libelle ?? (libelle || "…")} »`}</h2>
            <span className="pas">
              <Pastille icone="users">2 signatures</Pastille>
              <Pastille icone="server">{agents ? `${agents} agent${agents > 1 ? "s" : ""}` : "aucun agent"}</Pastille>
            </span>
          </div>
          <button type="button" className="dt-x" aria-label="Fermer" onClick={onFermer} disabled={enCours}>
            <Icone nom="x" />
          </button>
        </div>
        <div className="ti-c">
          {!cree && liaison ? (
            <LiaisonTelephone liaison={liaison} enCours={enCours} />
          ) : !cree ? (
            <form onSubmit={creer} className="ch" id="aj-form" style={{ gap: 10 }}>
              <label htmlFor="pk-libelle">Nom de l&apos;appareil</label>
              <span className="ag-saisie">
                <input id="pk-libelle" value={libelle} onChange={(e) => setLibelle(e.target.value)} required maxLength={120} style={{ fontFamily: "var(--sans)", letterSpacing: 0 }} />
              </span>
              <small>Le navigateur proposera cet appareil (Windows Hello, Touch ID…), un téléphone à proximité ou une clé de sécurité. La clé privée ne quitte jamais l&apos;appareil.</small>
              <button type="button" className="bt disc" style={{ alignSelf: "flex-start", paddingLeft: 0 }} onClick={lierTelephone} disabled={enCours}>
                <Icone nom="qr-code" />
                Lier un téléphone avec l&apos;app Kantama
              </button>
            </form>
          ) : (
            <>
              <div className="lb">Le nouvel appareil</div>
              <dl className="pr">
                <div>
                  <dt>Nom</dt>
                  <dd>{cree.libelle}</dd>
                </div>
                <div>
                  <dt>Identifiant de la passkey</dt>
                  <dd className="mono">{idCourt(cree.id)}</dd>
                </div>
                <div>
                  <dt>Ajouté au central</dt>
                  {cree.en_attente ? (
                    <dd data-en-attente>
                      en attente d&apos;approbation · code <b className="mono" data-code-passkey>{cree.code}</b>
                    </dd>
                  ) : (
                    <dd>maintenant · il peut se connecter à la console</dd>
                  )}
                </div>
              </dl>
            </>
          )}
          {telephone && !cree ? null : <div className="av-b">
            <b>{cree?.en_attente ? "Cet appareil ne compte pas encore" : cree ? "Les agents ne le connaissent pas encore" : "Vérifiez qui demande"}</b>
            <span>
              {cree?.en_attente
                ? "Vous êtes connecté par le fournisseur d'identité, qui ne prouve aucune passkey : cet appareil ne signe rien et n'est remis à aucun agent tant qu'il n'est pas approuvé. Lisez le code à un gestionnaire (il l'approuve depuis Membres), ou confirmez avec un autre de vos appareils."
                : cree
                ? "Chaque agent garde sa liste de confiance : il n'ajoutera cet appareil qu'en exécutant l'ordre core.trust.add, signé par deux appareils qu'il connaît déjà."
                : "Créez la passkey sur l'appareil que vous ajoutez. Si vous n'êtes pas à l'origine de cette demande, fermez ce panneau."}
            </span>
          </div>}
          <div className="lb">Signatures</div>
          <div className="st">
            <div className="st-l">
              <Enclos part={cree ? 1 : 0.81} taille={20} etat={cree ? "signe" : "vous"} />
              <div>
                <b>{telephone ? (liaison?.etat === "attente" ? "Le téléphone scanne le code" : "Vous, sur cet ordinateur") : "Création de la passkey"}</b>
                <span>
                  {telephone
                    ? cree
                      ? `passkey du téléphone créée${liaison?.approuvee_par ? ` · approuvée par ${liaison.approuvee_par}` : ""}`
                      : liaison?.etat === "attente"
                        ? "code à usage unique, 5 minutes"
                        : liaison?.etat === "scannee"
                          ? "comparez le code, puis signez l'ajout"
                          : "approuvé · le téléphone crée sa passkey"
                    : cree
                      ? "faite, sur cet appareil"
                      : "maintenant, sur cet appareil"}
                </span>
              </div>
            </div>
            {prep ? (
              <OrdresPrepares p={prep} verbe="Diffusion" />
            ) : (
              <>
                <div className="st-l">
                  <Enclos taille={20} etat="expire" />
                  <div>
                    <b>Deux appareils de confiance</b>
                    <span>signent l&apos;ordre core.trust.add de chaque agent</span>
                  </div>
                </div>
                <div className="st-l">
                  <Enclos taille={20} etat="expire" />
                  <div>
                    <b>Diffusion {agents ? `aux ${agents} agent${agents > 1 ? "s" : ""}` : "aux agents"}</b>
                    <span>dès la seconde signature vérifiée</span>
                  </div>
                </div>
              </>
            )}
          </div>
          {liaison?.etat === "refusee" || liaison?.etat === "expiree" ? (
            <p className="k-err" role="alert">
              <Icone nom="alert-triangle" />
              {liaison.etat === "refusee" ? "Liaison refusée : le téléphone n'est pas lié." : "Le code a expiré : affichez-en un nouveau."}
            </p>
          ) : null}
          {erreur ? (
            <p className="k-err" role="alert">
              <Icone nom="alert-triangle" />
              {erreur}
            </p>
          ) : null}
        </div>
        <div className="ti-f">
          {!cree && telephone ? (
            liaison?.etat === "scannee" ? (
              <>
                <button type="button" className="bt sec grand un-tiers" onClick={refuserLiaison} disabled={enCours}>
                  Refuser
                </button>
                <button type="button" className="bt bleu grand deux-tiers" onClick={approuverLiaison} disabled={enCours}>
                  <Empreinte />
                  {enCours ? "En attente de la passkey…" : "Signer l'ajout"}
                </button>
              </>
            ) : liaison?.etat === "refusee" || liaison?.etat === "expiree" ? (
              <>
                <button type="button" className="bt sec grand un-tiers" onClick={onFermer} disabled={enCours}>
                  Fermer
                </button>
                <button type="button" className="bt sec grand deux-tiers" onClick={lierTelephone} disabled={enCours}>
                  <Icone nom="qr-code" />
                  Afficher un nouveau code
                </button>
              </>
            ) : (
              <button type="button" className="bt sec grand un-tiers" onClick={onFermer} disabled={enCours}>
                Annuler
              </button>
            )
          ) : !cree ? (
            <>
              <button type="button" className="bt sec grand un-tiers" onClick={onFermer} disabled={enCours}>
                Annuler
              </button>
              <button type="submit" form="aj-form" className="bt sec grand deux-tiers" disabled={enCours || !libelle.trim()}>
                <Icone nom="key-round" />
                {enCours ? "En attente de l'appareil…" : "Créer la passkey"}
              </button>
            </>
          ) : (
            <>
              <button type="button" className="bt sec grand un-tiers" onClick={onFermer} disabled={enCours}>
                Fermer
              </button>
              {cree.en_attente ? (
                <button type="button" className="bt sec-bleu grand deux-tiers" onClick={approuverMoiMeme} disabled={enCours} data-approuver-moi>
                  <Empreinte />
                  {enCours ? "En attente de l'autre appareil…" : "Confirmer avec un autre de mes appareils"}
                </button>
              ) : !prep && agents ? (
                <button type="button" className="bt sec-bleu grand deux-tiers" onClick={diffuser} disabled={enCours}>
                  <Empreinte />
                  {enCours ? "Préparation…" : "Préparer l'ajout chez les agents"}
                </button>
              ) : null}
            </>
          )}
        </div>
        <p className="ti-n">Un appareil n&apos;est de confiance pour un agent qu&apos;après deux signatures d&apos;appareils qu&apos;il connaît déjà.</p>
      </aside>
    </>
  );
}

// ── C:appareil-retrait ──────────────────────────────────────────────────────
type EtatRetrait = { possible: boolean; requises: number; restantes: { id: string; libelle: string; cet_appareil: boolean }[]; demande: Demande };

function ModaleRetrait({ pk, agents, onFermer, recharger }: { pk: Passkey; agents: number; onFermer: () => void; recharger: () => void }) {
  const [etat, setEtat] = useState<EtatRetrait | null>(null);
  const [fini, setFini] = useState<Preparation | null>(null);
  const [enCours, setEnCours] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);
  // Une fois retirée, la passkey n'existe plus au central : son état n'a plus à être relu.
  const lire = useCallback(
    () => api.get<EtatRetrait>(`/v1/passkeys/${encodeURIComponent(pk.id)}/retrait`).then(setEtat, (e) => !(e instanceof ErreurApi && e.statut === 404) && setErreur(e instanceof Error ? e.message : "État illisible.")),
    [pk.id],
  );
  useEffect(() => {
    lire();
  }, [lire]);
  useFlux((e) => {
    if (e.type.startsWith("passkey.")) lire();
  });

  async function signer() {
    setEnCours(true);
    setErreur(null);
    try {
      const confirmation = await confirmer("passkey.retrait", pk.id);
      const r = await api.post<{ retiree: boolean; demande: Demande } & Preparation>(`/v1/passkeys/${encodeURIComponent(pk.id)}/retrait`, { confirmation });
      if (r.retiree) {
        setFini(r);
        recharger();
      } else await lire();
    } catch (e) {
      setErreur(e instanceof PasskeyAnnulee ? "Signature annulée : rien n'a été retiré." : e instanceof Error ? e.message : "Retrait impossible.");
    } finally {
      setEnCours(false);
    }
  }

  const signees = etat?.demande?.signees ?? 0;
  const requises = etat?.demande?.requises ?? etat?.requises ?? 1;
  const moi = etat?.restantes.find((x) => x.cet_appareil);
  return (
    <>
      <div className="vl" onClick={() => !enCours && onFermer()} />
      <div className="mo" style={{ width: 540 }} role="dialog" aria-modal="true" aria-labelledby="rt-titre">
        <div className="mo-h">
          <Icone nom="key-round" />
          <b id="rt-titre">{fini ? `« ${pk.libelle} » est retirée` : `Retirer la passkey « ${pk.libelle} » ?`}</b>
          <button type="button" className="dt-x" aria-label="Fermer" onClick={onFermer} disabled={enCours}>
            <Icone nom="x" />
          </button>
        </div>
        <div className="mo-c">
          {fini ? (
            <>
              <p className="gc-p">
                Elle ne peut plus ouvrir de session ni signer d&apos;ordre dans la console. Chaque agent l&apos;oubliera en exécutant l&apos;ordre core.trust.remove ci-dessous : signez-les
                maintenant (5 minutes).
              </p>
              <div className="st">
                <OrdresPrepares p={fini} verbe="Retrait" />
                {fini.ordres.length === 0 && fini.sans_ordre.length === 0 ? (
                  <div className="st-l">
                    <Enclos taille={20} etat="expire" />
                    <div>
                      <b>Aucun agent approuvé</b>
                      <span>rien à signer</span>
                    </div>
                  </div>
                ) : null}
              </div>
            </>
          ) : (
            <>
              <p className="gc-p">
                {agents ? `Les ${agents} agent${agents > 1 ? "s" : ""} oublieront cette clé` : "Les agents l'oublieront"} dès que vous aurez signé l&apos;ordre de retrait préparé pour chacun :
                elle ne pourra plus signer aucun ordre. Ses sessions ouvertes dans la console sont fermées.
              </p>
              <div className="lb">Il vous restera</div>
              {(etat?.restantes ?? []).map((x) => (
                <div className="gc-kv" key={x.id}>
                  <span>
                    <Icone nom={typeAppareil(x.libelle).icone} />
                    {x.libelle}
                  </span>
                  <span className="t3">{x.cet_appareil ? "cet appareil" : ""}</span>
                </div>
              ))}
              <div className="av-b">
                <b>Jamais la dernière</b>
                <span>
                  Une passkey ne peut pas être retirée s&apos;il n&apos;en reste qu&apos;une. {requises > 1 ? `Avec ${etat?.restantes.length ?? 0} restantes, deux appareils signent ce retrait ; ` : "Un appareil restant signe ce retrait ; "}
                  la passkey retirée ne compte pas.
                </span>
              </div>
              <div className="st">
                {Array.from({ length: requises }, (_, i) => {
                  const fait = i < signees;
                  const premier = i === signees;
                  return (
                    <div className="st-l" key={i}>
                      <Enclos part={fait ? 1 : premier ? 0.9 : 0} taille={20} etat={fait ? "signe" : premier ? "vous" : "expire"} />
                      <div>
                        <b>{fait ? etat?.demande?.signataires[i] : premier ? `Vous, sur ${pk.cet_appareil ? "un autre appareil" : moi ? `ce ${moi.libelle}` : "cet appareil"}` : (etat?.restantes.filter((x) => !x.cet_appareil).map((x) => x.libelle).join(" ou ") || "Un autre appareil")}</b>
                        <span>{fait ? "a signé" : i === 0 ? "première signature" : "seconde signature requise"}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
          {erreur ? (
            <p className="k-err" role="alert">
              <Icone nom="alert-triangle" />
              {erreur}
            </p>
          ) : null}
        </div>
        <div className="mo-f">
          <button type="button" className="bt sec" onClick={onFermer} disabled={enCours}>
            {fini ? "Fermer" : "Annuler"}
          </button>
          {fini ? null : (
            <button type="button" className={`bt bleu${enCours ? " ga-att" : ""}`} onClick={signer} disabled={enCours || !etat?.possible}>
              <Empreinte />
              {enCours ? "Signature…" : signees > 0 ? "Signer avec un autre appareil" : "Signer le retrait"}
            </button>
          )}
        </div>
      </div>
    </>
  );
}

// ── Codes de secours : montrés une seule fois ──────────────────────────────
function ModaleCodes({ codes, onFermer }: { codes: string[]; onFermer: () => void }) {
  return (
    <>
      <div className="vl" />
      <div className="mo" style={{ width: 520 }} role="dialog" aria-modal="true" aria-labelledby="cs-titre">
        <div className="mo-h">
          <Icone nom="life-buoy" />
          <b id="cs-titre">Vos 10 codes de secours</b>
        </div>
        <div className="mo-c">
          <p className="gc-p">Ils ne seront plus jamais affichés. Gardez-les hors de cet ordinateur. Chacun ouvre une seule session, le temps d&apos;ajouter un nouvel appareil ; il ne signe aucun ordre.</p>
          <div className="gc-codes">
            {codes.map((c) => (
              <span className="mono" key={c}>
                {c}
              </span>
            ))}
          </div>
        </div>
        <div className="mo-f">
          <button type="button" className="bt sec" onClick={() => navigator.clipboard?.writeText(codes.join("\n"))}>
            <Icone nom="copy" />
            Copier
          </button>
          <button type="button" className="bt sec" onClick={onFermer}>
            Je les ai notés
          </button>
        </div>
      </div>
    </>
  );
}

export default function Appareils() {
  const { projets, moi } = useSession();
  const [passkeys, setPasskeys] = useState<Passkey[] | null>(null);
  const [confiance, setConfiance] = useState<ConfianceAgent[]>([]);
  const [journal, setJournal] = useState<EvenementJournal[]>([]);
  const [codes, setCodes] = useState<Codes | null>(null);
  const [nouveauxCodes, setNouveauxCodes] = useState<string[] | null>(null);
  const [niveaux, setNiveaux] = useState<{ double: number; single: number } | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [ajout, setAjout] = useState(false);
  const [retrait, setRetrait] = useState<Passkey | null>(null);
  const [enCours, setEnCours] = useState(false);

  const recharger = useCallback(async () => {
    try {
      const [p, c, j, cs] = await Promise.all([
        api.get<Passkey[]>("/v1/passkeys"),
        api.get<ConfianceAgent[]>("/v1/confiance/agents"),
        lireJournal(),
        api.get<Codes>("/v1/codes-secours"),
      ]);
      setPasskeys(p);
      setConfiance(c);
      setJournal(j);
      setCodes(cs);
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Appareils illisibles.");
    }
  }, []);
  useEffect(() => {
    recharger();
    const ouvrir = new URLSearchParams(window.location.search).get("ajout");
    if (ouvrir) setAjout(true);
  }, [recharger]);
  useEffect(() => {
    if (!projets) return;
    Promise.all(projets.map((p) => api.get<ProjetVue>(`/v1/projets/${encodeURIComponent(p.nom)}`).catch(() => null))).then((l) => {
      const decl = l.flatMap((p) => p?.actions ?? []).filter((d) => !d.id.startsWith("core.trust."));
      setNiveaux({ double: decl.filter((d) => d.level === "double").length, single: decl.filter((d) => d.level === "single").length });
    });
  }, [projets]);
  useFlux((e) => {
    if (e.type.startsWith("passkey.") || e.type.startsWith("agent.") || e.type.startsWith("codes_secours.") || e.type === "ordre.execute") recharger();
  });

  // « Ajout signé par » : l'appareil de la session qui a ajouté chaque passkey (journal), la première étant la création du compte.
  const ajoutPar = useMemo(() => {
    const m = new Map<string, string>();
    for (const e of journal) {
      if (e.type === "espace.cree" && typeof e.data.passkey === "string") m.set(e.data.passkey, "création du compte");
      if (e.type === "passkey.ajoutee" && typeof e.data.passkey === "string") m.set(e.data.passkey, typeof e.data.via === "string" ? e.data.via : "—");
    }
    return m;
  }, [journal]);

  async function reactiver(p: Passkey) {
    setEnCours(true);
    setErreur(null);
    try {
      const confirmation = await confirmer("passkey.reactivation", p.id);
      const r = await api.post<{ reactivee: boolean; demande: Demande }>(`/v1/passkeys/${encodeURIComponent(p.id)}/reactivation`, { confirmation });
      if (!r.reactivee && r.demande) setErreur(`Réactivation de « ${p.libelle} » : ${r.demande.signees} sur ${r.demande.requises}. Confirmez avec un autre appareil de confiance.`);
      recharger();
    } catch (e) {
      setErreur(e instanceof PasskeyAnnulee ? "Signature annulée : la passkey reste suspendue." : e instanceof Error ? e.message : "Réactivation impossible.");
    } finally {
      setEnCours(false);
    }
  }

  async function regenerer() {
    setEnCours(true);
    setErreur(null);
    try {
      const confirmation = await confirmer("codes.regeneration", moi.id);
      const r = await api.post<{ codes: string[] }>("/v1/codes-secours", { confirmation });
      setNouveauxCodes(r.codes);
      recharger();
    } catch (e) {
      setErreur(e instanceof PasskeyAnnulee ? "Signature annulée : les codes n'ont pas changé." : e instanceof Error ? e.message : "Régénération impossible.");
    } finally {
      setEnCours(false);
    }
  }

  const nbAgents = confiance.length;
  const approuvees = passkeys?.filter((p) => !p.en_attente && !p.suspendue_le).length ?? 0;

  async function approuver(p: Passkey) {
    setEnCours(true);
    setErreur(null);
    try {
      const confirmation = await confirmer("passkey.approbation", p.id);
      await api.post(`/v1/passkeys/${encodeURIComponent(p.id)}/approbation`, { confirmation });
      recharger();
    } catch (e) {
      setErreur(e instanceof PasskeyAnnulee ? "Confirmation annulée : l'appareil reste en attente." : e instanceof Error ? e.message : "Approbation impossible.");
    } finally {
      setEnCours(false);
    }
  }
  const total = passkeys?.length ?? 0;
  const premier = (journal.find((e) => e.type === "espace.cree")?.data.passkey as string | undefined) ?? passkeys?.[0]?.id.slice(0, 16);

  return (
    <>
      <Titre h1="Appareils et passkeys" sous="Les seules clés que vos agents acceptent"
        droite={
          <button type="button" className="bt sec" onClick={() => setAjout(true)}>
            <Icone nom="plus" />
            Ajouter un appareil
          </button>
        } />

      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}

      <Panneau titre="Passkeys" droite={passkeys ? `${total} appareil${total > 1 ? "s" : ""} de confiance` : <Fantome>1 appareil de confiance</Fantome>} cls="gc-fixe">
        {passkeys === null ? (
          // Squelette : le tableau, une rangée par passkey que la session connaît déjà.
          <TableauAttente cls="tb gc-app" entetes={["Appareil", "Type", "Ajouté", "Dernier usage", "Ajout signé par", ""]} lignes={(moi.passkeys?.approuvees ?? 1) + (moi.passkeys?.en_attente ?? 0)} />
        ) : (
          <table className="tb gc-app">
            <thead>
              <tr>
                <th>Appareil</th>
                <th>Type</th>
                <th>Ajouté</th>
                <th>Dernier usage</th>
                <th>Ajout signé par</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {passkeys.map((p) => {
                const t = typeAppareil(p.libelle);
                return (
                  <tr key={p.id} id={`pk-${p.id.slice(0, 16)}`}>
                    <td>
                      <Icone nom={t.icone} />
                      <b>{p.libelle}</b> {p.cet_appareil ? <span className="pa">cet appareil</span> : null}
                      {p.domaine ? (
                        <span className="pa" data-pk-domaine>
                          {p.domaine}
                        </span>
                      ) : null}
                      {p.retrait ? (
                        <span className="pa bleu-t" title="Retrait en attente d'une autre signature">
                          retrait · {p.retrait.signees} sur {p.retrait.requises}
                        </span>
                      ) : null}
                      {p.en_attente ? (
                        <span className="pa ambre" title="Ajoutée depuis une session SSO : un gestionnaire l'approuve (code comparé)" data-pk-en-attente>
                          en attente · code {p.code}
                        </span>
                      ) : null}
                      {p.suspendue_le ? (
                        <span className="pa rouge" title="Suspendue après un ordre signalé depuis un autre appareil">
                          suspendue{p.reactivation ? ` · réactivation ${p.reactivation.signees} sur ${p.reactivation.requises}` : ""}
                        </span>
                      ) : null}
                    </td>
                    <td title={ALGS[p.alg] ?? String(p.alg)}>{t.type}</td>
                    <td className="mono">{new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "short" }).format(new Date(p.cree_le * 1000))}</td>
                    <td className="mono">{p.utilise_le ? quand(p.utilise_le) : "—"}</td>
                    <td>{ajoutPar.get(p.id.slice(0, 16)) ?? (p.id.startsWith(premier ?? "~") ? "création du compte" : "—")}</td>
                    <td>
                      {p.en_attente && approuvees > 0 ? (
                        <button type="button" className="bt sec-bleu" onClick={() => approuver(p)} disabled={enCours} title="Confirmez avec un autre de vos appareils déjà approuvés">
                          Approuver
                        </button>
                      ) : null}
                      {p.suspendue_le ? (
                        <button type="button" className="bt sec-bleu" onClick={() => reactiver(p)} disabled={enCours || p.cet_appareil} title="Deux autres appareils de confiance la réactivent">
                          Réactiver
                        </button>
                      ) : null}
                      <button type="button" className="bt disc" onClick={() => setRetrait(p)} disabled={total <= 1} title={total <= 1 ? "Jamais la dernière" : undefined}>
                        Retirer
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Panneau>

      <div className="gc-3 gc-grow">
        <Panneau titre="Règles de signature">
          {[
            ["lock", "Actions « double »", 2, niveaux ? `${niveaux.double} déclarée${niveaux.double > 1 ? "s" : ""}` : ""],
            ["flask-conical", "Actions « single »", 1, niveaux ? `${niveaux.single} déclarée${niveaux.single > 1 ? "s" : ""}` : ""],
            ["key-round", "Ajouter un appareil chez un agent", 2, "core.trust.add"],
            ["trash-2", "Retirer un appareil", Math.min(2, Math.max(1, total - 1)), "jamais le dernier"],
          ].map(([i, t, n, note]) => (
            <div className="gc-kv" key={t as string} title={note as string}>
              <span>
                <Icone nom={i as string} />
                {t}
              </span>
              <span className="gc-sig">
                {Array.from({ length: n as number }, (_, k) => (
                  <Enclos key={k} part={1} taille={12} etat="vous" />
                ))}
                {n} appareil{(n as number) > 1 ? "s" : ""}
              </span>
            </div>
          ))}
        </Panneau>
        <Panneau titre="Codes de secours">
          <p className="gc-p">Affichés une seule fois, à la création. Chacun ouvre une seule session, le temps d&apos;ajouter un nouvel appareil ; aucun ne signe d&apos;ordre.</p>
          <div className="gc-codes" id="codes">
            {codes && codes.total ? (
              Array.from({ length: codes.total }, (_, k) => (
                <span key={k} className={`mono${codes.utilises.some((u) => u.rang === k + 1) ? " use" : ""}`}>
                  •••• ••••
                </span>
              ))
            ) : null}
          </div>
          <div className="gc-bts">
            <span className="t3">{codes?.total ? `${codes.restants} restant${codes.restants > 1 ? "s" : ""} sur ${codes.total}` : "Aucun code pour l'instant"}</span>
            <button type="button" className="bt sec-bleu" onClick={regenerer} disabled={enCours}>
              {codes?.total ? "Régénérer" : "Créer les codes"}
            </button>
          </div>
        </Panneau>
        <Panneau titre="Agents qui connaissent ces passkeys">
          {confiance.length === 0 ? <p className="gc-p">Aucun agent approuvé pour l&apos;instant.</p> : null}
          {confiance.map((a) => {
            const nb = a.passkeys.length;
            const muet = !a.dernier_signe || Date.now() / 1000 - a.dernier_signe > 60;
            return (
              <div className="gc-kv" key={a.agent}>
                <span>
                  <LogoPlateforme id="serveur" taille={12} />
                  {a.hote}
                  {a.projet ? <span className="t4"> · {a.projet}</span> : null}
                </span>
                <span className="t3">
                  {a.a_jour && !muet ? (
                    `${nb} passkey${nb > 1 ? "s" : ""} · à jour`
                  ) : (
                    <span className="ambre">
                      {nb} passkey{nb > 1 ? "s" : ""} · {muet ? "agent muet" : "à mettre à jour"}
                    </span>
                  )}
                </span>
              </div>
            );
          })}
        </Panneau>
      </div>

      {ajout ? <TiroirAjout agents={nbAgents} onFermer={() => setAjout(false)} recharger={recharger} /> : null}
      {retrait ? <ModaleRetrait pk={retrait} agents={nbAgents} onFermer={() => setRetrait(null)} recharger={recharger} /> : null}
      {nouveauxCodes ? <ModaleCodes codes={nouveauxCodes} onFermer={() => setNouveauxCodes(null)} /> : null}
    </>
  );
}
