"use client";
// Accès des assistants (lot 6, serveur MCP). Un assistant (Claude Code, Claude Desktop…) consulte les projets
// et PRÉPARE des ordres ; il ne peut ni signer ni approuver : chaque ordre qu'il prépare arrive dans À signer,
// signalé comme tel, et attend votre passkey. Les jetons sont montrés une seule fois, gardés hachés.
// Rien ici n'attend de signature : aucun bleu sur cette page.

import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Fantome } from "@/components/planche";
import { api, type JetonAssistant, type ReglagesAssistants } from "@/lib/api";
import { useFlux } from "@/lib/flux";
import { date, ilYA } from "@/lib/ordre";
import "../alertes/alertes.css";
import "./assistants.css";

const PORTEES = [
  { id: "lecture", texte: "Lecture seule", aide: "Projets, agents, déploiements, alertes, erreurs, sauvegardes, journal et ordres." },
  { id: "preparation", texte: "Lecture + préparation", aide: "Peut aussi préparer un ordre ; vous le relisez et le signez dans À signer." },
] as const;

const ETATS: Record<JetonAssistant["etat"], { classe: string; point: string; texte: string }> = {
  actif: { classe: "et-ok", point: "ok", texte: "actif" },
  expire: { classe: "et-n", point: "", texte: "expiré" },
  revoque: { classe: "et-n", point: "", texte: "révoqué" },
};

function Copier({ texte, libelle }: { texte: string; libelle: string }) {
  const [fait, setFait] = useState(false);
  return (
    <button
      type="button"
      className="bt sec"
      onClick={() => navigator.clipboard?.writeText(texte).then(() => setFait(true), () => setFait(false))}
      aria-label={libelle}
    >
      <Icone nom={fait ? "check" : "copy"} />
      {fait ? "Copié" : libelle}
    </button>
  );
}

function configurations(url: string, jeton: string) {
  const code = `claude mcp add --transport http kantama ${url} \\\n  --header "Authorization: Bearer ${jeton}"`;
  const projet = JSON.stringify({ mcpServers: { kantama: { type: "http", url, headers: { Authorization: "Bearer ${KANTAMA_MCP_JETON}" } } } }, null, 2);
  const bureau = JSON.stringify(
    { mcpServers: { kantama: { command: "python", args: ["chemin/vers/pont_mcp.py", url], env: { KANTAMA_MCP_JETON: jeton } } } },
    null,
    2,
  );
  return { code, projet, bureau };
}

