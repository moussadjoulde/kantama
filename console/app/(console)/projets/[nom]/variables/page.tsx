"use client";
// Variables du projet (planche v8 : C:projet-variables, C:variables-lot, C:lot-relecture). Lot 5.
//
// Chaque valeur est chiffrée DANS CE NAVIGATEUR pour la clé de l'agent du projet, après vérification de
// son annonce (signée par l'identité de l'agent, dont l'empreinte a été comparée à l'enrôlement). Le
// central ne reçoit qu'un lot de chiffrés ; personne, pas même cette console, ne peut relire une valeur
// ensuite : on la remplace. Le lot s'applique par un ordre core.secrets.apply relu et signé.
//
// Lot 6 : un connecteur (Vercel, Cloudflare…) est aussi une cible de variables : son JETON s'y saisit, dans
// le seul environnement du connecteur, et suit exactement le même chemin (chiffré ici pour l'agent, jamais
// visible du central). « ?cible=<connecteur> » ouvre directement sa cible.

import { useParams, useSearchParams } from "next/navigation";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { Icone } from "@/components/Icone";
import { Empreinte, Enclos } from "@/components/marque";
import { Fantome, PanneauAttente } from "@/components/planche";
import { LogoPlateforme, PLATEFORMES } from "@/components/Plateforme";
import { TiroirOrdre } from "@/components/TiroirOrdre";
import { api, ErreurApi, type FichierVariables, type OrdreVue, type ProjetVue, type VariablesVue } from "@/lib/api";
import { versB64 } from "@/lib/b64";
import { useFlux } from "@/lib/flux";
import { estProduction, groupee, ilYA, LIBELLES_STATUT } from "@/lib/ordre";
import { chiffrerLot, type CleAgent, erreurNom, erreurValeur, type Saisie, verifierAnnonce } from "@/lib/secrets";
import "./variables.css";
import { useSousMenu } from "@/components/projet/SousMenu";


type Ligne = { nom: string; version: number | null; quand: number | null; qui: string | null; saisie?: Saisie };

/** Service compose dont le fichier compose ne cite pas le fichier de variables de Kantama : ses vraies variables
 *  sont ailleurs (environment du compose, env_file), et Kantama ne lit jamais ces fichiers (D295). */
function phraseCompose(f: FichierVariables, composes: Record<string, string[]>): string {
  const fichiers = composes[f.service]?.length ? ` (${composes[f.service].join(", ")})` : "";
  return (
    `Les variables de ${f.service} sont aujourd'hui dans son fichier compose${fichiers} ou dans l'env_file qu'il cite (souvent .env.prod) ; ` +
    `Kantama ne lit jamais ces fichiers, ni ne les affiche. Pour qu'il les gère, citez son fichier ${f.file} dans le compose, comme ci-dessous.`
  );
}

/** Cibles qui portent un seul jeton nommé dans le manifeste (connecteur, source de suivi, assistant, stockage hors site). */
const aJeton = (k: FichierVariables["kind"]) => k === "connector" || k === "observability" || k === "assistant" || k === "offsite";

/** Cible d'un connecteur dont le jeton n'a jamais été saisi (seul son NOM est connu, jamais une valeur). */
const jetonManquant = (f: FichierVariables) => aJeton(f.kind) && !!f.token && !f.variables.some((x) => x.name === f.token);

/** Le service compose verra-t-il ses variables Kantama ? Oui avec un agent qui applique la surcouche compose (champ
 *  `overlay`, quel que soit son compose) ; avec un agent ancien, seulement si son compose cite le fichier (env_file). */
const lit = (f: FichierVariables) => f.overlay !== undefined || !!f.referenced;

/** Effet attendu de l'application du lot, selon le service (ce que fera l'agent). */
function effet(f: FichierVariables | undefined): string {
  if (!f) return "";
  if (f.kind === "observability") return `l'agent relira la source de suivi ${f.service} avec ce jeton, aussitôt écrit`;
  if (f.kind === "offsite") return `la clé servira à la prochaine copie hors site vers ${f.service} ; elle ne quitte pas le serveur, sauf pour signer les envois au stockage`;
  if (f.kind === "assistant") return "la clé servira au prochain diagnostic de l'assistant ; elle ne quitte pas le serveur, sauf vers l'API d'Anthropic";
  if (f.kind === "connector") return `l'agent relira ${f.provider ? PLATEFORMES[f.provider].nom : "la plateforme"} avec ce jeton, aussitôt écrit`;
  if (f.kind === "app") return `${f.service} sera remis en ligne avec ses nouvelles variables, sans reconstruire`;
  if (f.overlay !== undefined) return `le service compose ${f.service} sera recréé : ses variables Kantama l'emportent sur celles de son compose`;
  return f.referenced ? `le service compose ${f.service} sera recréé pour lire ses nouvelles variables` : `le fichier compose de ${f.service} ne cite pas encore ce fichier : rien ne redémarrera`;
}

