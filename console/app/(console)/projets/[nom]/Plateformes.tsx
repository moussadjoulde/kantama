"use client";
// Lot 6 : plateformes du projet (Vercel, Cloudflare, Supabase, Expo, GitHub), dans la vue du projet.
//
// Tout ce qui s'affiche ici vient de l'inventaire de l'agent : il a appelé lui-même l'API fixe du
// fournisseur, avec un jeton saisi sur la page Variables et chiffré pour lui seul. Le central ne fait que
// transporter cet état ; il ne connaît pas le jeton. Un geste (redéployer, purger…) est un ordre signé,
// relu dans le tiroir : la console prépare, l'agent revérifie tout avant d'appeler le fournisseur.

import Link from "next/link";
import { useState } from "react";
import { Icone } from "@/components/Icone";
import { Point } from "@/components/marque";
import { LogoPlateforme, PLATEFORMES } from "@/components/Plateforme";
import { TiroirOrdre } from "@/components/TiroirOrdre";
import { api, type ConnecteurVue, type GestePropose, type OrdreVue, type ProjetVue } from "@/lib/api";
import { date, estProduction, ilYA } from "@/lib/ordre";
import "../../plateformes.css";

const PREMIERS = 5;

function etatConnecteur(c: ConnecteurVue): { cls: string; texte: string } {
  if (!c.token_set) return { cls: "et-n", texte: "jeton à saisir" };
  if (c.error) return { cls: "et-alerte", texte: "lecture impossible" };
  if (!c.read_at) return { cls: "et-n", texte: "pas encore lu" };
  if (c.status === "panne") return { cls: "et-panne", texte: "en panne" };
  if (c.status === "alerte") return { cls: "et-alerte", texte: "à surveiller" };
  return { cls: "et-ok", texte: "sain" };
}

