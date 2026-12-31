"use client";
// Réglages du projet (planche v8 : C:projet-reglages) et Retirer le projet (C:destructive).
// Seulement des faits : manifeste, inventaire de l'agent, comptes de l'espace, sondes. Ce qui touche le serveur
// est un ORDRE signé que l'agent revérifie : core.project.pause / resume (une signature), core.project.remove
// (deux appareils, après la saisie exacte du nom). Rien n'est détruit sur le serveur : ni conteneur, ni sauvegarde.
// Seul le nom affiché (libellé de la console) s'écrit directement : il ne change rien sur le serveur.
// Chaque ligne dit d'où vient la règle et mène à la page où elle se change.

import { useParams, useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Icone } from "@/components/Icone";
import { Enclos } from "@/components/marque";
import { useSousMenu } from "@/components/projet/SousMenu";
import { Decouverte } from "@/components/projet/Decouverte";
import { TiroirOrdre } from "@/components/TiroirOrdre";
import { api, ErreurApi, type OrdreVue } from "@/lib/api";
import { confirmer } from "@/lib/confirmation";
import { nombre, type ReglagesProjet } from "@/lib/observation";
import "../projet.css";

const SECTIONS = ["Général", "Environnements", "Services non suivis", "Membres", "Signatures", "Zone sensible"];

function garde(g: ReglagesProjet["signatures"]["gardes"][number]): string {
  const parts = [];
  if (g.times_average) parts.push(`${nombre(g.times_average, 1)} × la moyenne du mois`);
  if (g.above) parts.push(`au-delà de ${nombre(g.above, 0)}${g.unit ? ` ${g.unit}` : ""}`);
  return parts.join(" ou ");
}

const ETATS_INTERRUPTEUR: Record<string, string> = { on: "activé", off: "désactivé" };

