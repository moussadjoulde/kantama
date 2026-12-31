"use client";
// Réglages des alertes (lot 5) : webhook sortant de l'espace (secret montré une seule fois) et page de
// statut publique (choix explicite, projet par projet). Rien ici n'est un ordre : aucune signature.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { api, type LivraisonWebhook } from "@/lib/api";
import { heure, ilYA } from "@/lib/ordre";
import "../alertes.css";
import { Canaux } from "./Canaux";
import { Runbooks } from "./Runbooks";

type EtatWebhook = { webhook: { url: string; cree_le: number; secret_debut: string } | null; livraisons: LivraisonWebhook[] };
type EtatStatut = { slug: string; chemin: string; projets: { nom: string; libelle: string; public: boolean }[] };

const EXEMPLE = `t, v1 = entete["Kantama-Signature"]  # « t=1731500000,v1=9f2c… »
attendu = HMAC_SHA256(secret, t + "." + corps_brut)
refuser si attendu ≠ v1 ou si |maintenant − t| > 300 s`;

export default function ReglagesAlertes() {
  const [w, setW] = useState<EtatWebhook | null>(null);
  const [st, setSt] = useState<EtatStatut | null>(null);
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState<string | null>(null);
  const [copie, setCopie] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);
  const t = Date.now() / 1000;

  const charger = useCallback(async () => {
    try {
      const [a, b] = await Promise.all([api.get<EtatWebhook>("/v1/webhook"), api.get<EtatStatut>("/v1/statut")]);
      setW(a);
      setSt(b);
      if (a.webhook) setUrl((u) => u || a.webhook!.url);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Réglages illisibles.");
    }
  }, []);

  useEffect(() => {
    charger();
  }, [charger]);

  async function faire(f: () => Promise<void>) {
    setOccupe(true);
    setErreur(null);
    setInfo(null);
    try {
      await f();
      await charger();
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Action impossible.");
    } finally {
      setOccupe(false);
    }
  }

  const enregistrer = () =>
    faire(async () => {
      const r = await api.put<{ url: string; secret: string }>("/v1/webhook", { url });
      setSecret(r.secret);
      setCopie(false);
    });

  return (
    <>
      <div className="tt">
        <div>
          <h1>Webhook et page de statut</h1>
          <p>Prévenir un outil de l&apos;équipe à chaque alerte · montrer la disponibilité au public, sans rien de sensible</p>
        </div>
        <div className="tt-d">
          <Link href="/alertes" className="bt disc">
            <Icone nom="arrow-left" />
            Alertes
          </Link>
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
            <b>Webhook de l&apos;espace</b>
            <span className="pn-d">{w?.webhook ? `actif depuis ${ilYA(w.webhook.cree_le, t)}` : "aucun"}</span>
          </header>
          <div className="pn-c">
            <p className="gc-p">
              À chaque alerte ouverte, aggravée, réveillée, prise en main, mise en sommeil ou résolue, le central envoie un POST JSON à cette adresse, signé
              HMAC-SHA256 avec un secret qu&apos;il génère. Trois tentatives au plus. Pas d&apos;e-mail ni de SMS : branchez ici votre outil (Slack, Discord,
              n8n, un script…).
            </p>
            <label className="al-champ" htmlFor="wh-url">
              Adresse du webhook
            </label>
            <div className="al-saisie">
              <input id="wh-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://hooks.exemple.com/kantama" autoComplete="off" spellCheck={false} />
            </div>
            <div className="gc-bts al-bts">
              <span>
                <button type="button" className="bt sec" disabled={occupe || !url.trim()} onClick={enregistrer}>
                  <Icone nom="link" />
                  {w?.webhook ? "Enregistrer et changer le secret" : "Enregistrer"}
                </button>
                {w?.webhook ? (
                  <button
                    type="button"
                    className="bt disc"
                    disabled={occupe}
                    onClick={() =>
                      faire(async () => {
                        const r = await api.post<{ ok: boolean; statut_http: number | null; duree_ms: number | null; erreur: string | null; tentatives: number }>("/v1/webhook/essai");
                        setInfo(r.ok ? `Essai reçu : réponse ${r.statut_http} en ${r.duree_ms} ms.` : `Essai en échec après ${r.tentatives} tentative(s) : ${r.erreur ?? "?"}.`);
                      })
                    }
                  >
                    <Icone nom="play" />
                    Envoyer un essai
                  </button>
                ) : null}
              </span>
              {w?.webhook ? (
                <button
                  type="button"
                  className="bt disc"
                  disabled={occupe}
                  onClick={() =>
                    faire(async () => {
                      await api.delete("/v1/webhook");
                      setSecret(null);
                      setUrl("");
                    })
                  }
                >
                  <Icone nom="unlink" />
                  Retirer
                </button>
              ) : null}
            </div>
            {info ? <p className="k-ok al-info">{info}</p> : null}
            {secret ? (
              <div className="al-secret" role="status">
                <b>Secret de signature · affiché cette fois seulement</b>
                <div className="cmd">
                  <div className="mono" data-secret>
                    {secret}
                  </div>
                </div>
                <span className="gc-bts">
                  <button
                    type="button"
                    className="bt sec"
                    onClick={() => {
                      navigator.clipboard?.writeText(secret).then(() => setCopie(true), () => setCopie(false));
                    }}
                  >
                    <Icone nom={copie ? "check" : "copy"} />
                    {copie ? "Copié" : "Copier le secret"}
                  </button>
                  <span className="t3">Le central ne le montrera plus : gardez-le dans le récepteur.</span>
                </span>
              </div>
            ) : w?.webhook ? (
              <p className="gc-p">
                Secret en place : <span className="mono">{w.webhook.secret_debut}…</span> (le reste n&apos;est jamais réaffiché ; « Enregistrer » en génère un nouveau).
              </p>
            ) : null}
            <div className="lb">Vérifier la signature côté récepteur</div>
            <div className="cmd k-prose">
              {EXEMPLE.split("\n").map((x) => (
                <div key={x} className="mono">
                  {x}
                </div>
              ))}
            </div>
            {w && w.livraisons.length ? (
              <>
                <div className="lb">Dernières livraisons</div>
                <table className="tb">
                  <thead>
                    <tr>
                      <th>Heure</th>
                      <th>Événement</th>
                      <th>Réponse</th>
                      <th className="num">Essais</th>
                    </tr>
                  </thead>
                  <tbody>
                    {w.livraisons.map((x) => (
                      <tr key={x.id}>
                        <td className="mono t3">{heure(x.at)}</td>
                        <td className="mono">{x.evenement}</td>
                        <td>
                          <span className={`et ${x.ok ? "et-ok" : "et-panne"}`}>
                            <i className={`d ${x.ok ? "ok" : "panne"}`} />
                            {x.ok ? `${x.statut_http} · ${x.duree_ms} ms` : x.erreur ?? "échec"}
                          </span>
                        </td>
                        <td className="num mono">{x.tentatives}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            ) : null}
          </div>
        </section>


        <section className="pn">
          <header className="pn-t">
            <b>Page de statut publique</b>
            {st ? (
              <span className="pn-d">
                <a className="al-lien" href={st.chemin} target="_blank" rel="noreferrer">
                  {st.chemin}
                  <Icone nom="external-link" />
                </a>
              </span>
            ) : null}
          </header>
          <div className="pn-c">
            <p className="gc-p">
              Lisible sans connexion. Elle montre, pour chaque projet publié, l&apos;état et la disponibilité sur 90 jours de chaque sonde, et les incidents des
              30 derniers jours : jamais d&apos;adresse sondée, de domaine, d&apos;hôte, de message d&apos;erreur ni d&apos;identifiant.
            </p>
            {st && st.projets.length === 0 ? <p className="gc-p">Aucun projet : un projet apparaît quand son agent se connecte.</p> : null}
            {st?.projets.map((p) => (
              <div className="gc-kv gc-kv-l" key={p.nom}>
                <span>
                  <i className={`d ${p.public ? "ok" : ""}`} />
                  <b>{p.libelle}</b>
                  <span className="t3">{p.public ? "publié" : "non publié"}</span>
                </span>
                <button
                  type="button"
                  className="bt sec"
                  disabled={occupe}
                  aria-label={`${p.public ? "Retirer" : "Publier"} ${p.nom} sur la page de statut`}
                  onClick={() => faire(async () => void (await api.post(`/v1/projets/${encodeURIComponent(p.nom)}/statut`, { public: !p.public })))}
                >
                  <Icone nom="eye" />
                  {p.public ? "Retirer" : "Publier"}
                </button>
              </div>
            ))}
          </div>
        </section>

        {/* Lots N4 et N12 : chargés à part, en bas de page : leur arrivée ne déplace pas les sections du dessus. */}
        <Canaux />

        <Runbooks />
      </div>
    </>
  );
}