function ChampValeur({ id, valeur, onChange, erreur, etiquette }: { id: string; valeur: string; onChange: (v: string) => void; erreur?: string | null; etiquette: string }) {
  const [voir, setVoir] = useState(false);
  return (
    <div className="ch vr-ch">
      <label htmlFor={id}>{etiquette}</label>
      <div className={`in-f mono${erreur ? " err" : ""}`}>
        <Icone nom="lock" />
        <input id={id} type={voir ? "text" : "password"} value={valeur} onChange={(e) => onChange(e.target.value)} autoComplete="new-password" spellCheck={false}
          aria-invalid={!!erreur} aria-describedby={`${id}-a`} />
        <button type="button" className="vr-oeil" onClick={() => setVoir((x) => !x)} aria-label={voir ? "Masquer la saisie" : "Afficher la saisie"} aria-pressed={voir}>
          <Icone nom={voir ? "eye-off" : "eye"} />
        </button>
      </div>
      <small id={`${id}-a`} className={erreur ? "err" : undefined}>
        {erreur ?? "Chiffrée dans ce navigateur pour l'agent ; elle ne sera plus jamais affichée."}
      </small>
    </div>
  );
}

export default function Variables() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const [v, setV] = useState<VariablesVue | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [env, setEnv] = useState<string | null>(null);
  const [service, setService] = useState<string | null>(null);
  // Changements en attente, par environnement/service. Les valeurs en clair ne vivent qu'ici, en mémoire,
  // jusqu'au chiffrement ; elles sont effacées dès que le lot chiffré est déposé.
  const [lots, setLots] = useState<Record<string, Record<string, Saisie>>>({});
  const [edition, setEdition] = useState<string | null>(null); // nom en cours d'édition ; "" : nouvelle variable
  const [nouveauNom, setNouveauNom] = useState("");
  const [valeur, setValeur] = useState("");
  const [erreurs, setErreurs] = useState<{ nom?: string | null; valeur?: string | null }>({});
  const [cle, setCle] = useState<CleAgent | null | undefined>(undefined);
  const [erreurCle, setErreurCle] = useState<string | null>(null);
  const [ordre, setOrdre] = useState<OrdreVue | null>(null);
  const [envoi, setEnvoi] = useState(false);

  // Fichiers compose de chaque service (carte relevée par l'agent) : nommés dans la phrase d'un service dont
  // les variables restent hors de Kantama. Facultatif : sans carte, la phrase reste juste.
  const [fichierCompose, setFichierCompose] = useState<Record<string, string[]>>({});
  useEffect(() => {
    let vivant = true;
    api.get<ProjetVue>(`/v1/projets/${encodeURIComponent(nom)}`).then(
      (p) => {
        const m: Record<string, string[]> = {};
        for (const c of p.topologie?.compose ?? []) m[c.service] = c.files?.length ? c.files : c.file ? [c.file] : [];
        if (vivant) setFichierCompose(m);
      },
      () => undefined,
    );
    return () => {
      vivant = false;
    };
  }, [nom]);

  const charger = useCallback(async () => {
    try {
      setV(await api.get<VariablesVue>(`/v1/projets/${encodeURIComponent(nom)}/variables`));
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof ErreurApi && e.statut === 404 ? `Projet « ${nom} » inconnu dans cet espace.` : e instanceof Error ? e.message : "Variables illisibles.");
    }
  }, [nom]);

  useEffect(() => {
    charger();
  }, [charger]);
  // Lot 6 : « ?cible=front » (lien « Saisir le jeton » de la vue du projet) : la cible du connecteur, dans
  // SON environnement. Lu une fois, sans useSearchParams (pas de Suspense nécessaire).
  const [cibleDemandee] = useState(() => (typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("cible")));
  useEffect(() => {
    const f = cibleDemandee ? v?.fichiers.find((x) => x.service === cibleDemandee && aJeton(x.kind)) : undefined;
    if (f && service === null) {
      setService(f.service);
      setEnv(f.env);
    }
  }, [cibleDemandee, v?.fichiers, service]);
  useFlux((e) => {
    if (e.type.startsWith("ordre.") || e.type.startsWith("variables.") || e.type.startsWith("agent.")) charger();
  });

  // La clé de chiffrement n'est utilisée qu'après vérification, ici, de la signature de l'agent.
  const annonce = v?.cle?.octets;
  useEffect(() => {
    let vivant = true;
    // Fichier pas encore lu : rien à conclure (« clé refusée » s'affichait un instant, puis disparaissait).
    if (!v) return;
    if (!v.agent || !v.cle) {
      setCle(null);
      return;
    }
    verifierAnnonce(v.cle, v.agent.cle_identite, v.agent.empreinte).then(
      (c) => vivant && (setCle(c), setErreurCle(null)),
      (e) => vivant && (setCle(null), setErreurCle(e instanceof Error ? e.message : "Clé de chiffrement invalide.")),
    );
    return () => {
      vivant = false;
    };
  }, [annonce, v?.agent, v?.cle]);

  // Connecteurs dont le jeton n'a jamais été saisi : ils passent en tête (cible, sous-liste, bandeau), car
  // sans jeton l'agent ne lit rien de la plateforme.
  const aSaisir = useMemo(() => (v?.fichiers ?? []).filter(jetonManquant), [v?.fichiers]);
  const services = useMemo(() => {
    const m = new Map<string, FichierVariables["kind"]>();
    for (const f of v?.fichiers ?? []) m.set(f.service, f.kind);
    const rang = ([s, kind]: [string, FichierVariables["kind"]]) => (kind !== "connector" && kind !== "observability" ? 1 : aSaisir.some((f) => f.service === s) ? 0 : 2);
    return [...m.entries()].sort((a, b) => rang(a) - rang(b));
  }, [v?.fichiers, aSaisir]);
  const envs = v?.environnements ?? [];
  const envCourant = env ?? envs.find((e) => !estProduction(e)) ?? envs[0] ?? null;
  const serviceCourant = service ?? services[0]?.[0] ?? null;
  const k = `${envCourant}/${serviceCourant}`;
  const lot = lots[k] ?? {};
  const enAttente = Object.values(lot);
  const fichier = v?.fichiers.find((f) => f.env === envCourant && f.service === serviceCourant);
  // Partie B : sous-liste du menu (planche : Services, puis le lot en attente).
  const enCoursLot = Object.values(lots).reduce((n, l) => n + Object.keys(l).length, 0);
  useSousMenu("variables", [
    { groupe: "Services", items: services.map(([s]) => ({ nom: s, href: `/projets/${encodeURIComponent(nom)}/variables?service=${encodeURIComponent(s)}`, actif: s === serviceCourant, ...(aSaisir.some((f) => f.service === s) ? { etat: "alerte" as const } : {}) })) },
    { groupe: "Lot", items: [{ nom: enCoursLot ? `${enCoursLot} changement${enCoursLot > 1 ? "s" : ""}` : "aucun changement", href: `/projets/${encodeURIComponent(nom)}/variables` }] },
  ], !!v);
  const demande = useSearchParams().get("service");
  useEffect(() => {
    if (demande) setService(demande);
  }, [demande]);
  // Lot 6 : cible d'un connecteur : elle n'existe que dans l'environnement du connecteur.
  const connecteur = v?.fichiers.find((f) => f.service === serviceCourant && aJeton(f.kind));
  const jetonAbsent = !!connecteur?.token && !(fichier?.variables ?? []).some((x) => x.name === connecteur.token);

  const lignes: Ligne[] = useMemo(() => {
    const m = new Map<string, Ligne>();
    for (const x of fichier?.variables ?? []) m.set(x.name, { nom: x.name, version: x.version, quand: x.at, qui: null });
    for (const x of v?.variables ?? []) {
      if (x.env !== envCourant || x.service !== serviceCourant) continue;
      const l = m.get(x.nom);
      m.set(x.nom, { nom: x.nom, version: l?.version ?? x.version, quand: x.maj_le, qui: x.maj_par });
    }
    for (const s of Object.values(lot)) m.set(s.nom, { ...(m.get(s.nom) ?? { nom: s.nom, version: null, quand: null, qui: null }), saisie: s });
    return [...m.values()].sort((a, b) => (a.nom < b.nom ? -1 : 1));
  }, [fichier, v?.variables, envCourant, serviceCourant, lot]);

  const fermerEdition = () => {
    setEdition(null);
    setValeur("");
    setNouveauNom("");
    setErreurs({});
  };
  /** Ouvre la saisie du jeton d'un connecteur : sa cible, son environnement, le bon nom de variable déjà posé. */
  const saisirJeton = (f: FichierVariables) => {
    setService(f.service);
    setEnv(f.env);
    setErreurs({});
    setValeur("");
    setNouveauNom(f.token ?? "");
    setEdition("");
  };
  const ajouterAuLot = (s: Saisie) => setLots((l) => ({ ...l, [k]: { ...(l[k] ?? {}), [s.nom]: s } }));
  const retirerDuLot = (n: string) =>
    setLots((l) => {
      const { [n]: _, ...reste } = l[k] ?? {};
      return { ...l, [k]: reste };
    });

  function remplacer(n: string) {
    const e = erreurValeur(valeur);
    if (e) return setErreurs({ valeur: e });
    ajouterAuLot({ nom: n, op: "set", valeur });
    fermerEdition();
  }
  function ajouter() {
    const n = nouveauNom.trim();
    const en = erreurNom(n) ?? (lignes.some((l) => l.nom === n) ? "Cette variable existe déjà : remplacez sa valeur depuis sa ligne." : null);
    const ev = erreurValeur(valeur);
    if (en || ev) return setErreurs({ nom: en, valeur: ev });
    ajouterAuLot({ nom: n, op: "set", valeur });
    fermerEdition();
  }

  async function relireEtSigner() {
    if (!cle || !envCourant || !serviceCourant || !fichier || enAttente.length === 0) return;
    setEnvoi(true);
    setErreur(null);
    try {
      const { octets } = await chiffrerLot(cle, { projet: nom, env: envCourant, service: serviceCourant, base: fichier.revision }, enAttente);
      const o = await api.post<OrdreVue>(`/v1/projets/${encodeURIComponent(nom)}/variables/lots`, { env: envCourant, service: serviceCourant, lot: versB64(octets) });
      setLots((l) => ({ ...l, [k]: {} })); // plus aucune valeur en clair en mémoire
      setOrdre(o);
      charger();
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Préparation du lot impossible.");
    } finally {
      setEnvoi(false);
    }
  }

  async function ouvrir(id: string) {
    try {
      setOrdre(await api.get<OrdreVue>(`/v1/ordres/${encodeURIComponent(id)}`));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Ordre illisible.");
    }
  }

  const deuxAppareils = envCourant ? v?.niveaux[envCourant] === "double" : false;
  const pret = !!cle && !!v?.gere && v.agent?.statut === "approved";
  const enCours = (v?.en_cours ?? []).filter((x) => x.env === envCourant && x.service === serviceCourant);

  // La page s'affiche d'un coup, une fois le fichier lu ET la clé de l'agent vérifiée (le bandeau de la clé
  // n'apparaît plus au-dessus du contenu déjà affiché) ; jusque-là, le squelette tient sa place.
  if (!v || (cle === undefined && !!v.agent && !!v.cle && !erreur)) {
    return (
      <Fragment key="attente">
        <div className="tt">
          <div>
            <h1>Variables</h1>
            <p>{nom}</p>
          </div>
        </div>
        {erreur ? (
          <p className="k-err" role="alert">
            <Icone nom="alert-triangle" />
            {erreur}
          </p>
        ) : (
          <PanneauAttente titre={<Fantome>service</Fantome>} lignes={6} />
        )}
      </Fragment>
    );
  }

  return (
    <Fragment key="variables">
      <div className="tt">
        <div>
          <h1>Variables</h1>
          <p>
            {envCourant ?? "—"} · les valeurs sont chiffrées dans ce navigateur pour l&apos;agent : ni le serveur central ni la console ne peuvent les relire
          </p>
        </div>
        <div className="vr-out">
          {envs.length > 1 ? (
            <span className="seg" role="radiogroup" aria-label="Environnement">
              {envs.map((e) => (
                <button key={e} type="button" role="radio" aria-checked={e === envCourant} className={e === envCourant ? "on" : ""} onClick={() => (setEnv(e), fermerEdition())}>
                  {estProduction(e) ? <Icone nom="lock" /> : null}
                  {e}
                </button>
              ))}
            </span>
          ) : null}
          {services.length ? (
            <span className="seg gb-segs" role="radiogroup" aria-label="Service">
              {services.map(([s]) => {
                const f = v.fichiers.find((f) => f.env === envCourant && f.service === s);
                const n = new Set([...(f?.variables ?? []).map((x) => x.name)]).size;
                // Hors Kantama (noms annoncés par l'agent) : comptées aussi, sinon chaque service affiche « 0 ».
                const hors = f?.external?.length ?? 0;
                const att = Object.keys(lots[`${envCourant}/${s}`] ?? {}).length;
                return (
                  <button key={s} type="button" role="radio" aria-checked={s === serviceCourant} className={s === serviceCourant ? "on" : ""}
                    onClick={() => {
                      setService(s);
                      const c = v.fichiers.find((f) => f.service === s && aJeton(f.kind));
                      if (c) setEnv(c.env);
                      fermerEdition();
                    }}>
                    {v.fichiers.find((f) => f.service === s && f.kind === "connector")?.provider ? (
                      <LogoPlateforme id={v.fichiers.find((f) => f.service === s && f.kind === "connector")?.provider ?? ""} taille={11} />
                    ) : null}
                    {s} · {aSaisir.some((f) => f.service === s) && !att ? <span className="et-alerte">jeton à saisir</span> : (
                      // Détail au survol, sur le chiffre seul : sur le bouton, le title masquerait le nom du service aux lecteurs d'écran.
                      <span title={`${n} gérée${n > 1 ? "s" : ""} par Kantama${f?.external ? ` · ${hors} déjà définie${hors > 1 ? "s" : ""} hors Kantama` : ""}`}>{n + hors}</span>
                    )}
                    {att ? ` (+${att})` : ""}
                  </button>
                );
              })}
            </span>
          ) : null}
          <button type="button" className="bt sec" disabled={!pret || edition !== null || !serviceCourant || (!!connecteur && !fichier)}
            onClick={() => (setEdition(""), setNouveauNom(jetonAbsent && connecteur?.token && !lot[connecteur.token] ? connecteur.token : ""))}>
            <Icone nom="plus" />
            Ajouter une variable
          </button>
        </div>
      </div>

      {!v.agent || v.agent.statut !== "approved" ? (
        <div className="gb-ban">
          <Icone nom="unplug" />
          <div>
            <b>{v.agent ? "L'agent de ce projet n'est pas approuvé" : "Ce projet n'a pas d'agent"}</b>
            <p>Les valeurs sont chiffrées pour la clé de l&apos;agent : sans agent approuvé, rien ne peut être chiffré.</p>
          </div>
        </div>
      ) : !v.gere ? (
        <div className="gb-ban">
          <Icone nom="unplug" />
          <div>
            <b>L&apos;agent de ce projet ne gère pas encore les variables</b>
            <p>Mettez-le à jour : il annoncera sa clé de chiffrement à sa prochaine connexion.</p>
          </div>
        </div>
      ) : !v.cle ? (
        <div className="gb-ban">
          <Icone nom="unplug" />
          <div>
            <b>L&apos;agent n&apos;a pas encore annoncé sa clé de chiffrement</b>
            <p>Elle est créée et annoncée, signée, à la connexion de l&apos;agent. Aucune valeur ne peut être chiffrée d&apos;ici là.</p>
          </div>
        </div>
      ) : cle === null ? (
        <div className="gb-ban">
          <Icone nom="alert-triangle" />
          <div>
            <b>Clé de chiffrement refusée par ce navigateur</b>
            <p>{erreurCle ?? "Vérification impossible."} Aucune valeur ne sera chiffrée pour elle.</p>
          </div>
        </div>
      ) : null}
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}

      {aSaisir.length ? (
        <section className="pn vr-js" data-jetons-a-saisir>
          <header className="pn-t">
            <b>Jetons à saisir</b>
            <span className="pn-d">
              {aSaisir.some((f) => f.kind === "observability")
                ? `${aSaisir.length} cible${aSaisir.length > 1 ? "s" : ""} sans jeton : l'agent ne les lit pas`
                : <>{aSaisir.length} connecteur{aSaisir.length > 1 ? "s" : ""} sans jeton : l&apos;agent ne lit rien de {aSaisir.length > 1 ? "ces plateformes" : "cette plateforme"}</>}
            </span>
          </header>
          <div className="pn-c">
            <ul className="vr-jl">
              {aSaisir.map((f) => {
                const dansLeLot = !!f.token && !!lots[`${f.env}/${f.service}`]?.[f.token];
                return (
                  <li key={`${f.env}/${f.service}`} className={f.service === serviceCourant ? "on" : undefined}>
                    <span className="vr-jn">
                      {f.kind === "connector" && f.provider ? <LogoPlateforme id={f.provider} taille={14} /> : <Icone nom="plug" />}
                      <b>{f.kind === "connector" && f.provider ? PLATEFORMES[f.provider].nom : f.kind === "observability" ? `Source de suivi ${f.service}` : f.service}</b>
                      <span className="t4">
                        cible <span className="mono">{f.service}</span> · {f.env}
                      </span>
                    </span>
                    <span className="vr-jt">
                      <span className={`et ${dansLeLot ? "et-bleu" : "et-alerte"}`}>
                        <i className={`d ${dansLeLot ? "bleu" : "alerte"}`} />
                        {dansLeLot ? "dans le lot, à signer" : "jeton à saisir"}
                      </span>
                      <span className="mono">{f.token}</span>
                    </span>
                    <button type="button" className="bt sec" disabled={!pret || edition !== null || dansLeLot} onClick={() => saisirJeton(f)}
                      title={pret ? undefined : "La clé de l'agent n'est pas encore vérifiée : rien ne peut être chiffré."} data-saisir-jeton={f.token}>
                      <Icone nom="key-round" />
                      Saisir {f.token}
                    </button>
                  </li>
                );
              })}
            </ul>
            <p className="gb-nt vr-jx">
              <Icone nom="info" />
              <span>
                Le jeton d&apos;un connecteur se saisit dans sa cible, sous le nom de variable attendu ; il est chiffré dans ce navigateur pour l&apos;agent, qui seul
                appelle la plateforme. Aucune valeur n&apos;est jamais affichée.
              </span>
            </p>
          </div>
        </section>
      ) : null}

      {serviceCourant ? (
        <section className={`pn gb-pl${enAttente.length ? " gb-lotpad" : ""}`}>
          <header className="pn-t">
            <b>{serviceCourant}</b>
            <span className="pn-d">
              {lignes.filter((l) => l.version !== null).length} variable{lignes.filter((l) => l.version !== null).length > 1 ? "s" : ""} · chiffrées pour l&apos;agent
            </span>
          </header>
          <div className="pn-c">
            <table className={`tb gb-vars${enAttente.length ? " gb-vars-lot" : ""}`}>
              <thead>
                <tr>
                  <th>Nom</th>
                  <th>Valeur</th>
                  <th>Modifiée</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {edition === "" ? (
                  <tr className="vr-ed">
                    <td colSpan={4}>
                      <form className="vr-form" onSubmit={(e) => (e.preventDefault(), ajouter())}>
                        <div className="ch vr-ch">
                          <label htmlFor="vr-nom">Nom</label>
                          <div className={`in-f mono${erreurs.nom ? " err" : ""}`}>
                            <input id="vr-nom" value={nouveauNom} onChange={(e) => (setNouveauNom(e.target.value), setErreurs((x) => ({ ...x, nom: null })))} autoComplete="off"
                              spellCheck={false} placeholder="DATABASE_URL" aria-invalid={!!erreurs.nom} aria-describedby="vr-nom-a" autoFocus />
                          </div>
                          <small id="vr-nom-a" className={erreurs.nom ? "err" : undefined}>
                            {erreurs.nom ?? "Lettres, chiffres et « _ »."}
                          </small>
                        </div>
                        <ChampValeur id="vr-val" etiquette="Valeur" valeur={valeur} onChange={(x) => (setValeur(x), setErreurs((e) => ({ ...e, valeur: null })))} erreur={erreurs.valeur} />
                        <div className="vr-bts">
                          <button type="button" className="bt disc" onClick={fermerEdition}>
                            Annuler
                          </button>
                          <button type="submit" className="bt sec">
                            <Icone nom="plus" />
                            Ajouter au lot
                          </button>
                        </div>
                      </form>
                    </td>
                  </tr>
                ) : null}
                {lignes.length === 0 && edition !== "" ? (
                  jetonAbsent && connecteur?.token && fichier ? (
                    <tr data-jeton-absent>
                      <td className="mono gb-vn">{connecteur.token}</td>
                      <td>
                        <span className="et et-alerte">
                          <i className="d alerte" />
                          jeton à saisir
                        </span>
                      </td>
                      <td className="t3">jamais saisi</td>
                      <td>
                        <button type="button" className="bt sec" disabled={!pret || edition !== null} onClick={() => saisirJeton(fichier)}>
                          <Icone nom="key-round" />
                          Saisir le jeton
                        </button>
                      </td>
                    </tr>
                  ) : (
                    <tr>
                      <td colSpan={4} className="t4 vr-vide">
                        Aucune variable gérée par Kantama pour {serviceCourant} en {envCourant}.
                        {fichier?.kind === "compose" && !lit(fichier) ? <> {phraseCompose(fichier, fichierCompose)}</> : null}
                      </td>
                    </tr>
                  )
                ) : null}
                {lignes.map((l) =>
                  edition === l.nom ? (
                    <tr className="vr-ed" key={l.nom}>
                      <td colSpan={4}>
                        <form className="vr-form" onSubmit={(e) => (e.preventDefault(), remplacer(l.nom))}>
                          <div className="vr-nm">
                            <span className="t3">Remplacer</span>
                            <b className="mono">{l.nom}</b>
                            <span className="t4">{l.version ? `valeur actuelle chiffrée · v${l.version}` : ""}</span>
                          </div>
                          <ChampValeur id="vr-val" etiquette="Nouvelle valeur" valeur={valeur} onChange={(x) => (setValeur(x), setErreurs({}))} erreur={erreurs.valeur} />
                          <div className="vr-bts">
                            <button type="button" className="bt disc" onClick={fermerEdition}>
                              Annuler
                            </button>
                            {l.version ? (
                              <button type="button" className="bt disc" onClick={() => (ajouterAuLot({ nom: l.nom, op: "unset" }), fermerEdition())}>
                                <Icone nom="trash-2" />
                                Supprimer
                              </button>
                            ) : null}
                            <button type="submit" className="bt sec">
                              Remplacer dans le lot
                            </button>
                          </div>
                        </form>
                      </td>
                    </tr>
                  ) : (
                    <tr key={l.nom}>
                      <td className="mono gb-vn">
                        {l.saisie ? <span className="gb-mod">{l.saisie.op === "unset" ? "supprimée" : l.version ? "modifiée" : "ajoutée"}</span> : null}
                        {l.nom}
                        {fichier?.overridden?.includes(l.nom) || (l.saisie?.op === "set" && fichier?.external?.includes(l.nom)) ? (
                          <span className="vr-remp t4">remplace la valeur du compose</span>
                        ) : null}
                      </td>
                      <td>
                        {l.saisie ? (
                          <span className="gb-chg">
                            {l.version ? <s className="mono">•••••••• v{l.version}</s> : <s className="mono">absente</s>}
                            <Icone nom="arrow-right" />
                            <b className="mono">{l.saisie.op === "unset" ? "supprimée" : "•••••••• (nouvelle, chiffrée à la signature)"}</b>
                          </span>
                        ) : (
                          <span className="gb-sec">
                            <Icone nom="lock" />
                            •••••••• <span className="t4">chiffrée · v{l.version}</span>
                          </span>
                        )}
                      </td>
                      <td className="t3">
                        {l.quand ? ilYA(l.quand) : "—"}
                        {l.qui ? ` · ${l.qui}` : ""}
                      </td>
                      <td>
                        {l.saisie ? (
                          <button type="button" className="bt disc" onClick={() => retirerDuLot(l.nom)} aria-label={`Retirer ${l.nom} du lot`} title="Retirer du lot">
                            <Icone nom="undo-2" />
                          </button>
                        ) : (
                          <button type="button" className="bt disc" disabled={!pret || edition !== null} onClick={() => (fermerEdition(), setEdition(l.nom))}
                            aria-label={`Remplacer ou supprimer ${l.nom}`} title="Remplacer ou supprimer">
                            <Icone nom="pencil" />
                          </button>
                        )}
                      </td>
                    </tr>
                  ),
                )}
              </tbody>
            </table>
            {fichier?.kind === "compose" && (fichier.external || fichier.external_error) ? (
              <div className="vr-ext" data-hors-kantama>
                <p className="vr-ext-t">
                  <Icone nom="lock" />
                  <b>Déjà définies hors Kantama</b>
                  <span className="t4">
                    {fichier.external ? `${fichier.external.length} · ` : ""}noms seulement · les valeurs restent sur le serveur (environment:, env_file:, .env.prod), jamais lues par Kantama
                    {fichier.external_at ? ` · relu ${ilYA(fichier.external_at)}` : ""}
                  </span>
                </p>
                {fichier.external_error ? (
                  <p className="t4 vr-ext-err">Liste indisponible : {fichier.external_error}.</p>
                ) : fichier.external && fichier.external.length ? (
                  <ul className="vr-ext-l" aria-label="Variables définies hors Kantama">
                    {fichier.external
                      .filter((n) => !lot[n])
                      .map((n) => (
                        <li key={n}>
                          <button type="button" className="mono vr-ext-b" disabled={!pret || edition !== null}
                            aria-label={`Gérer ${n} dans Kantama`}
                            onClick={() => (setErreurs({}), setValeur(""), setNouveauNom(n), setEdition(""))}>
                            {n}
                            <Icone nom="plus" />
                          </button>
                        </li>
                      ))}
                  </ul>
                ) : (
                  <p className="t4 vr-ext-err">Aucune.</p>
                )}
                <p className="t4 vr-ext-n">
                  Cliquez un nom pour le gérer dans Kantama : saisissez sa valeur, elle l&apos;emporte sur celle du compose et de .env.prod dès que
                  le service est recréé par Kantama (application du lot ou déploiement). Un <span className="mono">docker compose up</span> lancé à la main,
                  hors Kantama, ne la voit pas.
                </p>
              </div>
            ) : null}
            <div className="vr-notes">
              {cle ? (
                <p className="gb-nt">
                  <Icone nom="shield-check" />
                  <span>
                    Chiffrées pour l&apos;agent <span className="mono">{groupee(cle.empreinte)}</span> · clé <span className="mono">{groupee(cle.annonce.key_id)}</span> ·
                    signature de l&apos;agent vérifiée dans ce navigateur. Comparez cette empreinte avec <span className="mono">kantama agent empreinte</span>.
                  </span>
                </p>
              ) : null}
              {connecteur?.kind === "observability" ? (
                <p className="gb-nt" data-source-suivi={connecteur.service}>
                  <Icone nom="plug" />
                  <span>
                    Source de suivi {connecteur.service} ({connecteur.provider}) · jeton attendu dans <span className="mono">{connecteur.token}</span>, en{" "}
                    <span className="mono">{connecteur.env}</span> seulement · utilisé par l&apos;agent seul, vers l&apos;adresse locale déclarée dans
                    kantama.yaml · donnez-lui un accès en lecture seule.
                  </span>
                </p>
              ) : connecteur ? (
                <p className="gb-nt" data-connecteur={connecteur.service}>
                  <Icone nom="plug" />
                  <span>
                    Connecteur {connecteur.provider ? PLATEFORMES[connecteur.provider].nom : ""} · jeton attendu dans <span className="mono">{connecteur.token}</span>, en{" "}
                    <span className="mono">{connecteur.env}</span> seulement · utilisé par l&apos;agent seul, vers{" "}
                    <span className="mono">{connecteur.provider ? PLATEFORMES[connecteur.provider].api : "—"}</span> (adresse fixe, compilée dans l&apos;agent) ·
                    donnez-lui les droits les plus réduits possibles (lecture, et les seuls gestes voulus).
                  </span>
                </p>
              ) : null}
              {connecteur && !fichier ? (
                <p className="gb-nt">
                  <Icone nom="info" />
                  <span>
                    Le jeton de cette cible se règle en <span className="mono">{connecteur.env}</span> :{" "}
                    <button type="button" className="bt disc" onClick={() => setEnv(connecteur.env)}>
                      passer en {connecteur.env}
                    </button>
                  </span>
                </p>
              ) : null}
              {fichier ? (
                <p className="gb-nt">
                  <Icone nom="file-check" />
                  <span>
                    Sur le serveur : <span className="mono">{fichier.file}</span> · révision {fichier.revision} · lisible par l&apos;agent seul (0600)
                    {fichier.kind === "app" ? " · passé au conteneur à chaque mise en ligne" : fichier.kind === "connector" || fichier.kind === "observability" ? " · jamais passé à un conteneur" : ""}
                  </span>
                </p>
              ) : null}
              {fichier?.kind === "compose" && !lit(fichier) ? (
                <>
                  <p className="gb-nt vr-nonlu" data-non-lu>
                    <Icone nom="file-x" />
                    <span>{phraseCompose(fichier, fichierCompose)}</span>
                  </p>
                  <p className="gb-nt">
                    <Icone nom="info" />
                    Ce service compose ne lit pas encore ce fichier. Ajoutez-le à son <span className="mono">env_file</span>, au format brut (Compose 2.30 ou plus) :
                  </p>
                  <pre className="gb-code vr-code">
                    {`services:\n  ${fichier.service}:\n    env_file:\n      - path: ${fichier.file}\n        format: raw`}
                  </pre>
                </>
              ) : null}
            </div>
          </div>
        </section>
      ) : (
        <section className="pn">
          <header className="pn-t">
            <b>Aucun service</b>
          </header>
          <div className="pn-c">
            <p className="gc-p">L&apos;agent n&apos;a annoncé aucun service : déclarez-les dans le kantama.yaml du serveur.</p>
          </div>
        </section>
      )}

      {enCours.length ? (
        <section className="pn">
          <header className="pn-t">
            <b>Lots en cours</b>
            <span className="pn-d">
              {serviceCourant} · {envCourant}
            </span>
          </header>
          <div className="pn-c">
            <table className="tb">
              <tbody>
                {enCours.map((x) => (
                  <tr key={x.ordre} className="vr-l" onClick={() => ouvrir(x.ordre)}>
                    <td>
                      {x.statut === "draft" ? (
                        <span className="et et-bleu">
                          <i className="d bleu" />à signer
                        </span>
                      ) : (
                        <span className="et et-n">
                          <i className="d" />
                          {LIBELLES_STATUT[x.statut]}
                        </span>
                      )}
                    </td>
                    <td className="mono">{x.changements.map((c) => `${c.op === "unset" ? "−" : ""}${c.name}`).join(", ")}</td>
                    <td className="num">
                      <button type="button" className={`bt ${x.statut === "draft" ? "sec-bleu" : "disc"}`} onClick={(e) => (e.stopPropagation(), ouvrir(x.ordre))}>
                        {x.statut === "draft" ? "Relire et signer" : "Voir"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {enAttente.length ? (
        <div className="gb-lot" role="region" aria-label="Lot en attente">
          <span className="gb-lot-i">
            <Enclos part={0.5} taille={18} etat="attente" />
          </span>
          <div>
            <b>
              {enAttente.length} changement{enAttente.length > 1 ? "s" : ""} en attente
            </b>
            <span>
              Appliqués ensemble après {deuxAppareils ? "deux signatures, sur deux appareils" : "une seule signature"} · {effet(fichier)}
            </span>
          </div>
          <button type="button" className="bt disc" onClick={() => setLots((l) => ({ ...l, [k]: {} }))} disabled={envoi}>
            Annuler le lot
          </button>
          <button type="button" className="bt bleu" onClick={relireEtSigner} disabled={!pret || envoi || !fichier}>
            <Empreinte />
            {envoi ? "Chiffrement…" : "Relire et signer le lot"}
          </button>
        </div>
      ) : null}

      {ordre ? (
        <TiroirOrdre
          ordre={ordre}
          onFermer={() => {
            setOrdre(null);
            charger();
          }}
          onChange={() => charger()}
        />
      ) : null}
    </Fragment>
  );
}