function Reglages() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const base = `/projets/${encodeURIComponent(nom)}`;
  const section = useSearchParams().get("section") ?? "";
  const routeur = useRouter();
  const [r, setR] = useState<ReglagesProjet | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [retrait, setRetrait] = useState(false);
  const [saisie, setSaisie] = useState("");
  const [ordre, setOrdre] = useState<OrdreVue | null>(null);
  const [enCours, setEnCours] = useState(false);
  const [erreurRetrait, setErreurRetrait] = useState<string | null>(null);
  const refs = useRef<Record<string, HTMLElement | null>>({});
  // Nom affiché : null hors édition ; erreur et envoi propres au champ.
  const [libelle, setLibelle] = useState<string | null>(null);
  const [erreurLibelle, setErreurLibelle] = useState<string | null>(null);
  const [envoiLibelle, setEnvoiLibelle] = useState(false);

  const charger = useCallback(async () => {
    try {
      setR(await api.get<ReglagesProjet>(`/v1/projets/${encodeURIComponent(nom)}/reglages`));
      setErreur(null);
    } catch (e) {
      if (e instanceof ErreurApi && e.statut === 404) routeur.replace("/");
      else setErreur(e instanceof Error ? e.message : "Réglages illisibles.");
    }
  }, [nom, routeur]);
  useEffect(() => {
    charger();
  }, [charger]);
  useEffect(() => {
    if (section) refs.current[section]?.scrollIntoView({ block: "nearest" });
  }, [section, r]);
  useEffect(() => {
    if (!retrait) return;
    const f = (e: KeyboardEvent) => e.key === "Escape" && setRetrait(false);
    document.addEventListener("keydown", f);
    return () => document.removeEventListener("keydown", f);
  }, [retrait]);

  useSousMenu("reglages", [
    { groupe: "Projet", items: SECTIONS.map((s) => ({ nom: s, href: `${base}/reglages?section=${encodeURIComponent(s)}`, actif: s === section })) },
  ]);

  /** Prépare l'ordre (le central fixe les octets) puis ouvre le tiroir de signature. */
  const preparer = async (action: string) => {
    if (!r) return;
    setEnCours(true);
    try {
      const env = r.environnements.find((e) => e.protege)?.nom ?? r.environnements[0]?.nom ?? "";
      const o = await api.post<OrdreVue>("/v1/ordres/preparation", { projet: nom, env, action, params: {} });
      setRetrait(false);
      setOrdre(o);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Préparation refusée.");
    } finally {
      setEnCours(false);
    }
  };

  /** Agent révoqué : aucun ordre ne se prépare plus ; le projet se retire de la console, confirmé par passkey. */
  const retirerDirect = async () => {
    if (!r) return;
    setEnCours(true);
    setErreurRetrait(null);
    try {
      const confirmation = await confirmer("projet.retrait", r.id);
      await api.post(`/v1/projets/${encodeURIComponent(nom)}/retrait-direct`, { nom: saisie, confirmation });
      setRetrait(false);
      routeur.replace("/");
    } catch (e) {
      setErreurRetrait(e instanceof Error ? e.message : "Retrait refusé.");
    } finally {
      setEnCours(false);
    }
  };

  const enregistrerLibelle = async () => {
    if (libelle === null || !r) return;
    const v = libelle.split(/\s+/).filter(Boolean).join(" ");
    if (!v || v.length > 80) {
      setErreurLibelle("De 1 à 80 caractères.");
      return;
    }
    setEnvoiLibelle(true);
    try {
      const x = await api.put<{ nom: string; libelle: string }>(`/v1/projets/${encodeURIComponent(nom)}/libelle`, { libelle: v });
      setR({ ...r, libelle: x.libelle });
      setLibelle(null);
      setErreurLibelle(null);
    } catch (e) {
      setErreurLibelle(e instanceof Error ? e.message : "Enregistrement refusé.");
    } finally {
      setEnvoiLibelle(false);
    }
  };

  if (erreur && !r) return <p className="k-err">{erreur}</p>;
  if (!r) return <div className="tt"><div><h1>Réglages</h1><p className="k-pouls">Lecture…</p></div></div>;

  const exact = saisie === r.nom;
  const direct = r.retrait_direct === true;
  const ref = (s: string) => (el: HTMLElement | null) => {
    refs.current[s] = el;
  };
  const sondes = r.integrations.sondes;
  const canaux = r.integrations.canaux ?? [];
  const dns = r.integrations.dns;
  const interrupteurs = r.interrupteurs ?? [];
  return (
    <>
      <div className="tt">
        <div>
          <h1>Réglages</h1>
          <p>{r.libelle !== r.nom ? `${r.libelle} · ` : ""}{r.nom} · ce qui touche le serveur est signé comme un ordre</p>
        </div>
      </div>
      <div className="gb-g2e gb-fill">
        <div className="gb-col">
          <section className="pn" ref={ref("Général")}>
            <header className="pn-t">
              <b>Général</b>
            </header>
            <div className="pn-c">
              <div className="gb-form">
                <div className="ch">
                  <label htmlFor="k-libelle">Nom affiché</label>
                  {libelle === null ? (
                    <div className="in-f k-rg-lu">
                      <span className="k-rg-v">{r.libelle}</span>
                      <button type="button" className="bt disc" onClick={() => (setLibelle(r.libelle), setErreurLibelle(null))} aria-label="Modifier le nom affiché">
                        <Icone nom="pencil" />
                        Modifier
                      </button>
                    </div>
                  ) : (
                    <form className="k-rg-ed" onSubmit={(e) => (e.preventDefault(), enregistrerLibelle())}>
                      <div className={`in-f${erreurLibelle ? " err" : ""}`}>
                        <input id="k-libelle" className="k-in" value={libelle} maxLength={80} autoComplete="off" autoFocus aria-invalid={!!erreurLibelle}
                          aria-describedby="k-libelle-a" onChange={(e) => (setLibelle(e.target.value), setErreurLibelle(null))}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              e.stopPropagation();
                              setLibelle(null);
                            }
                          }} />
                      </div>
                      <div className="k-rg-bts">
                        <button type="button" className="bt disc" onClick={() => (setLibelle(null), setErreurLibelle(null))} disabled={envoiLibelle}>
                          Annuler
                        </button>
                        <button type="submit" className="bt sec" disabled={envoiLibelle}>
                          {envoiLibelle ? "Enregistrement…" : "Enregistrer"}
                        </button>
                      </div>
                    </form>
                  )}
                  <small id="k-libelle-a" className={erreurLibelle ? "err" : "t4"}>
                    {erreurLibelle ?? "Libellé de la console, pour l'espace. Rien ne change sur le serveur."}
                  </small>
                </div>
                <div className="ch">
                  <label>Nom technique</label>
                  <div className="in-f mono">{r.nom}</div>
                  <small className="t4">celui de kantama.yaml, fixe</small>
                </div>
                <div className="ch">
                  <label>Identifiant</label>
                  <div className="in-f mono">{r.id} · permanent</div>
                </div>
                <div className="ch">
                  <label>Dépôt</label>
                  <div className="in-f k-rg-lu">
                    <Icone nom="github" />
                    <span className="k-rg-v">
                      {r.source
                        ? `${r.source.chemin} · branche ${r.source.branche}${r.source.commit ? ` · ${r.source.commit.slice(0, 7)}${r.source.sujet ? ` ${r.source.sujet}` : ""}` : ""}`
                        : r.depots.length
                          ? [...new Set(r.depots.map((d) => `${d.service} · branche ${d.branche}`))].join(" · ")
                          : `kantama.yaml · ${r.manifeste_sha256 ? r.manifeste_sha256.slice(0, 12) : "empreinte inconnue"} (aucun déploiement depuis Git déclaré)`}
                    </span>
                  </div>
                  <small className={r.source?.erreur ? "err" : "t4"}>
                    {r.source?.erreur ?? (r.source || r.depots.length ? "bloc source de kantama.yaml · " : "déclarez un bloc source dans kantama.yaml · ")}
                    <Link href={`${base}/deploiements`}>Déploiements</Link>
                  </small>
                </div>
              </div>
            </div>
          </section>
          <section className="pn" ref={ref("Environnements")}>
            <header className="pn-t">
              <b>Environnements</b>
            </header>
            <div className="pn-c">
              <table className="tb">
                <thead>
                  <tr>
                    <th>Environnement</th>
                    <th>Signatures</th>
                    <th>Actions déclarées</th>
                    <th>Interrupteurs</th>
                  </tr>
                </thead>
                <tbody>
                  {r.environnements.map((e) => (
                    <tr key={e.nom}>
                      <td>
                        {e.protege ? <Icone nom="lock" /> : null} {e.nom}
                      </td>
                      <td className="num mono">{e.signatures_min === e.signatures_max ? e.signatures_max : `${e.signatures_min} à ${e.signatures_max}`}</td>
                      <td className="num">
                        <Link href={`${base}/actions`}>{e.actions}</Link>
                      </td>
                      <td>
                        {(() => {
                          const ici = interrupteurs.filter((x) => !x.envs.length || x.envs.includes(e.nom));
                          return ici.length ? (
                            <Link href={`${base}/interrupteurs`} className="k-rg-int">
                              {ici.map((x) => (
                                <span key={x.id}>
                                  <i className={`d ${x.erreur ? "panne" : x.etat === "on" ? "alerte" : "ok"}`} />
                                  {x.libelle} : {ETATS_INTERRUPTEUR[x.etat] ?? x.etat}
                                </span>
                              ))}
                            </Link>
                          ) : (
                            <span className="t4">aucun</span>
                          );
                        })()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
          <section className="pn gb-pl">
            <header className="pn-t">
              <b>Intégrations</b>
            </header>
            <div className="pn-c">
              <dl className="pr">
                <div>
                  <dt>Sonde externe</dt>
                  <dd>
                    <Link href={`${base}/observer`}>
                      {sondes.length ? <i className={`d ${sondes.every((s) => s.ok) ? "ok" : "panne"}`} /> : null}
                      {sondes.length
                        ? `${sondes.length} sonde${sondes.length > 1 ? "s" : ""} · ${sondes.filter((s) => s.ok).length} en bonne santé · depuis le serveur, par l'agent`
                        : "aucune (health.http dans kantama.yaml)"}
                    </Link>
                  </dd>
                </div>
                <div>
                  <dt>Notifications</dt>
                  <dd>
                    <Link href="/alertes/reglages">
                      {canaux.length || r.integrations.webhook
                        ? [
                            ...canaux.map((k) => `${k.libelle} (${k.type}${k.actif ? "" : ", en pause"}${k.dernier_ok === false ? ", dernier envoi en échec" : ""})`),
                            ...(r.integrations.webhook ? ["webhook signé de l'espace"] : []),
                          ].join(" · ")
                        : "aucun canal réglé · régler"}
                    </Link>
                  </dd>
                </div>
                <div>
                  <dt>Webhook GitHub</dt>
                  <dd>
                    <Link href={`${base}#plateformes`}>
                      {r.integrations.github.length ? <span className="mono">connecteur {r.integrations.github.join(", ")}</span> : "aucun connecteur GitHub (connectors dans kantama.yaml)"}
                    </Link>
                  </dd>
                </div>
                <div>
                  <dt>Domaine</dt>
                  <dd>
                    <Link href={`${base}/dns`}>
                      {r.integrations.domaines.length ? r.integrations.domaines.join(" · ") : dns?.noms.length ? dns.noms.join(" · ") : "aucun domaine déclaré (dns dans kantama.yaml)"}
                      {dns?.enregistrements ? ` · ${dns.conformes}/${dns.enregistrements} enregistrement${dns.enregistrements > 1 ? "s" : ""} DNS conforme${dns.conformes > 1 ? "s" : ""}` : ""}
                    </Link>
                  </dd>
                </div>
              </dl>
            </div>
          </section>
          <section className="pn gb-pl" ref={ref("Services non suivis")}>
            <header className="pn-t">
              <b>Services non suivis</b>
              <span className="pn-d">vus dans Docker</span>
            </header>
            <div className="pn-c">
              <Decouverte d={r.decouverte} base={base} versionAgent={r.agent?.version ?? null} />
            </div>
          </section>
        </div>
        <div className="gb-col">
          <section className="pn" ref={ref("Signatures")}>
            <header className="pn-t">
              <b>Signatures</b>
            </header>
            <div className="pn-c">
              <dl className="pr">
                <div>
                  <dt>Expiration d&apos;un ordre</dt>
                  <dd>
                    <span className="mono">{Math.round(r.signatures.expiration_s / 60)} min</span>
                    <span className="t4">fixée par le central, pour tous les projets</span>
                  </dd>
                </div>
                <div>
                  <dt>Appareils requis en production</dt>
                  <dd>
                    {r.signatures.appareils_production === 2 ? "2 différents pour les actions doubles" : r.signatures.appareils_production === 1 ? "1" : <span className="t4">pas d&apos;environnement protégé</span>}
                    <Link href={`${base}/actions`} className="t4">
                      niveau des actions dans kantama.yaml
                    </Link>
                  </dd>
                </div>
                <div>
                  <dt>Signer depuis une notification</dt>
                  <dd>
                    jamais
                    <span className="t4">par conception : une notification ouvre l&apos;ordre, qui se relit et se signe dans Kantama</span>
                  </dd>
                </div>
                <div>
                  <dt>Garde montant inhabituel</dt>
                  <dd>
                    {r.signatures.gardes.length ? r.signatures.gardes.map(garde).join(" ; ") : <span className="t4">aucune déclarée</span>}
                    <Link href={`${base}/actions`} className="t4">
                      paramètre unusual des actions dans kantama.yaml
                    </Link>
                  </dd>
                </div>
              </dl>
            </div>
          </section>
          <section className="pn gb-pl" ref={ref("Membres")}>
            <header className="pn-t">
              <b>Membres</b>
              <span className="pn-d">
                {r.membres.length} personne{r.membres.length > 1 ? "s" : ""}
              </span>
            </header>
            <div className="pn-c">
              <table className="tb">
                <thead>
                  <tr>
                    <th>Membre</th>
                    <th>Rôle</th>
                    <th>Appareils</th>
                  </tr>
                </thead>
                <tbody>
                  {r.membres.map((m) => (
                    <tr key={m.email}>
                      <td>
                        {m.nom} {m.vous ? <span className="t4">· vous</span> : null}
                      </td>
                      <td>{m.role}</td>
                      <td className="t3">
                        {m.passkeys} passkey{m.passkeys > 1 ? "s" : ""}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="k-in-vide k-pad">
                Inviter un membre et régler son rôle dans chaque environnement (lecteur, préparateur, signataire) : <a href="/membres">page Membres</a>.
              </p>
            </div>
          </section>
          <section className="pn gb-zone" ref={ref("Zone sensible")}>
            <header className="pn-t">
              <b>Zone sensible</b>
            </header>
            <div className="pn-c">
              <div className="gb-zr">
                <div>
                  <b>{r.en_pause ? "Projet en pause" : "Mettre en pause"}</b>
                  <span>
                    {direct
                      ? "Agent révoqué : aucun ordre ne peut plus être exécuté sur ce serveur, la pause n'a plus d'objet."
                      : r.en_pause
                        ? "L'agent refuse tout ordre sauf la reprise et le retrait ; la surveillance et les sauvegardes continuent."
                        : "L'agent refuse tout ordre ; la surveillance et les sauvegardes continuent. Réversible à tout moment."}
                  </span>
                </div>
                <button type="button" className="bt sec" disabled={enCours || direct} onClick={() => preparer(r.en_pause ? "core.project.resume" : "core.project.pause")}>
                  <Icone nom={r.en_pause ? "play" : "pause"} />
                  {r.en_pause ? "Reprendre" : "Mettre en pause"}
                </button>
              </div>
              <div className="gb-zr">
                <div>
                  <b>Retirer le projet</b>
                  <span>
                    {direct
                      ? "Agent révoqué : le projet quitte la console avec une confirmation par passkey. Rien n'est touché sur le serveur ; journal et ordres restent."
                      : "L'agent est détaché ; les sauvegardes restent sur le serveur, l'activité dans le journal de l'espace. Deux signatures."}
                  </span>
                </div>
                <button type="button" className="bt danger" onClick={() => (setSaisie(""), setErreurRetrait(null), setRetrait(true))}>
                  <Icone nom="trash-2" />
                  Retirer le projet
                </button>
              </div>
            </div>
          </section>
        </div>
      </div>
      {erreur ? <p className="k-err">{erreur}</p> : null}
      {retrait ? (
        <>
          <div className="vl" onClick={() => setRetrait(false)} />
          <div className="mo" style={{ width: 520 }} role="dialog" aria-modal="true" aria-labelledby="k-retrait-t">
            <div className="mo-h">
              <span className="gb-mi">
                <Icone nom="alert-triangle" />
              </span>
              <b id="k-retrait-t">Retirer {r.nom} ?</b>
              <button type="button" className="dt-x" aria-label="Fermer" onClick={() => setRetrait(false)}>
                <Icone nom="x" />
              </button>
            </div>
            <div className="mo-c">
              <ul className="gb-ul gb-ul-s">
                <li>
                  {direct ? (
                    <>
                      <b>L&apos;agent {r.agent ? `${r.agent.empreinte.slice(0, 4)}…${r.agent.empreinte.slice(-4)} ` : ""}est déjà révoqué</b>
                      <span>aucun ordre ne lui parvient plus : le projet quitte seulement la console</span>
                    </>
                  ) : (
                    <>
                      <b>L&apos;agent {r.agent ? `${r.agent.empreinte.slice(0, 4)}…${r.agent.empreinte.slice(-4)}` : ""} est détaché</b>
                      <span>plus aucun ordre ni surveillance pour {r.nom}</span>
                    </>
                  )}
                </li>
                <li>
                  <b>Les sauvegardes restent sur le serveur</b>
                  <span>l&apos;agent ne les efface pas : restaurables depuis un nouveau projet</span>
                </li>
                <li>
                  <b>Les services ne s&apos;arrêtent pas</b>
                  <span>Kantama ne touche pas à vos conteneurs</span>
                </li>
              </ul>
              <div className="ch">
                <label htmlFor="k-retrait-nom">
                  Tapez <span className="mono">{r.nom}</span> pour confirmer
                </label>
                <div className={`in-f mono${exact ? " gb-ok" : ""}`}>
                  <input id="k-retrait-nom" className="k-in" value={saisie} onChange={(e) => setSaisie(e.target.value)} autoComplete="off" spellCheck={false} autoFocus />
                  {exact ? (
                    <span className="gb-okc">
                      <Icone nom="check" />
                      nom exact
                    </span>
                  ) : null}
                </div>
              </div>
              <p className="gb-nt">
                <Enclos part={1} taille={14} etat="vous" />
                <span>
                  {direct ? (
                    "Votre passkey confirme le retrait ; un seul appareil suffit, rien n'étant exécuté sur le serveur."
                  ) : (
                    <>
                      Ensuite, votre passkey signera l&apos;ordre <span className="mono">core.project.remove</span> ; un second appareil devra confirmer.
                    </>
                  )}
                </span>
              </p>
              {erreurRetrait ? <p className="k-err">{erreurRetrait}</p> : null}
            </div>
            <div className="mo-f">
              <button type="button" className="bt sec" onClick={() => setRetrait(false)}>
                Annuler
              </button>
              <button type="button" className="bt danger" disabled={!exact || enCours} onClick={() => (direct ? retirerDirect() : preparer("core.project.remove"))}>
                <Enclos part={1} taille={14} etat="vous" />
                {direct ? (enCours ? "Confirmation…" : "Retirer et confirmer") : "Retirer et signer"}
              </button>
            </div>
          </div>
        </>
      ) : null}
      {ordre ? (
        <TiroirOrdre
          ordre={ordre}
          onChange={setOrdre}
          onFermer={() => {
            setOrdre(null);
            setTimeout(charger, 800);
          }}
        />
      ) : null}
    </>
  );
}

export default function PageReglages() {
  return (
    <Suspense>
      <Reglages />
    </Suspense>
  );
}
