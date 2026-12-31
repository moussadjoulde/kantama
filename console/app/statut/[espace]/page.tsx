"use client";
// Page de statut publique d'un espace (lot 5), d'après docs/ecrans/site/statut.py : bandeau d'état,
// disponibilité sur 90 jours par service, incidents récents. Lecture seule, SANS session : elle ne
// reçoit du central que des libellés, des états et des dates (ni adresse, ni hôte, ni message d'erreur).

import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Signe } from "@/components/marque";
import "./statut.css";

type Composant = { nom: string; etat: "ok" | "panne" | "inconnu"; disponibilite: number | null; jours: ("ok" | "a" | "r" | "")[] };
type Incident = { projet: string; service: string; debut: number; fin: number | null; en_cours: boolean };
type Statut = { espace: string; maj_le: number; en_panne: number; premier_jour: number; projets: { nom: string; composants: Composant[] }[]; incidents: Incident[] };

const JOUR = new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "short", year: "numeric" });
const HEURE = new Intl.DateTimeFormat("fr-FR", { hour: "2-digit", minute: "2-digit" });
const ETATS = { ok: ["circle-check", "Opérationnel"], panne: ["alert-triangle", "En panne"], inconnu: ["circle-help", "État inconnu"] } as const;

function duree(s: number): string {
  if (s < 60) return "moins d'une minute";
  if (s < 3600) return `${Math.round(s / 60)} min`;
  const h = Math.floor(s / 3600);
  return `${h} h ${String(Math.round((s % 3600) / 60)).padStart(2, "0")}`;
}

function pourcent(n: number | null): string {
  return n === null ? "pas encore de mesure" : `${n.toLocaleString("fr-FR", { maximumFractionDigits: 2 })} % de disponibilité`;
}

export default function PageStatut() {
  const slug = String(useParams<{ espace: string }>().espace);
  const [s, setS] = useState<Statut | null>(null);
  const [absent, setAbsent] = useState(false);
  const [erreur, setErreur] = useState(false);

  const charger = useCallback(async () => {
    try {
      const r = await fetch(`/v1/public/statut/${encodeURIComponent(slug)}`, { cache: "no-store", credentials: "omit" });
      if (r.status === 404) {
        setAbsent(true);
        return;
      }
      if (!r.ok) throw new Error(String(r.status));
      setS(await r.json());
      setAbsent(false);
      setErreur(false);
    } catch {
      setErreur(true);
    }
  }, [slug]);

  useEffect(() => {
    charger();
    const i = setInterval(charger, 60000);
    return () => clearInterval(i);
  }, [charger]);

  useEffect(() => {
    document.title = s ? `État du service · ${s.espace}` : "État du service";
  }, [s]);

  const enPanne = s?.en_panne ?? 0;
  const inconnus = s ? s.projets.flatMap((p) => p.composants).filter((c) => c.etat === "inconnu").length : 0;
  const ton = enPanne ? "panne" : inconnus ? "inconnu" : "ok";

  return (
    <div className="st-page">
      <header className="st-tete">
        <span className="st-marque">
          <Signe />
          <b>{s?.espace ?? slug}</b>
        </span>
        <span className="st-sur">État du service</span>
      </header>
      <main className="st-corps">
        {absent ? (
          <section className="st-ban st-inconnu">
            <span className="st-pt" />
            <div>
              <h1>Aucune page de statut ici</h1>
              <p>Cette adresse ne correspond à aucune page de statut publiée.</p>
            </div>
          </section>
        ) : !s ? (
          <section className="st-ban st-inconnu">
            <span className="st-pt" />
            <div>
              <h1>{erreur ? "État indisponible" : "Chargement…"}</h1>
              <p>{erreur ? "Le serveur de statut ne répond pas pour l'instant ; nouvel essai dans une minute." : " "}</p>
            </div>
          </section>
        ) : (
          <>
            <section className={`st-ban st-${ton}`} role="status">
              <span className="st-pt" />
              <div>
                <h1>
                  {enPanne
                    ? `${enPanne} service${enPanne > 1 ? "s" : ""} en panne`
                    : inconnus
                      ? "État incomplet : certaines mesures sont trop anciennes"
                      : "Tous les services fonctionnent"}
                </h1>
                <p>Mis à jour à {HEURE.format(new Date(s.maj_le * 1000))} · mesuré depuis les serveurs du projet</p>
              </div>
            </section>

            {s.projets.map((p) => (
              <section className="st-sec" key={p.nom}>
                <h2>
                  {p.nom} <span>· 90 derniers jours</span>
                </h2>
                <div className="st-cs">
                  {p.composants.length === 0 ? <p className="st-vide">Aucun service mesuré pour l&apos;instant.</p> : null}
                  {p.composants.map((c) => {
                    const [icone, texte] = ETATS[c.etat];
                    return (
                      <div className="st-c" key={c.nom} data-composant={c.nom}>
                        <div className="st-ch">
                          <b>{c.nom}</b>
                          <span className={`st-etat st-${c.etat}`}>
                            <Icone nom={icone} />
                            {texte}
                          </span>
                        </div>
                        <div className="st-b" aria-label={`Disponibilité par jour de ${c.nom}`}>
                          {c.jours.map((j, k) => (
                            <i
                              key={k}
                              className={j}
                              title={`${JOUR.format(new Date((s.premier_jour + k * 86400) * 1000))} · ${j === "ok" ? "aucun incident" : j === "a" ? "dégradé" : j === "r" ? "incident" : "pas de mesure"}`}
                            />
                          ))}
                        </div>
                        <div className="st-cp">
                          <span>il y a 90 jours</span>
                          <span className="st-pc">{pourcent(c.disponibilite)}</span>
                          <span>aujourd&apos;hui</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            ))}
            <div className="st-leg">
              <span>
                <i className="ok" />
                Aucun incident (≥ 99,5 %)
              </span>
              <span>
                <i className="a" />
                Dégradé (≥ 95 %)
              </span>
              <span>
                <i className="r" />
                Incident
              </span>
              <span>
                <i />
                Pas de mesure
              </span>
            </div>

            <section className="st-sec">
              <h2>
                Incidents <span>· 30 derniers jours</span>
              </h2>
              {s.incidents.length === 0 ? <p className="st-vide">Aucun incident ces 30 derniers jours.</p> : null}
              <div className="st-is">
                {s.incidents.map((i) => (
                  <article className="st-i" key={`${i.projet}-${i.service}-${i.debut}`}>
                    <div className="st-id">
                      <time>{JOUR.format(new Date(i.debut * 1000))}</time>
                      <span className={`st-g ${i.en_cours ? "st-g-cours" : ""}`}>{i.en_cours ? "en cours" : "résolu"}</span>
                    </div>
                    <div>
                      <h3>
                        {i.projet} · {i.service} indisponible
                      </h3>
                      <p>
                        Depuis {HEURE.format(new Date(i.debut * 1000))}
                        {i.fin ? ` jusqu'à ${HEURE.format(new Date(i.fin * 1000))} · ${duree(i.fin - i.debut)}` : i.en_cours ? " · toujours en cours" : ""}
                      </p>
                    </div>
                  </article>
                ))}
              </div>
            </section>
          </>
        )}
      </main>
      <footer className="st-pied">
        <span>Page publiée par l&apos;équipe du projet avec Kantama · lecture seule</span>
      </footer>
    </div>
  );
}
