"use client";
// Authentification unique (lot F, docs/protocole-central-agent.md §44, décisions D164 et suivantes). Formule Entreprise.
// Fournisseur OIDC de l'espace (émetteur, client, secret chiffré au central et jamais relu, domaines e-mail),
// test de connexion réel, activation, provisionnement juste à temps, SSO obligatoire, retrait. Le SSO fait ENTRER
// dans la console ; seules les passkeys signent. Pièces des réglages existants (pn, tb, bt, ch), sans maquette.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { PanneauAttente } from "@/components/planche";
import { Enclos } from "@/components/marque";
import { useSession } from "@/components/session";
import { api, ErreurApi } from "@/lib/api";
import { confirmer } from "@/lib/confirmation";
import { useFlux } from "@/lib/flux";
import { PasskeyAnnulee } from "@/lib/webauthn";
import "../domaine/domaine.css";
import "./sso.css";

type Test = { ok: boolean; at: number; raison: string | null; email: string | null; sub: string | null; domaine_ok: boolean };
type Fournisseur = {
  nom: string; emetteur: string; client_id: string; secret_defini: boolean; domaines: string[];
  actif: boolean; obligatoire: boolean; provisionnement: boolean; session_duree_s: number;
  test: Test | null; test_valide: boolean; maj_le: number;
};
type SsoVue = {
  droit: boolean; formule: string; fige: boolean; gestionnaire: boolean; chiffrement: boolean;
  redirect_uris: string[]; duree_defaut_s: number; duree_bornes_s: [number, number];
  fournisseur: Fournisseur | null; membres_sans_passkey: { id: string; nom: string }[];
};

const DUREES: [number, string][] = [
  [3600, "1 heure"],
  [4 * 3600, "4 heures"],
  [8 * 3600, "8 heures"],
  [12 * 3600, "12 heures"],
  [24 * 3600, "24 heures"],
];
const jour = (t: number) => new Date(t * 1000).toLocaleString("fr-FR", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });

function message(e: unknown, defaut: string): string {
  if (e instanceof PasskeyAnnulee) return "Confirmation annulée sur l'appareil : rien n'a changé.";
  if (e instanceof ErreurApi && Array.isArray(e.detail?.erreurs)) {
    const champs = (e.detail.erreurs as { champ: string }[]).map((x) => x.champ.replace(/^body\./, "")).join(", ");
    return `${e.message} (${champs})`;
  }
  return e instanceof Error ? e.message : defaut;
}

function Copier({ texte }: { texte: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button type="button" className="dm-cp" aria-label={`Copier ${texte}`}
      onClick={() => navigator.clipboard?.writeText(texte).then(() => (setOk(true), setTimeout(() => setOk(false), 1500)), () => undefined)}>
      <Icone nom={ok ? "check" : "copy"} />
    </button>
  );
}

function Case({ coche, onChange, disabled, children, data }: { coche: boolean; onChange: (v: boolean) => void; disabled?: boolean; children: React.ReactNode; data: string }) {
  return (
    <label className={`gb-cb so-cb${disabled ? " so-off" : ""}`} data-case={data}>
      <input type="checkbox" checked={coche} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className={`cb${coche ? " on" : ""}`}>{coche ? <Icone nom="check" /> : null}</span>
      <span>{children}</span>
    </label>
  );
}

