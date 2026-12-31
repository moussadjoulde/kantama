"use client";
// Sauvegardes d'un projet (planche v8 : C:projet-sauvegardes). Lot 5.
// L'agent fait chaque sauvegarde sur le serveur et la chiffre pour sa propre clé : la console n'en voit que
// des métadonnées (taille, empreinte du fichier chiffré, durée, tables). Lancer une sauvegarde ou une
// restauration d'essai est un ordre signé (core.backup.run, core.backup.test), relu dans le tiroir.

import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Icone } from "@/components/Icone";
import { TiroirOrdre } from "@/components/TiroirOrdre";
import { api, ErreurApi, type EnvoiHorsSite, type EssaiSauvegarde, type OrdreVue, type SauvegardeDeclaree, type SauvegardesProjet } from "@/lib/api";
import { useFlux, useInventaire } from "@/lib/flux";
import { useSousMenu } from "@/components/projet/SousMenu";

import { date, dureeMs, heure, idCourt, ilYA, periode, taille } from "@/lib/ordre";
import { DECLENCHE, EtapesEssai, EtatEssai } from "../../../sauvegardes/communs";
import "../../../sauvegardes/sauvegardes.css";

function source(b: SauvegardeDeclaree): string {
  if (b.kind === "postgres") return `postgres · ${b.database} · service ${b.service}`;
  return b.path ? `dossier ${b.path}` : `volume ${b.volume}`;
}

/** État de la copie hors site d'une sauvegarde (colonne et panneau). */
function EtatHorsSite({ e }: { e?: EnvoiHorsSite | null }) {
  if (!e) return <span className="t4">pas encore envoyée</span>;
  if (e.status === "succeeded")
    return (
      <span className="et et-ok" title={e.key}>
        <i className="d ok" />
        déposée
      </span>
    );
  return (
    <span className="et et-panne" title={e.error}>
      <i className="d panne" />
      échec
    </span>
  );
}