export function Plateformes({ p, horsLigne, onChange }: { p: ProjetVue; horsLigne: boolean; onChange: () => void }) {
  const base = `/projets/${encodeURIComponent(p.nom)}`;
  const [ouvert, setOuvert] = useState<OrdreVue | null>(null);
  const [tout, setTout] = useState<Record<string, boolean>>({});
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [enCours, setEnCours] = useState<string | null>(null);
  const connecteurs = p.connecteurs ?? [];
  const declarees = new Set(p.actions.map((a) => a.id));
  // Aucune plateforme : la section reste visible, sinon on ne sait pas qu'elle existe ni comment la remplir.
  if (connecteurs.length === 0)
    return (
      <div className="pf-tete">
        <b>Plateformes</b>
        <span className="t3">
          aucune déclarée · ajoutez un bloc <span className="mono">connectors</span> à kantama.yaml (Cloudflare, GitHub, EAS, Vercel, Supabase), puis saisissez le jeton dans Variables
        </span>
      </div>
    );

  async function preparer(c: ConnecteurVue, g: GestePropose) {
    setErreur(null);
    setEnCours(`${g.id}:${JSON.stringify(g.params)}`);
    try {
      setOuvert(await api.post<OrdreVue>("/v1/ordres/preparation", { projet: p.nom, env: c.env, action: g.id, params: g.params }));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Préparation impossible.");
    } finally {
      setEnCours(null);
    }
  }

  async function relire() {
    setErreur(null);
    setInfo(null);
    try {
      await api.post(`/v1/projets/${encodeURIComponent(p.nom)}/actualiser`);
      setInfo("Demande envoyée : l'agent relit chaque plateforme, coûts compris, puis renvoie son état.");
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Actualisation impossible.");
    }
  }

  return (
    <>
      <div className="pf-tete">
        <b>Plateformes</b>
        <span className="t3">lues par l&apos;agent avec un jeton chiffré pour lui seul · le serveur central ne le voit jamais</span>
        <button type="button" className="bt disc" onClick={relire} disabled={horsLigne}>
          <Icone nom="refresh-cw" />
          Relire les plateformes
        </button>
      </div>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {info ? <p className="gb-nt pf-info">{info}</p> : null}
      <div className="al-pile">
        {connecteurs.map((c) => {
          const e = etatConnecteur(c);
          const prod = estProduction(c.env);
          return (
            <section key={c.name} className="pn" data-connecteur={c.name}>
              <header className="pn-t">
                <LogoPlateforme id={c.provider} />
                <b>{c.label || c.name}</b>
                <span className="pa">{PLATEFORMES[c.provider]?.nom ?? c.provider}</span>
                <span className="pa">
                  {prod ? <Icone nom="lock" /> : null}
                  {c.env}
                </span>
                <span className={`et ${e.cls}`}>
                  <Point etat={c.token_set && !c.error ? c.status : ""} />
                  {e.texte}
                </span>
                <span className="pn-d">
                  <span className="mono">{c.target}</span>
                  {c.read_at ? ` · lu ${ilYA(c.read_at)}` : ""}
                </span>
              </header>
              <div className="pn-c">
                {!c.token_set ? (
                  <div className="pf-jeton">
                    <Icone nom="key-round" />
                    <div>
                      <b>
                        Jeton à saisir : variable <span className="mono">{c.token}</span> du connecteur <span className="mono">{c.name}</span> ({c.env})
                      </b>
                      <span>
                        Saisi sur la page Variables, chiffré dans votre navigateur pour l&apos;agent ; seul l&apos;agent l&apos;utilise, vers{" "}
                        <span className="mono">{PLATEFORMES[c.provider]?.api}</span>.
                      </span>
                    </div>
                    <Link href={`${base}/variables?cible=${encodeURIComponent(c.name)}`} className="bt sec">
                      <Icone nom="key-round" />
                      Saisir le jeton
                    </Link>
                  </div>
                ) : null}
                {c.token_set && c.error ? (
                  <p className="k-err" role="alert">
                    <Icone nom="alert-triangle" />
                    {c.error}
                  </p>
                ) : null}
                {c.summary ? <p className="pf-res">{c.summary}</p> : null}
                {c.sections.map((s) => {
                  const cle = `${c.name}/${s.kind}`;
                  const items = tout[cle] ? s.items : s.items.slice(0, PREMIERS);
                  return (
                    <div key={cle} className="pf-sec" data-section={s.kind}>
                      <div className="lb">
                        {s.title}
                        <span className="t4"> · {s.total > s.items.length ? `${s.items.length} lus sur ${s.total}` : s.items.length}</span>
                      </div>
                      {s.items.length === 0 ? (
                        <p className="gc-p">Rien à afficher : l&apos;API n&apos;a rien rendu.</p>
                      ) : (
                        <table className="tb pf-tb">
                          <tbody>
                            {items.map((x) => (
                              <tr key={x.id}>
                                <td>
                                  <Point etat={x.status} />
                                  <span className="pf-ti">{x.title}</span>
                                  {x.detail ? <span className="pf-de">{x.detail}</span> : null}
                                  {x.extra ? (
                                    <span className="pf-de">
                                      {Object.values(x.extra).join(" · ")}
                                    </span>
                                  ) : null}
                                </td>
                                <td className="mono t3">{x.state}</td>
                                <td className="t3" title={x.at ? date(x.at) : undefined}>
                                  {x.at ? ilYA(x.at) : ""}
                                </td>
                                <td className="num pf-ac">
                                  {x.url ? (
                                    <a href={x.url} target="_blank" rel="noreferrer noopener" className="bt disc" aria-label={`Ouvrir ${x.title} chez ${PLATEFORMES[c.provider]?.nom}`}>
                                      <Icone nom="external-link" />
                                    </a>
                                  ) : null}
                                  {x.actions.map((g) => {
                                    const occupe = enCours === `${g.id}:${JSON.stringify(g.params)}`;
                                    const possible = declarees.has(g.id) && c.token_set && !horsLigne;
                                    return (
                                      <button key={g.id + JSON.stringify(g.params)} type="button" className="bt sec-bleu" disabled={!possible || occupe}
                                        title={!possible ? (horsLigne ? "Agent muet : personne pour vérifier la signature" : "Geste indisponible") : `Ordre signé · ${c.env}`}
                                        onClick={() => preparer(c, g)}>
                                        {occupe ? "Préparation…" : g.label}
                                      </button>
                                    );
                                  })}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                      {s.items.length > PREMIERS ? (
                        <button type="button" className="bt disc pf-plus" onClick={() => setTout((t) => ({ ...t, [cle]: !t[cle] }))}>
                          {tout[cle] ? "Réduire" : `Tout afficher (${s.items.length})`}
                        </button>
                      ) : null}
                    </div>
                  );
                })}
                <p className="gb-nt pf-pied">
                  <Icone nom="shield-check" />
                  <span>
                    Jeton <span className="mono">{c.token}</span> · {c.token_set ? "présent sur l'agent" : "absent"} · API appelée par l&apos;agent :{" "}
                    <span className="mono">{PLATEFORMES[c.provider]?.api}</span>
                    {c.costs_mode === "api" ? ` · coûts lus par l'API de facturation${c.costs_error ? ` (${c.costs_error})` : ""}` : " · coûts : saisis sur la page Coûts"}
                  </span>
                </p>
              </div>
            </section>
          );
        })}
      </div>
      {ouvert ? (
        <TiroirOrdre
          ordre={ouvert}
          onFermer={() => {
            setOuvert(null);
            onChange();
          }}
          onChange={() => onChange()}
        />
      ) : null}
    </>
  );
}
