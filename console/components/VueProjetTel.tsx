"use client";
// Vue du projet au téléphone (planche v8 : T:projet-vue) : environnement, services, état daté, actions.
// Mêmes données que la vue du projet (/v1/projets/{nom}, sauvegardes du projet) ; rien n'est estimé.

import Link from "next/link";
import { useEffect, useState } from "react";
import { api, type ProjetVue, type SauvegardesProjet } from "@/lib/api";
import { estProduction, ilYA } from "@/lib/ordre";
import { quand } from "@/lib/vue";
import { Icone } from "./Icone";
import { Enclos, Point } from "./marque";
import { Panneau } from "./planche";

export function VueProjetTel({ nom }: { nom: string }) {
  const [p, setP] = useState<ProjetVue | null>(null);
  const [sv, setSv] = useState<SauvegardesProjet | null>(null);
  const [env, setEnv] = useState<string | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  useEffect(() => {
    const lire = () => {
      api.get<ProjetVue>(`/v1/projets/${encodeURIComponent(nom)}`).then(setP, (e) => setErreur(e instanceof Error ? e.message : "Projet illisible."));
      api.get<SauvegardesProjet>(`/v1/projets/${encodeURIComponent(nom)}/sauvegardes`).then(setSv, () => undefined);
    };
    lire();
    const i = setInterval(lire, 15000);
    return () => clearInterval(i);
  }, [nom]);
  if (erreur) return <p className="k-err">{erreur}</p>;
  if (!p) return <div className="k-pouls k-bloc" />;
  const e = env ?? p.environnements[0] ?? "";
  const t = Date.now() / 1000;
  const sondes = (p.sondes ?? []).filter((x) => !x.env || x.env === e);
  const enMarche = p.services.filter((s) => s.state === "running").length;
  const dep = p.deploiements.filter((d) => d.env === e && d.current).sort((a, b) => (b.current?.at ?? 0) - (a.current?.at ?? 0))[0];
  const essai = (sv?.historique ?? []).filter((h) => h.sorte === "essai").sort((a, b) => b.at - a.at)[0];
  const cert = (p.certificats ?? []).filter((c) => c.expire_le).sort((a, b) => (a.expire_le ?? 0) - (b.expire_le ?? 0))[0];
  const battu = p.agent?.dernier_signe;
  const services = p.services.length ? p.services.map((s) => s.name) : [...new Set(sondes.map((x) => x.service))];
  return (
    <>
      <label className="gc-env">
        <Icone nom="git-branch" />
        <select className="k-env" value={e} onChange={(x) => setEnv(x.target.value)} aria-label="Environnement">
          {p.environnements.map((x) => (
            <option key={x} value={x}>
              {x}
            </option>
          ))}
        </select>
        {estProduction(e) ? (
          <span className="pa">
            <Icone nom="lock" />
            protégé
          </span>
        ) : null}
        <Icone nom="chevrons-up-down" />
      </label>
      <Panneau titre="Services" droite={p.services.length ? `${enMarche} en marche` : `${sondes.length} sondé${sondes.length > 1 ? "s" : ""}`} cls="gc-tp">
        {services.map((nomS) => {
          const s = p.services.find((x) => x.name === nomS);
          const so = sondes.find((x) => x.service === nomS);
          const etat = so ? (so.ok ? "ok" : "panne") : s ? (s.state === "running" ? "ok" : "panne") : "";
          return (
            <div className="gc-tpj" key={nomS}>
              <Point etat={etat} />
              <b className="mono">{nomS}</b>
              <span className="mono t3">{so ? (so.ok ? `${so.latence_ms ?? "—"} ms` : so.erreur ?? "en échec") : s ? (s.state === "running" ? "en marche" : s.state) : "—"}</span>
            </div>
          );
        })}
        {services.length === 0 ? <div className="gc-tpj t3">Aucun service annoncé par l&apos;agent.</div> : null}
      </Panneau>
      <Panneau titre="État" cls="gc-tp">
        <dl className="pr">
          <div>
            <dt>Déploiement</dt>
            <dd className="mono">{dep?.current ? `${dep.current.commit.slice(0, 7)} · ${quand(dep.current.at, t)}` : "—"}</dd>
          </div>
          <div>
            <dt>Sauvegarde testée</dt>
            <dd>{essai ? `${quand(essai.at, t)} · ${essai.statut === "succeeded" ? "réussie" : "en échec"}` : "jamais"}</dd>
          </div>
          <div>
            <dt>Certificat</dt>
            <dd>{cert?.expire_le ? `expire dans ${Math.floor((cert.expire_le - t) / 86400)} j` : "—"}</dd>
          </div>
          <div>
            <dt>Agent</dt>
            <dd>
              <Point etat={battu && t - battu <= 60 ? "ok" : "panne"} />
              battement {ilYA(battu, t)}
            </dd>
          </div>
        </dl>
      </Panneau>
      <Panneau titre="Actions" cls="gc-tp">
        {p.actions
          .filter((a) => !a.id.startsWith("core.trust.") && !a.id.startsWith("core.project.") && (!a.environments?.length || a.environments.includes(e)))
          .slice(0, 8)
          .map((a) => {
            const n = (a.levels?.[e] ?? a.level) === "double" ? 2 : 1;
            return (
              <Link className="gc-tpj" key={a.id} href={`/projets/${encodeURIComponent(nom)}/actions?preparer=${encodeURIComponent(a.id)}`}>
                <b>{a.label}</b>
                <span className="gc-sig">
                  {Array.from({ length: n }, (_, k) => (
                    <Enclos key={k} part={1} taille={12} etat="vous" />
                  ))}
                  {n}
                </span>
              </Link>
            );
          })}
      </Panneau>
    </>
  );
}