export default function Sauvegardes() {
  const { nom: brut } = useParams<{ nom: string }>();
  const nom = decodeURIComponent(brut);
  const [v, setV] = useState<SauvegardesProjet | null>(null);
  const [choix, setChoix] = useState<string | null>(null);
  const [inconnu, setInconnu] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);
  const [ouvert, setOuvert] = useState<OrdreVue | null>(null);
  const [enCours, setEnCours] = useState<string | null>(null);

  const charger = useCallback(async () => {
    try {
      const r = await api.get<SauvegardesProjet>(`/v1/projets/${encodeURIComponent(nom)}/sauvegardes`);
      setV(r);
      setChoix((c) => c ?? r.sauvegardes[0]?.name ?? null);
    } catch (e) {
      if (e instanceof ErreurApi && e.statut === 404) setInconnu(true);
      else setErreur(e instanceof Error ? e.message : "Chargement impossible.");
    }
  }, [nom]);

  useEffect(() => {
    charger();
  }, [charger]);

  useFlux((e) => {
    if (e.type.startsWith("ordre.") || e.type.startsWith("sauvegarde.") || e.type.startsWith("agent.")) charger();
  });
  // L'inventaire de l'agent suit le résultat (ou l'avis) : on relit à son arrivée.
  useInventaire((i) => {
    if (!i || i.projet === null || i.projet === nom) charger();
  });

  const b = v?.sauvegardes.find((x) => x.name === choix) ?? null;
  const essais = useMemo(() => {
    const m = new Map<string, EssaiSauvegarde>();
    for (const l of [...(v?.historique ?? [])].reverse()) if (l.sorte === "essai" && l.copie && l.essai) m.set(l.copie, l.essai);
    if (b?.last_test?.backup_id) m.set(b.last_test.backup_id, b.last_test);
    return m;
  }, [v, b]);

  async function preparer(action: "core.backup.run" | "core.backup.test", id?: string) {
    if (!b) return;
    setErreur(null);
    setEnCours(`${action}:${id ?? ""}`);
    try {
      const params: Record<string, string> = { backup: b.name };
      if (id) params.id = id;
      setOuvert(await api.post<OrdreVue>("/v1/ordres/preparation", { projet: nom, env: b.env, action, params }));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Préparation impossible.");
    } finally {
      setEnCours(null);
    }
  }

  // Partie B : sous-liste du menu (planche : Bases, Fichiers).
  const demande = useSearchParams().get("sauvegarde");
  useEffect(() => {
    if (demande) setChoix(demande);
  }, [demande]);
  const lien = (n: string) => `/projets/${encodeURIComponent(nom)}/sauvegardes?sauvegarde=${encodeURIComponent(n)}`;
  useSousMenu("sauvegardes", [
    { groupe: "Bases", items: (v?.sauvegardes ?? []).filter((x) => x.kind === "postgres").map((x) => ({ nom: `${x.service ?? "postgres"} · ${x.database ?? x.name}`, href: lien(x.name), etat: "ok" as const, actif: x.name === choix })) },
    { groupe: "Fichiers", attente: 0, items: (v?.sauvegardes ?? []).filter((x) => x.kind === "files").map((x) => ({ nom: x.name, href: lien(x.name), etat: "ok" as const, actif: x.name === choix })) },
  ].filter((g) => !v || g.items.length), !!v);

  if (inconnu) {
    return (
      <div className="tt">
        <div>
          <h1>Projet inconnu</h1>
          <p>
            Aucun agent n&apos;annonce de projet « {nom} ». <Link href="/">Retour à la vue d&apos;ensemble</Link>
          </p>
        </div>
      </div>
    );
  }

  const t = Date.now() / 1000;
  const derniere = b?.copies[0];
  const hs = b?.offsite;
  const envoi = derniere?.offsite;
  const lienCle = hs ? `/projets/${encodeURIComponent(nom)}/variables?cible=${encodeURIComponent(hs.target)}` : "";
  const muet = !!v?.agent?.muet;
  const occupe = !!enCours || !!b?.running || muet || !v?.agent;

  return (
    <>
      <div className="tt">
        <div>
          <h1>Sauvegardes</h1>
          <p>Une sauvegarde n&apos;est comptée que si sa restauration a été essayée</p>
        </div>
        <div className="tt-d">
          {v && v.sauvegardes.length > 1 ? (
            <span className="seg" role="tablist" aria-label="Sauvegarde">
              {v.sauvegardes.map((x) => (
                <button key={x.name} type="button" role="tab" aria-selected={x.name === choix} className={x.name === choix ? "on" : ""} onClick={() => setChoix(x.name)}>
                  {x.name}
                </button>
              ))}
            </span>
          ) : null}
          {b ? (
            <>
              <button type="button" className="bt sec-bleu" disabled={occupe || !b.copies.length} onClick={() => preparer("core.backup.test")}>
                <Icone nom="flask-conical" />
                Essai de restauration
              </button>
              <button type="button" className="bt sec-bleu" disabled={occupe} onClick={() => preparer("core.backup.run")}>
                <Icone nom="archive" />
                Lancer une sauvegarde
              </button>
            </>
          ) : null}
        </div>
      </div>

      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {v === null ? <p className="k-pouls t4">chargement…</p> : null}
      {v && v.sauvegardes.length === 0 ? (
        <div className="vd">
          <span className="vd-i">
            <Icone nom="archive" />
          </span>
          <b>Aucune sauvegarde déclarée</b>
          <p>
            Ajoutez un bloc <span className="mono">backups</span> au kantama.yaml du projet : l&apos;agent fera les sauvegardes sur le serveur, chiffrées pour sa propre clé.
          </p>
        </div>
      ) : null}

      {b ? (
        <>
          {b.last_error && (!derniere || b.last_error.at > derniere.at) ? (
            <div className="gb-ban">
              <Icone nom="alert-triangle" />
              <div>
                <b>Dernière sauvegarde en échec · {date(b.last_error.at)}</b>
                <p>{b.last_error.reason}</p>
              </div>
            </div>
          ) : null}
          {hs && derniere && !hs.secret_set ? (
            <div className="gb-ban">
              <Icone nom="alert-triangle" />
              <div>
                <b>Copie hors site en attente de sa clé</b>
                <p>
                  Saisissez la variable <span className="mono">{hs.secret}</span> dans <Link href={lienCle}>Variables · {hs.target}</Link> : l&apos;agent enverra la dernière sauvegarde dans l&apos;heure.
                </p>
              </div>
            </div>
          ) : hs && envoi?.status === "failed" ? (
            <div className="gb-ban">
              <Icone nom="alert-triangle" />
              <div>
                <b>Copie hors site en échec · {date(envoi.at)}</b>
                <p>{envoi.error} · l&apos;agent retente toutes les heures.</p>
              </div>
            </div>
          ) : null}
          <div className="kpis gb-k5">
            <div className={`kpi ${derniere ? "st-ok" : "st-ambre"}`}>
              <span className="kpi-l">Dernière sauvegarde</span>
              <span className="kpi-v">
                <b>{derniere ? heure(derniere.at) : "aucune"}</b>
              </span>
              <span className="kpi-n">{derniere ? `${ilYA(derniere.at, t)} · ${DECLENCHE[derniere.trigger]}` : `prochaine ${date(b.next_at)}`}</span>
            </div>
            <div className={`kpi ${b.last_test?.status === "succeeded" ? "st-ok" : b.last_test ? "st-rouge" : "st-ambre"}`}>
              <span className="kpi-l">Dernier essai</span>
              <span className="kpi-v">
                <b>{b.last_test ? (b.last_test.status === "succeeded" ? "réussi" : "échec") : "jamais"}</b>
              </span>
              <span className={`kpi-n ${b.last_test?.status === "failed" ? "rouge" : ""}`}>
                {b.last_test ? `${heure(b.last_test.at)} · ${dureeMs(b.last_test.duration_ms)}` : b.test_every ? `planifié tous les ${periode(b.test_every)}` : "sur ordre signé seulement"}
              </span>
            </div>
            <div className="kpi st-ok">
              <span className="kpi-l">Taille</span>
              <span className="kpi-v">
                <b>{derniere ? taille(derniere.size) : "—"}</b>
              </span>
              <span className="kpi-n">chiffrée · {b.copies.reduce((n, c) => n + c.size, 0) ? `${taille(b.copies.reduce((n, c) => n + c.size, 0))} gardés` : "rien de gardé"}</span>
            </div>
            <div className="kpi st-ok">
              <span className="kpi-l">Rétention</span>
              <span className="kpi-v">
                <b>{b.keep}</b>
                <span>sauvegardes</span>
              </span>
              <span className="kpi-n">
                tous les {periode(b.every)}
                {b.at ? ` à ${b.at} UTC` : ""} · prochaine {date(b.next_at)}
              </span>
            </div>
            <div className="kpi st-ok">
              <span className="kpi-l">Chiffrement</span>
              <span className="kpi-v">
                <b>{hs ? "agent + secours" : "agent"}</b>
              </span>
              <span className="kpi-n">
                {hs ? `copie hors site pour la clé de secours ${hs.recovery_key.slice(0, 8)}…` : `clé détenue par ${v?.agent ? idCourt(v.agent.id) : "l'agent"}`}
              </span>
            </div>
          </div>

          <div className="gb-g2 gb-fill">
            <section className="pn gb-pl">
              <header className="pn-t">
                <b>Sauvegardes · {b.name}</b>
                <span className="pn-d">{source(b)} · gardées sur le serveur, chiffrées</span>
              </header>
              <div className="pn-c">
                <table className="tb sv-t">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Déclenchée</th>
                      <th className="num">Taille</th>
                      <th className="num">Durée</th>
                      <th>Essai de restauration</th>
                      {hs ? <th>Hors site</th> : null}
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {b.copies.length === 0 ? (
                      <tr>
                        <td colSpan={hs ? 7 : 6} className="t4">
                          Aucune sauvegarde gardée pour l&apos;instant{b.running ? " · une sauvegarde est en cours" : ""}.
                        </td>
                      </tr>
                    ) : null}
                    {b.copies.map((c) => (
                      <tr key={c.id}>
                        <td className="t2" title={c.id}>
                          {date(c.at)}
                          <span className="mono t4 sv-id">{c.id}</span>
                        </td>
                        <td className="t3">{DECLENCHE[c.trigger] ?? c.trigger}</td>
                        <td className="num mono">{taille(c.size)}</td>
                        <td className="num mono t3">{dureeMs(c.duration_ms)}</td>
                        <td>
                          <EtatEssai e={essais.get(c.id)} jamais="non testée" />
                        </td>
                        {hs ? (
                          <td>
                            <EtatHorsSite e={c.offsite} />
                          </td>
                        ) : null}
                        <td>
                          <button type="button" className="bt sec-bleu sv-ic" title="Essayer de restaurer cette sauvegarde" aria-label={`Essayer de restaurer ${c.id}`}
                            disabled={occupe} onClick={() => preparer("core.backup.test", c.id)}>
                            <Icone nom="flask-conical" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
            <section className="pn gb-pl">
              <header className="pn-t">
                <b>{b.last_test ? `Essai de ${heure(b.last_test.at)}` : "Essai de restauration"}</b>
                {b.last_test ? <EtatEssai e={b.last_test} /> : null}
              </header>
              <div className="pn-c">
                {b.last_test ? <EtapesEssai e={b.last_test} /> : <p className="gc-p">Aucun essai pour l&apos;instant : lancez-en un, il ne touche jamais la base en place.</p>}
                <div className="gb-cmp">
                  <div>
                    <b>Essai de restauration</b>
                    <span>Dans un conteneur jetable sans réseau, sur le serveur. Ne touche jamais la production. Une signature.</span>
                  </div>
                  <div>
                    <b>Restauration réelle</b>
                    <span>Pas encore proposée : remplacer la base en place exigera deux signatures et une confirmation forte.</span>
                  </div>
                </div>
              </div>
            </section>
          </div>

          <section className="pn">
            <header className="pn-t">
              <b>Copie hors site</b>
              <span className="pn-d">{hs ? `${hs.kind.toUpperCase()} · ${hs.bucket}` : "non déclarée"}</span>
            </header>
            <div className="pn-c">
              {hs ? (
                <table className="tb">
                  <tbody>
                    <tr>
                      <td className="t3">Destination</td>
                      <td className="mono">
                        {hs.endpoint}/{hs.bucket}
                        {hs.prefix ? `/${hs.prefix}` : ""}
                      </td>
                    </tr>
                    <tr>
                      <td className="t3">Dans le bucket</td>
                      <td>
                        {hs.kept} copie{hs.kept > 1 ? "s" : ""} · {hs.keep} gardées au plus
                      </td>
                    </tr>
                    <tr>
                      <td className="t3">Clé du stockage</td>
                      <td>
                        {hs.secret_set ? (
                          <span className="et et-ok">
                            <i className="d ok" />
                            saisie
                          </span>
                        ) : (
                          <span className="et et-alerte">
                            <i className="d alerte" />
                            à saisir
                          </span>
                        )}{" "}
                        <span className="t4">
                          · variable <span className="mono">{hs.secret}</span> en {hs.env} · <Link href={lienCle}>Variables</Link>
                        </span>
                      </td>
                    </tr>
                    <tr>
                      <td className="t3">Clé de secours</td>
                      <td>
                        <span className="mono" title={hs.recovery_key}>
                          {hs.recovery_key.slice(0, 16)}…
                        </span>{" "}
                        <span className="t4">· la clé privée n&apos;est jamais sur le serveur</span>
                      </td>
                    </tr>
                    <tr>
                      <td className="t3">Dernier envoi</td>
                      <td>
                        <EtatHorsSite e={envoi} />
                        {envoi ? (
                          <span className="t4">
                            {" "}
                            · {date(envoi.at)}
                            {envoi.size ? ` · ${taille(envoi.size)}` : ""} · {dureeMs(envoi.duration_ms)}
                            {envoi.error ? ` · ${envoi.error}` : ""}
                          </span>
                        ) : null}
                      </td>
                    </tr>
                  </tbody>
                </table>
              ) : null}
              <div className="gb-cmp">
                {hs ? (
                  <div>
                    <b>Restaurer sans le serveur</b>
                    <span>
                      Téléchargez la copie depuis le bucket, puis <span className="mono">kantama agent secours dechiffrer COPIE.ksv</span> avec la clé privée de secours : vous obtenez le pg_dump ou l&apos;archive des fichiers.
                    </span>
                  </div>
                ) : (
                  <div>
                    <b>Pourquoi</b>
                    <span>Les sauvegardes restent sur le serveur, chiffrées pour la clé de l&apos;agent : si le serveur est perdu, elles le sont avec lui.</span>
                  </div>
                )}
                {hs ? (
                  <div>
                    <b>À chaque sauvegarde</b>
                    <span>L&apos;agent la rechiffre pour la clé de secours, la dépose, relit sa taille. Un échec ne fait pas échouer la sauvegarde ; il est retenté toutes les heures.</span>
                  </div>
                ) : (
                  <div>
                    <b>Comment</b>
                    <span>
                      <span className="mono">kantama agent secours generer</span> crée la clé de secours ; déclarez un bloc <span className="mono">offsite</span> (R2, Hetzner, B2, S3…) et{" "}
                      <span className="mono">offsite: nom</span> sur la sauvegarde, puis saisissez la clé du stockage dans Variables.
                    </span>
                  </div>
                )}
              </div>
            </div>
          </section>

          <section className="pn">
            <header className="pn-t">
              <b>Historique</b>
              <span className="pn-d">résultats et avis signés par l&apos;agent · métadonnées seulement</span>
            </header>
            <div className="pn-c">
              <table className="tb">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Opération</th>
                    <th>Sauvegarde</th>
                    <th>État</th>
                    <th className="num">Durée</th>
                  </tr>
                </thead>
                <tbody>
                  {(v?.historique ?? []).filter((l) => l.nom === b.name).length === 0 ? (
                    <tr>
                      <td colSpan={5} className="t4">
                        Rien encore.
                      </td>
                    </tr>
                  ) : null}
                  {(v?.historique ?? [])
                    .filter((l) => l.nom === b.name)
                    .slice(0, 20)
                    .map((l) => (
                      <tr key={l.id}>
                        <td className="t3">{date(l.at)}</td>
                        <td>
                          {l.sorte === "essai" ? "Essai de restauration" : "Sauvegarde"} <span className="t4">· {DECLENCHE[l.declenchement]}</span>
                        </td>
                        <td className="mono t3">{l.copie ?? "—"}</td>
                        <td>
                          {l.statut === "succeeded" ? (
                            <span className="et et-ok">
                              <i className="d ok" />
                              réussi
                            </span>
                          ) : (
                            <span className="et et-panne">
                              <i className="d panne" />
                              échec · {l.raison}
                            </span>
                          )}
                        </td>
                        <td className="num mono t3">{l.duree_ms != null ? dureeMs(l.duree_ms) : "—"}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      ) : null}

      {ouvert ? (
        <TiroirOrdre
          ordre={ouvert}
          onFermer={() => setOuvert(null)}
          onChange={(o) => {
            setOuvert(o);
            charger();
          }}
        />
      ) : null}
    </>
  );
}
