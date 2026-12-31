"use client";
// Lot N9 : section « Sécurité » de la page Serveur. Ce que l'agent a lu sur l'hôte, sans commande : mises à jour,
// redémarrage requis, configuration SSH, ufw, connexions SSH récentes (adresses tronquées par l'agent). Rien ici n'agit.

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { date } from "@/lib/ordre";
import { type Etat, etatMisesAJour, etatParFeu, etatRedemarrage, etatSSH, type VueSecurite } from "@/lib/securite";
import { age } from "@/lib/suivi";

const POINT: Record<Etat, string> = { ok: "ok", alerte: "alerte", inconnu: "" };

export function Securite({ nom, tic }: { nom: string; tic: number }) {
  const [v, setV] = useState<VueSecurite | null>(null);
  useEffect(() => {
    api.get<VueSecurite>(`/v1/projets/${encodeURIComponent(nom)}/securite`).then(setV, () => setV(null));
  }, [nom, tic]);
  const r = v?.releve ?? null;
  const t = Date.now() / 1000;
  const lignes = r
    ? [
        { lib: "Mises à jour", ...etatMisesAJour(r) },
        { lib: "Redémarrage", ...etatRedemarrage(r, t, v?.seuil_redemarrage_j ?? 7) },
        { lib: "Serveur SSH", ...etatSSH(r) },
        { lib: "Pare-feu", ...etatParFeu(r) },
      ]
    : [];
  return (
    <section className="pn cu-pn" id="securite" data-securite>
      <header className="pn-t">
        <b>Sécurité</b>
        <span className="pn-d">
          {r ? `lue par l'agent ${v?.recu_le ? age(v.recu_le) : ""}, sans commande · adresses tronquées` : "aucun relevé (agent d'avant ce lot, ou --securite 0)"}
        </span>
      </header>
      {r ? (
        <div className="pn-c">
          <table className="tb k-sec">
            <tbody>
              {lignes.map((l) => (
                <tr key={l.lib} data-etat={l.etat}>
                  <td>
                    <i className={`d ${POINT[l.etat]}`} /> {l.lib}
                  </td>
                  <td className={l.etat === "inconnu" ? "t4" : undefined}>{l.etat === "inconnu" ? `inconnu · ${l.texte}` : l.texte}</td>
                </tr>
              ))}
              <tr>
                <td>
                  <i className={`d ${r.ssh.log_known ? "ok" : ""}`} /> Connexions SSH
                </td>
                <td className={r.ssh.log_known ? undefined : "t4"}>
                  {r.ssh.log_known
                    ? `${r.ssh.accepted_count} acceptée${r.ssh.accepted_count > 1 ? "s" : ""}, ${r.ssh.failed} échec${r.ssh.failed > 1 ? "s" : ""} (${r.ssh.failed_sources} plage${r.ssh.failed_sources > 1 ? "s" : ""})${r.ssh.window_from ? ` depuis le ${date(r.ssh.window_from)}` : ""} · ${r.ssh.log}`
                    : `inconnu · ${r.ssh.log_reason ?? "non lu"}`}
                </td>
              </tr>
            </tbody>
          </table>
          {r.ssh.accepted.length ? (
            <table className="tb k-sec-cnx">
              <thead>
                <tr>
                  <th>Dernières connexions acceptées</th>
                  <th>Méthode</th>
                  <th>Depuis</th>
                  <th className="num">Heure</th>
                </tr>
              </thead>
              <tbody>
                {r.ssh.accepted.map((c, i) => (
                  <tr key={i}>
                    <td className="mono">{c.user}</td>
                    <td>{c.method}</td>
                    <td className="mono">{c.from}</td>
                    <td className="num mono">{c.at ? date(c.at) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
          {r.firewall.known && r.firewall.rules.length ? (
            <p className="gc-p t4">
              Règles ufw :{" "}
              {r.firewall.rules
                .map((x) => `${x.action} ${x.port}/${x.proto}${x.ipv6 ? " (IPv6)" : ""} ${x.from === "partout" ? "de partout" : "depuis une plage restreinte"}`)
                .join(" · ")}
              . Les ports publiés par Docker passent avant ufw : vérifiez aussi le pare-feu de l&apos;hébergeur.
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
