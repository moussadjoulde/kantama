"use client";
// Corps de /statut (docs/ecrans/site/statut.py), sur l'état RÉEL : la console répond (cette page en vient),
// le serveur central répond ou non à /v1/sante (relu toutes les 60 s par le relais de la console).
// Rien d'autre n'est mesuré aujourd'hui : relais des agents, notifications et SMS restent « pas encore
// mesurés », sans historique sur 90 jours, sans incident ni maintenance inventés.

import { useEffect, useState } from "react";
import { Icone } from "@/components/Icone";

type Etat = "ok" | "panne" | "inconnu";
const RELECTURE_MS = 60_000;
const ETATS: Record<Etat, [string, string]> = { ok: ["circle-check", "Opérationnel"], panne: ["alert-triangle", "Injoignable"], inconnu: ["circle-help", "Pas encore mesuré"] };

function age(s: number): string {
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  return `${Math.floor(s / 3600)} h`;
}

export function StatutService({ central: centralInitial, verifieLe: verifieInitial, renduLe }: { central: "ok" | "panne"; verifieLe: number; renduLe: number }) {
  const [central, setCentral] = useState<Etat>(centralInitial);
  const [consoleEtat, setConsoleEtat] = useState<Etat>("ok");
  const [verifieLe, setVerifieLe] = useState(verifieInitial);
  const [maintenant, setMaintenant] = useState(renduLe);
  const [envoye, setEnvoye] = useState(false);

  useEffect(() => {
    const relire = async () => {
      try {
        const r = await fetch("/v1/sante", { cache: "no-store", credentials: "omit" });
        setConsoleEtat("ok");
        setCentral(r.ok && (await r.json().catch(() => null))?.ok === true ? "ok" : "panne");
      } catch {
        // La console elle-même ne répond plus : on ne sait plus rien du central.
        setConsoleEtat("panne");
        setCentral("inconnu");
      }
      setVerifieLe(Math.floor(Date.now() / 1000));
    };
    const r = setInterval(relire, RELECTURE_MS);
    const t = setInterval(() => setMaintenant(Math.floor(Date.now() / 1000)), 1000);
    return () => {
      clearInterval(r);
      clearInterval(t);
    };
  }, []);

  const composants: [string, string, Etat][] = [
    ["Console", "kantama.app", consoleEtat],
    ["Serveur central", "API, ordres et reçus", central],
    ["Relais des agents", "connexions sortantes des agents", "inconnu"],
    ["Notifications push", "iOS et Android", "inconnu"],
    ["SMS Nimba", "codes et alertes par SMS", "inconnu"],
  ];
  const enPanne = consoleEtat === "panne" ? "Console injoignable" : central === "panne" ? "Serveur central injoignable" : null;

  return (
    <>
      <section className="st-he lp-rv">
        <span className="lp-sur">▸ État du service</span>
        <div className={`st-ban${enPanne ? " st-panne" : ""}`} role="status">
          <span className="st-pt" />
          <div>
            <h1>{enPanne ?? "Console et serveur central opérationnels"}</h1>
            <p>
              Mis à jour il y a {age(Math.max(0, maintenant - verifieLe))} · vérifié par la console
            </p>
          </div>
          <a className="lp-bt lp-ct" href="#abonner">
            <Icone nom="bell" />
            &nbsp;S&apos;abonner
          </a>
        </div>
      </section>
      <section className="lp-sec">
        <h2>
          Composants <span>· 90 derniers jours</span>
        </h2>
        <div className="st-cs">
          {composants.map(([nom, detail, etat]) => {
            const [icone, texte] = ETATS[etat];
            return (
              <div className="st-c lp-rv" key={nom} data-composant={nom}>
                <div className="st-ch">
                  <b>{nom}</b>
                  <span>{detail}</span>
                  <span className={`st-ok${etat === "ok" ? "" : ` st-${etat}`}`}>
                    <Icone nom={icone} />
                    {texte}
                  </span>
                </div>
                <div className="st-b" aria-label={`Disponibilité par jour : ${nom}`}>
                  {Array.from({ length: 90 }, (_, k) => (
                    <i key={k} className="v" title={`il y a ${89 - k} j · pas de mesure`} />
                  ))}
                </div>
                <div className="st-cp">
                  <span>il y a 90 jours</span>
                  <span className="st-pc">pas encore de mesure</span>
                  <span>aujourd&apos;hui</span>
                </div>
              </div>
            );
          })}
        </div>
        <div className="st-leg">
          <span>
            <i />
            Aucun incident
          </span>
          <span>
            <i className="a" />
            Dégradé
          </span>
          <span>
            <i className="r" />
            Incident majeur
          </span>
          <span>
            <i className="v" />
            Pas de mesure
          </span>
        </div>
      </section>
      <section className="lp-sec">
        <h2>Maintenance prévue</h2>
        <p className="st-vide lp-rv">Aucune maintenance annoncée.</p>
      </section>
      <section className="lp-sec">
        <h2>Incidents passés</h2>
        <p className="st-vide lp-rv">Aucun incident publié : Kantama ne tient pas encore ici de journal des incidents de son service.</p>
      </section>
      <section className="lp-sec st-ab" id="abonner">
        <div>
          <h2>Être prévenu d&apos;un incident</h2>
          <p className="lp-lead">Un e-mail à chaque incident et à chaque maintenance prévue. Rien d&apos;autre.</p>
        </div>
        <form className={`st-f${envoye ? " envoye" : ""}`} onSubmit={(e) => (e.preventDefault(), setEnvoye(true))}>
          <label htmlFor="st-mail">Adresse e-mail</label>
          <div>
            <input id="st-mail" type="email" placeholder="vous@exemple.com" autoComplete="email" />
            <button className="lp-bt lp-pl" type="submit">
              S&apos;abonner
            </button>
          </div>
          <p className="st-merci">
            <Icone nom="check" />
            Démonstration : aucune adresse n&apos;est envoyée.
          </p>
          <span className="st-alt">
            {/* Flux vide et valide tant qu'aucun incident n'est publié ; le webhook est celui de l'espace (alertes). */}
            <a href="/statut/rss.xml">
              <Icone nom="rss" />
              Flux RSS
            </a>
            <a href="/documentation/alertes#webhook">
              <Icone nom="webhook" />
              Webhook
            </a>
          </span>
        </form>
      </section>
    </>
  );
}