export default function Assistants() {
  const [r, setR] = useState<ReglagesAssistants | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [nom, setNom] = useState("Claude Code");
  const [portee, setPortee] = useState<"lecture" | "preparation">("lecture");
  const [duree, setDuree] = useState(30);
  const [occupe, setOccupe] = useState(false);
  const [nouveau, setNouveau] = useState<JetonAssistant | null>(null);
  const [aRevoquer, setARevoquer] = useState<string | null>(null);
  const t = Date.now() / 1000;

  const charger = useCallback(async () => {
    try {
      setR(await api.get<ReglagesAssistants>("/v1/assistants"));
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Jetons illisibles.");
    }
  }, []);

  useEffect(() => {
    charger();
  }, [charger]);
  useFlux((e) => {
    if (e.type.startsWith("assistant.") || e.type === "ordre.prepare") charger();
  });

  async function creer(e: React.FormEvent) {
    e.preventDefault();
    setOccupe(true);
    setErreur(null);
    try {
      setNouveau(await api.post<JetonAssistant>("/v1/assistants", { nom, portee, duree_j: duree }));
      await charger();
    } catch (err) {
      setErreur(err instanceof Error ? err.message : "Création impossible.");
    } finally {
      setOccupe(false);
    }
  }

  async function revoquer(id: string) {
    setOccupe(true);
    setErreur(null);
    try {
      await api.post(`/v1/assistants/${encodeURIComponent(id)}/revocation`);
      setARevoquer(null);
      if (nouveau?.id === id) setNouveau(null);
      await charger();
    } catch (err) {
      setErreur(err instanceof Error ? err.message : "Révocation impossible.");
    } finally {
      setOccupe(false);
    }
  }

  const url = r?.url ?? "";
  const exemples = configurations(url, nouveau?.jeton ?? "kmcp_…");
  const actifs = r?.jetons.filter((j) => j.etat === "actif").length ?? 0;

  return (
    <>
      <div className="tt">
        <div>
          <h1>Accès des assistants (MCP)</h1>
          <p>Un assistant consulte vos projets et prépare des ordres · il ne peut pas les signer : vous seul le pouvez, par passkey</p>
        </div>
      </div>

      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}

      <div className="gb-g2e">
        <section className="pn">
          <header className="pn-t">
            <b>Créer un jeton d&apos;accès</b>
            <span className="pn-d">montré une seule fois</span>
          </header>
          <div className="pn-c">
            <form onSubmit={creer} className="as-form">
              <label className="al-champ" htmlFor="as-nom">
                Nom du jeton
              </label>
              <div className="al-saisie">
                <input id="as-nom" value={nom} onChange={(e) => setNom(e.target.value)} maxLength={60} required autoComplete="off" spellCheck={false} />
              </div>
              <span className="al-champ" id="as-portee-l">
                Portée
              </span>
              <div className="seg" role="radiogroup" aria-labelledby="as-portee-l">
                {PORTEES.map((p) => (
                  <button key={p.id} type="button" role="radio" aria-checked={portee === p.id} className={portee === p.id ? "on" : ""} onClick={() => setPortee(p.id)}>
                    {p.texte}
                  </button>
                ))}
              </div>
              <p className="gc-p as-aide">{PORTEES.find((p) => p.id === portee)?.aide}</p>
              <span className="al-champ" id="as-duree-l">
                Expire dans
              </span>
              <div className="seg" role="radiogroup" aria-labelledby="as-duree-l">
                {(r?.durees_j ?? [7, 30, 90, 365]).map((d) => (
                  <button key={d} type="button" role="radio" aria-checked={duree === d} className={duree === d ? "on" : ""} onClick={() => setDuree(d)}>
                    {d} jours
                  </button>
                ))}
              </div>
              <div className="gc-bts al-bts">
                <span />
                <button type="submit" className="bt sec" disabled={occupe || !nom.trim()}>
                  <Icone nom="key-round" />
                  Créer le jeton
                </button>
              </div>
            </form>
            {nouveau?.jeton ? (
              <div className="al-secret" role="status">
                <b>Jeton « {nouveau.nom} » · affiché cette fois seulement</b>
                <div className="cmd">
                  <div className="mono" data-jeton>
                    {nouveau.jeton}
                  </div>
                </div>
                <span className="gc-bts">
                  <Copier texte={nouveau.jeton} libelle="Copier le jeton" />
                  <span className="t3">Le central n&apos;en garde que l&apos;empreinte : il ne pourra plus vous le montrer.</span>
                </span>
              </div>
            ) : null}
          </div>
        </section>

        <section className="pn">
          <header className="pn-t">
            <b>Brancher un client</b>
            <span className="pn-d">Streamable HTTP · jeton dans l&apos;en-tête Authorization</span>
          </header>
          <div className="pn-c as-col">
            <div className="lb">Adresse du serveur MCP</div>
            <span className="as-ligne">
              <span className="cmd as-url">
                <span className="mono" data-url-mcp>
                  {url || <Fantome>{`${typeof window === "undefined" ? "https://kantama.app" : window.location.origin}/mcp`}</Fantome>}
                </span>
              </span>
              {url ? (
                <Copier texte={url} libelle="Copier l'adresse" />
              ) : (
                <button type="button" className="bt sec" disabled aria-hidden="true" tabIndex={-1}>
                  <Icone nom="copy" />
                  Copier l&apos;adresse
                </button>
              )}
            </span>
            <div className="lb">Claude Code</div>
            <pre className="cmd as-pre">{exemples.code}</pre>
            <div className="lb">Fichier .mcp.json d&apos;un projet (jeton lu dans l&apos;environnement)</div>
            <pre className="cmd as-pre">{exemples.projet}</pre>
            <div className="lb">Client de bureau qui ne lance que des commandes locales (pont stdio, Python 3.10+)</div>
            <pre className="cmd as-pre">{exemples.bureau}</pre>
            <p className="gc-p">
              {nouveau?.jeton ? "Ces exemples contiennent votre nouveau jeton : copiez-les maintenant." : "Créez un jeton : il remplacera « kmcp_… » dans ces exemples."} Chaque appel
              d&apos;un assistant est inscrit au journal chaîné, avec le nom du jeton.
            </p>
          </div>
        </section>
      </div>

      <section className="pn gc-fixe">
        <header className="pn-t">
          <b>Jetons</b>
          <span className="pn-d">{r ? `${actifs} actif${actifs > 1 ? "s" : ""} sur ${r.jetons.length}` : "…"}</span>
        </header>
        <div className="pn-c">
          {r === null ? (
            <div className="k-pouls" style={{ height: 96 }} />
          ) : r.jetons.length === 0 ? (
            <div className="vd">
              <b>Aucun jeton</b>
              <p>Un assistant n&apos;a accès à rien tant que vous ne lui avez pas créé de jeton.</p>
            </div>
          ) : (
            <table className="tb as-tb">
              <thead>
                <tr>
                  <th>Nom</th>
                  <th>Portée</th>
                  <th>Créé</th>
                  <th>Expire</th>
                  <th>Dernière utilisation</th>
                  <th className="num">Appels</th>
                  <th className="num">Ordres préparés</th>
                  <th>État</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {r.jetons.map((j) => {
                  const e = ETATS[j.etat];
                  return (
                    <tr key={j.id} data-jeton-id={j.id}>
                      <td>
                        <Icone nom="bot" />
                        <b className="as-nom">{j.nom}</b> <span className="mono t4">{j.debut}…</span>
                      </td>
                      <td>{j.portee === "preparation" ? "lecture + préparation" : "lecture seule"}</td>
                      <td className="mono t3" title={j.createur ? `par ${j.createur}` : undefined}>
                        {date(j.cree_le)}
                      </td>
                      <td className="mono t3">{j.revoque_le ? "—" : date(j.expire_le)}</td>
                      <td className="mono t3">{ilYA(j.utilise_le, t)}</td>
                      <td className="num mono">{j.appels}</td>
                      <td className="num mono">{j.ordres_prepares}</td>
                      <td>
                        <span className={`et ${e.classe}`}>
                          <i className={`d ${e.point}`} />
                          {e.texte}
                        </span>
                      </td>
                      <td className="num">
                        {j.etat === "actif" ? (
                          aRevoquer === j.id ? (
                            <span className="as-act">
                              <button type="button" className="bt disc" onClick={() => setARevoquer(null)} disabled={occupe}>
                                Garder
                              </button>
                              <button type="button" className="bt sec" onClick={() => revoquer(j.id)} disabled={occupe}>
                                <Icone nom="ban" />
                                Confirmer la révocation
                              </button>
                            </span>
                          ) : (
                            <button type="button" className="bt disc" onClick={() => setARevoquer(j.id)} disabled={occupe} aria-label={`Révoquer le jeton ${j.nom}`}>
                              Révoquer
                            </button>
                          )
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>

      <section className="pn">
        <header className="pn-t">
          <b>Ce qu&apos;un assistant peut faire</b>
        </header>
        <div className="pn-c">
          <div className="ga-srcs as-srcs">
            <div className="ga-src">
              <Icone nom="eye" />
              <div>
                <b>Consulter</b>
                <span>Projets, agents en ligne, déploiements, alertes, erreurs masquées, sauvegardes, journal, ordres et leurs résultats signés. Jamais une valeur de secret.</span>
              </div>
            </div>
            <div className="ga-src">
              <Icone nom="pen-line" />
              <div>
                <b>Préparer, pas signer</b>
                <span>Un ordre préparé arrive dans À signer, marqué « préparé par l&apos;assistant », valable 5 minutes. Rien ne s&apos;exécute sans votre passkey.</span>
              </div>
            </div>
            <div className="ga-src">
              <Icone nom="shield-check" />
              <div>
                <b>L&apos;agent décide</b>
                <span>Il revérifie chaque signature contre sa propre liste de confiance. Un jeton n&apos;ouvre jamais l&apos;API de la console.</span>
              </div>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