export default function AuthentificationUnique() {
  const { moi } = useSession();
  const [v, setV] = useState<SsoVue | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState<string | null>(null);
  // Formulaire du fournisseur (le secret n'est jamais relu : vide = inchangé).
  const [nom, setNom] = useState("");
  const [emetteur, setEmetteur] = useState("");
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [domaines, setDomaines] = useState("");
  const [duree, setDuree] = useState(8 * 3600);
  // Accès
  const [actif, setActif] = useState(false);
  const [provisionnement, setProvisionnement] = useState(false);
  const [obligatoire, setObligatoire] = useState(false);
  const [retrait, setRetrait] = useState(false);

  const remplir = useCallback((x: SsoVue) => {
    setV(x);
    const f = x.fournisseur;
    setNom(f?.nom ?? "");
    setEmetteur(f?.emetteur ?? "");
    setClientId(f?.client_id ?? "");
    setSecret("");
    setDomaines(f?.domaines.join(", ") ?? "");
    setDuree(f?.session_duree_s ?? x.duree_defaut_s);
    setActif(!!f?.actif);
    setProvisionnement(!!f?.provisionnement);
    setObligatoire(!!f?.obligatoire);
  }, []);

  const charger = useCallback(async () => {
    try {
      remplir(await api.get<SsoVue>("/v1/sso"));
    } catch (e) {
      setErreur(message(e, "Réglages illisibles."));
    }
  }, [remplir]);
  useEffect(() => {
    charger();
    const t = new URLSearchParams(window.location.search).get("test");
    if (t === "ok") setInfo("Test réussi : le fournisseur a authentifié la personne et le jeton d'identité a été vérifié. Vous pouvez activer le SSO.");
    if (t === "echec") setErreur("Test en échec : la raison est indiquée ci-dessous.");
    if (t) window.history.replaceState(null, "", "/authentification-unique");
  }, [charger]);
  useFlux((e) => {
    if (e.type.startsWith("sso.")) charger();
  });

  const f = v?.fournisseur ?? null;
  const peutEcrire = !!v?.gestionnaire && v.droit && !moi.resiliation;

  async function enregistrer(etiquette: string, acces: { actif: boolean; provisionnement: boolean; obligatoire: boolean }, avecSecret: boolean) {
    if (!v) return;
    setOccupe(etiquette);
    setErreur(null);
    setInfo(null);
    try {
      const corps: Record<string, unknown> = {
        nom: nom.trim() || "Fournisseur d'identité",
        emetteur: emetteur.trim(),
        client_id: clientId.trim(),
        domaines: domaines.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean),
        session_duree_s: duree,
        ...acces,
      };
      if (avecSecret && secret) corps.client_secret = secret;
      corps.confirmation = await confirmer("sso.configuration", moi.espace.id);
      remplir(await api.put<SsoVue>("/v1/sso", corps));
      setInfo(etiquette === "fournisseur" ? "Fournisseur enregistré. Testez la connexion avant de l'activer." : "Accès enregistrés.");
    } catch (e) {
      setErreur(message(e, "Enregistrement impossible."));
    } finally {
      setOccupe(null);
    }
  }

  async function tester() {
    setOccupe("test");
    setErreur(null);
    setInfo(null);
    try {
      const r = await api.post<{ url: string }>("/v1/sso/test");
      window.location.assign(r.url);
    } catch (e) {
      setErreur(message(e, "Test impossible."));
      setOccupe(null);
    }
  }

  async function retirer() {
    setOccupe("retrait");
    setErreur(null);
    try {
      const confirmation = await confirmer("sso.configuration", moi.espace.id);
      remplir(await api.delete<SsoVue>("/v1/sso", { confirmation }));
      setRetrait(false);
      setInfo("Fournisseur retiré : chacun se connecte avec sa passkey.");
    } catch (e) {
      setErreur(message(e, "Retrait impossible."));
    } finally {
      setOccupe(null);
    }
  }

  const identiteModifiee = !!f && (f.emetteur !== emetteur.trim() || f.client_id !== clientId.trim() || secret !== "");
  const formulaireModifie =
    !f || identiteModifiee || f.nom !== nom.trim() || f.domaines.join(", ") !== domaines.split(/[\s,;]+/).filter(Boolean).join(", ") || f.session_duree_s !== duree;

  return (
    <>
      <div className="tt">
        <div>
          <h1>Authentification unique</h1>
          <p>Entrer dans la console par le fournisseur d&apos;identité de l&apos;entreprise · formule Entreprise · seules les passkeys signent</p>
        </div>
      </div>

      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {info ? (
        <p className="k-ok" role="status" data-info>
          {info}
        </p>
      ) : null}

      {v && !v.droit && !v.fige ? (
        <section className="pn dm-avis" data-hors-formule>
          <div className="pn-c">
            <p className="gc-p">
              L&apos;authentification unique fait partie de la formule Entreprise (formule actuelle : {v.formule}). <Link href="/formule">Voir la formule</Link>
            </p>
          </div>
        </section>
      ) : null}
      {v?.fige ? (
        <section className="pn dm-avis" data-fige>
          <div className="pn-c">
            <p className="gc-p">
              <Icone nom="lock" /> La formule {v.formule} ne comprend plus l&apos;authentification unique : elle est <b>désactivée</b>. Chacun se connecte avec sa
              passkey ; « SSO obligatoire » ne s&apos;applique plus et personne n&apos;arrive plus par le fournisseur. Les membres qui n&apos;ont pas encore de
              passkey peuvent toujours entrer par le fournisseur pour en créer une. <Link href="/formule">Voir la formule</Link>
            </p>
          </div>
        </section>
      ) : null}

      <section className="pn so-principe" data-principe>
        <div className="pn-c">
          <p className="gc-p">
            <Enclos part={1} taille={14} etat="vous" /> Le fournisseur dit <b>qui entre</b> dans la console et qui fait partie de l&apos;espace. Il ne remplace
            jamais la passkey : une session ouverte par SSO ne signe aucun ordre, et un appareil ajouté depuis elle attend l&apos;approbation d&apos;un gestionnaire
            avant de compter. Vos agents, eux, ne connaissent que des passkeys.
          </p>
        </div>
      </section>

      {v ? (
        <div className="dm-g" key="sso">
          <section className="pn" data-fournisseur={f ? "oui" : "non"}>
            <header className="pn-t">
              <Icone nom="building-2" />
              <b>Fournisseur OpenID Connect</b>
              <span className="pn-d">{f ? f.nom : "aucun"}</span>
            </header>
            <div className="pn-c">
              <p className="gc-p">Okta, Microsoft Entra ID, Google Workspace, Keycloak… : créez chez lui une application « web » OpenID Connect, puis reportez ici ce qu&apos;il vous donne.</p>
              <div className="lb">Adresses de retour à déclarer chez le fournisseur</div>
              <div className="dm-tw">
                <table className="tb dm-dns">
                  <tbody>
                    {v.redirect_uris.map((u) => (
                      <tr key={u} data-redirect-uri={u}>
                        <td className="mono dm-v">
                          {u} <Copier texte={u} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            <form className="pn-c" onSubmit={(e) => (e.preventDefault(), enregistrer("fournisseur", { actif: identiteModifiee ? false : actif, provisionnement, obligatoire: identiteModifiee ? false : obligatoire }, true))}>
              <div className="ch">
                <label htmlFor="so-nom">Nom affiché sur la connexion</label>
                <div className="in-f">
                  <input id="so-nom" value={nom} maxLength={60} disabled={!peutEcrire} onChange={(e) => setNom(e.target.value)} placeholder="Okta" />
                </div>
              </div>
              <div className="ch">
                <label htmlFor="so-emetteur">Émetteur (issuer)</label>
                <div className="in-f mono">
                  <input id="so-emetteur" value={emetteur} maxLength={512} disabled={!peutEcrire} onChange={(e) => setEmetteur(e.target.value.trim())}
                    placeholder="https://acme.okta.com" spellCheck={false} autoComplete="off" />
                </div>
              </div>
              <div className="ch">
                <label htmlFor="so-client">Identifiant client (client_id)</label>
                <div className="in-f mono">
                  <input id="so-client" value={clientId} maxLength={255} disabled={!peutEcrire} onChange={(e) => setClientId(e.target.value.trim())} spellCheck={false} autoComplete="off" />
                </div>
              </div>
              <div className="ch">
                <label htmlFor="so-secret">Secret client</label>
                <div className="in-f mono">
                  <input id="so-secret" type="password" value={secret} maxLength={1024} disabled={!peutEcrire || !v.chiffrement} onChange={(e) => setSecret(e.target.value)}
                    autoComplete="new-password" spellCheck={false}
                    placeholder={f?.secret_defini ? "défini · laisser vide pour le garder" : v.chiffrement ? "facultatif (client public avec PKCE)" : "chiffrement non configuré sur ce serveur"} />
                </div>
                <p className="gc-p t3">Chiffré par le serveur central, jamais réaffiché ni écrit dans l&apos;Activité.</p>
              </div>
              <div className="ch">
                <label htmlFor="so-domaines">Domaines e-mail autorisés</label>
                <div className="in-f mono">
                  <input id="so-domaines" value={domaines} disabled={!peutEcrire} onChange={(e) => setDomaines(e.target.value.toLowerCase())} placeholder="acme.com, acme.fr" spellCheck={false} />
                </div>
              </div>
              <div className="ch">
                <label htmlFor="so-duree">Durée d&apos;une session ouverte par SSO</label>
                <div className="in-f">
                  <select id="so-duree" value={duree} disabled={!peutEcrire} onChange={(e) => setDuree(Number(e.target.value))}>
                    {DUREES.map(([s, t]) => (
                      <option key={s} value={s}>
                        {t}
                      </option>
                    ))}
                  </select>
                </div>
                <p className="gc-p t3">Ensuite, la personne repasse par le fournisseur : un compte suspendu chez lui n&apos;entre plus.</p>
              </div>
              {identiteModifiee && f?.actif ? (
                <p className="gc-p ambre" data-reteste>
                  Changer l&apos;émetteur, le client ou le secret désactive le SSO jusqu&apos;à un nouveau test réussi.
                </p>
              ) : null}
              {peutEcrire ? (
                <div className="gc-bts">
                  <span>
                    <button type="submit" className="bt bleu" disabled={!!occupe || !formulaireModifie || !emetteur || !clientId || !domaines} data-enregistrer-fournisseur>
                      <Enclos part={1} taille={14} etat="vous" />
                      {occupe === "fournisseur" ? "Vérification du fournisseur…" : "Enregistrer avec ma passkey"}
                    </button>
                  </span>
                </div>
              ) : null}
            </form>
            {f ? (
              <div className="pn-c" data-test={f.test ? (f.test.ok ? "ok" : "echec") : "aucun"}>
                <div className="lb">Test de connexion</div>
                <p className="gc-p">Un aller-retour réel chez le fournisseur, avec votre compte : aucune session n&apos;est ouverte, le résultat est gardé ici.</p>
                {f.test ? (
                  <div className="gc-kv">
                    <span>Dernier test</span>
                    <b className={`et et-${f.test.ok ? "ok" : "alerte"}`}>
                      <i className={`d ${f.test.ok ? "ok" : "alerte"}`} />
                      {f.test.ok ? `réussi le ${jour(f.test.at)}` : `en échec le ${jour(f.test.at)}`}
                    </b>
                  </div>
                ) : null}
                {f.test?.email ? (
                  <div className="gc-kv">
                    <span>Identité reçue</span>
                    <span className="mono">{f.test.email}</span>
                  </div>
                ) : null}
                {f.test && !f.test.ok && f.test.raison ? (
                  <p className="gc-p ambre" data-raison>
                    {f.test.raison}
                  </p>
                ) : null}
                {f.test && !f.test_valide && f.test.ok ? <p className="gc-p ambre">Le fournisseur a changé depuis ce test : testez de nouveau.</p> : null}
                {peutEcrire ? (
                  <div className="gc-bts">
                    <span>
                      <button type="button" className={f.test_valide ? "bt sec" : "bt bleu"} disabled={!!occupe || formulaireModifie} onClick={tester} data-tester>
                        <Icone nom="external-link" />
                        {occupe === "test" ? "Ouverture du fournisseur…" : "Tester la connexion"}
                      </button>
                    </span>
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>

          <section className="pn" data-acces>
            <header className="pn-t">
              <Icone nom="users" />
              <b>Accès à l&apos;espace</b>
              <span className="pn-d" data-etat-sso={f?.actif ? (v.droit ? "actif" : "desactive") : "inactif"}>
                {f?.actif ? (v.droit ? "actif" : "désactivé par la formule") : "inactif"}
              </span>
            </header>
            <div className="pn-c">
              <Case data="actif" coche={actif} disabled={!peutEcrire || !f || (!f.test_valide && !f.actif)} onChange={(x) => (setActif(x), x ? null : setObligatoire(false))}>
                <b>Connexion par {f?.nom || "le fournisseur"}</b>
                <small>« Continuer avec {f?.nom || "…"} » sur la page de connexion de l&apos;espace{f && !f.test_valide ? " · après un test réussi" : ""}.</small>
              </Case>
              <Case data="provisionnement" coche={provisionnement} disabled={!peutEcrire || !f} onChange={setProvisionnement}>
                <b>Créer les nouveaux venus</b>
                <small>
                  Une personne d&apos;un domaine autorisé qui n&apos;est pas encore membre arrive « en attente », lectrice partout ; un gestionnaire compare son code et
                  l&apos;approuve, comme une invitation.
                </small>
              </Case>
              <Case data="obligatoire" coche={obligatoire} disabled={!peutEcrire || !actif} onChange={setObligatoire}>
                <b>SSO obligatoire</b>
                <small>
                  Les membres n&apos;entrent plus avec leur passkey seule (elle sert ensuite à signer). Toujours ouverts, pour qu&apos;une panne du fournisseur ne
                  verrouille pas l&apos;espace : la passkey du propriétaire, et les codes de secours des gestionnaires. L&apos;app mobile d&apos;un membre ne s&apos;y
                  connecte plus tant que l&apos;option est active.
                </small>
              </Case>
              {peutEcrire && f ? (
                <div className="gc-bts">
                  <span>
                    <button type="button" className="bt bleu" data-enregistrer-acces
                      disabled={!!occupe || formulaireModifie || (actif === f.actif && provisionnement === f.provisionnement && obligatoire === f.obligatoire)}
                      onClick={() => enregistrer("acces", { actif, provisionnement, obligatoire }, false)}>
                      <Enclos part={1} taille={14} etat="vous" />
                      {occupe === "acces" ? "En attente de la passkey…" : "Enregistrer avec ma passkey"}
                    </button>
                  </span>
                </div>
              ) : null}
            </div>
            {f && v.membres_sans_passkey.length ? (
              <div className="pn-c" data-sans-passkey>
                <div className="lb">Membres sans passkey approuvée</div>
                <p className="gc-p">Ils entrent, mais ne signent rien. Si le SSO s&apos;arrête, ils ne pourront plus se connecter : qu&apos;ils ajoutent un appareil (Appareils).</p>
                <ul className="so-l">
                  {v.membres_sans_passkey.map((m) => (
                    <li key={m.id}>{m.nom}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {f && v.gestionnaire && !moi.resiliation ? (
              <div className="pn-c dm-zr">
                {!retrait ? (
                  <button type="button" className="bt disc" onClick={() => setRetrait(true)} disabled={!!occupe} data-retirer-sso>
                    Retirer le fournisseur
                  </button>
                ) : (
                  <>
                    <p className="gc-p">Les sessions ouvertes par SSO se ferment, les identités rattachées sont oubliées ; chacun se connecte avec sa passkey.</p>
                    <div className="gc-bts">
                      <span>
                        <button type="button" className="bt sec" onClick={() => setRetrait(false)} disabled={!!occupe}>
                          Annuler
                        </button>
                        <button type="button" className="bt danger" onClick={retirer} disabled={!!occupe} data-confirmer-retrait>
                          Retirer avec ma passkey
                        </button>
                      </span>
                    </div>
                  </>
                )}
              </div>
            ) : null}
          </section>
        </div>
      ) : (
        // Squelette : les deux panneaux, à leur place (remplacés sans rien pousser à l'arrivée).
        <div className="dm-g" key="attente">
          <PanneauAttente titre="Fournisseur OpenID Connect" icone="building-2" lignes={12} />
          <PanneauAttente titre="Accès à l'espace" icone="users" lignes={6} />
        </div>
      )}
    </>
  );
}
