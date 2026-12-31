// Essai du lot N2 (branchements à la pile de suivi), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + VRAI agent + VRAIE pile Prometheus/node_exporter/Loki dans Docker
//   (ports 127.0.0.1 seulement) + faux Uptime Kuma, GlitchTip et Umami (serveur local de cet essai).
//
//   pnpm build && node outils/suivi_navigateur.mjs AGENT DOSSIER_CAPTURES
//
// Parcours : espace par passkey, agent enrôlé avec un kantama.yaml qui déclare 5 sources ; l'agent lit la pile en local ;
// page Suivi : requêtes PromQL réelles (node_exporter en ligne, charge, cibles), moniteur Kuma en panne → alerte « panne »,
// GlitchTip sans jeton → « jeton … non saisi » et cible « jeton à saisir » dans Variables ; recherche Loki d'une ligne poussée
// dans le vrai Loki : rendue masquée ; « Relire maintenant ». Retire à la fin conteneurs, réseau et base.

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, PY, SUFFIXE, attendre, demarrerServeurs, etape, jusqua, lancer, ouvrirNavigateur, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/suivi_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const ESSAI = SUFFIXE || "nav";
const BASE = suffixer("kantama_suivi");
const ESPACE = "suivi";
const PROJET = "essai-suivi";
const RESEAU = `kantama-suivi-nav-${ESSAI}`;
const [PROM, NODE, LOKI] = ["prom", "node", "loki"].map((x) => `kantama-${x}-nav-${ESSAI}`);
const [P_PROM, P_LOKI, P_FAUX] = [18551, 18552, 18553];
const docker = (...a) => spawnSync("docker", a, { encoding: "utf-8" });
const dossier = mkdtempSync(join(tmpdir(), "kantama-suivi-nav-"));

function nettoyer() {
  for (const c of [PROM, NODE, LOKI]) docker("rm", "-f", c);
  docker("network", "rm", RESEAU);
  spawnSync(PY, ["-c", `import asyncio, asyncpg
async def m():
    a = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/kantama")
    await a.execute("DROP DATABASE IF EXISTS ${BASE} WITH (FORCE)")
    await a.close()
asyncio.run(m())`]);
}

/** Faux Uptime Kuma (page « boutique » : un moniteur en ligne, un en panne), faux GlitchTip, faux Umami. */
function fauxServices() {
  const vus = [];
  const s = createServer((req, res) => {
    vus.push(req.url);
    const json = (v, code = 200) => (res.writeHead(code, { "Content-Type": "application/json" }), res.end(JSON.stringify(v)));
    if (req.url === "/api/status-page/boutique") return json({ publicGroupList: [{ monitorList: [{ id: 1, name: "Site public" }, { id: 2, name: "API paiements" }] }] });
    if (req.url === "/api/status-page/heartbeat/boutique")
      return json({ heartbeatList: { 1: [{ status: 1, time: "2026-11-18 12:00:00", msg: "200 - OK", ping: 38 }], 2: [{ status: 0, time: "2026-11-18 12:00:00", msg: "timeout of 48000ms exceeded", ping: null }] },
        uptimeList: { "1_24": 1, "2_24": 0.9583 } });
    if (req.url.startsWith("/api/0/organizations/boutique/issues/")) return req.headers.authorization ? json([]) : json({ detail: "auth" }, 401);
    return json({ detail: "inconnu" }, 404);
  });
  s.listen(P_FAUX, "127.0.0.1");
  return { s, vus };
}

let nav;
async function main() {
  for (const c of [PROM, NODE, LOKI]) if (docker("inspect", c).status === 0) throw new Error(`le conteneur ${c} existe déjà : essai annulé`);
  etape("Pile de suivi locale : Prometheus + node_exporter + Loki (Docker), faux Kuma / GlitchTip / Umami");
  writeFileSync(join(dossier, "prometheus.yml"), `global: {scrape_interval: 2s}\nscrape_configs:\n  - job_name: node\n    static_configs: [{targets: ['${NODE}:9100']}]\n  - job_name: prometheus\n    static_configs: [{targets: ['localhost:9090']}]\n`);
  const sh = (...a) => {
    const r = docker(...a);
    if (r.status !== 0) throw new Error(`docker ${a.join(" ")} : ${r.stderr}`);
  };
  sh("network", "create", RESEAU);
  sh("run", "-d", "--name", NODE, "--network", RESEAU, "prom/node-exporter:v1.8.2");
  sh("run", "-d", "--name", PROM, "--network", RESEAU, "-p", `127.0.0.1:${P_PROM}:9090`, "-v", `${dossier.replace(/\\/g, "/")}:/config:ro`, "prom/prometheus:v3.15.0", "--config.file=/config/prometheus.yml");
  sh("run", "-d", "--name", LOKI, "--network", RESEAU, "-p", `127.0.0.1:${P_LOKI}:3100`, "grafana/loki:3.7.8", "-config.file=/etc/loki/local-config.yaml");
  const faux = fauxServices();
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(manifeste, `version: 1
project: {name: ${PROJET}, label: Essai suivi}
environments: [production]
observability:
  - name: prometheus
    label: Prometheus du serveur
    kind: prometheus
    url: http://127.0.0.1:${P_PROM}
    every: 30s
    queries:
      - {id: node_up, label: node_exporter en ligne, promql: 'up{job="node"}', warn: 1, critical: 0.5, below: true}
      - {id: cibles, label: Cibles scrutées, promql: 'count(up)'}
      - {id: memoire, label: Mémoire disponible, promql: 'node_memory_MemAvailable_bytes / 1024 / 1024', unit: Mio}
  - {name: loki, label: Journaux (Loki), kind: loki, url: 'http://127.0.0.1:${P_LOKI}', streams: ['{job="essai-kantama"}']}
  - {name: kuma, label: Moniteurs, kind: uptime_kuma, url: 'http://127.0.0.1:${P_FAUX}', status_page: boutique, every: 30s}
  - {name: glitchtip, label: Erreurs (GlitchTip), kind: glitchtip, url: 'http://127.0.0.1:${P_FAUX}', token: GLITCHTIP_TOKEN, organization: boutique}
`);
  const central = await demarrerServeurs(BASE, { journal: process.env.KANTAMA_DEBUG ? "info" : "warning" });
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const ev = (js) => cdp.eval(js);
  const api = (chemin, methode = "GET") => ev(`fetch(${JSON.stringify(chemin)}, { method: ${JSON.stringify(methode)} }).then(async (r) => ({ statut: r.status, corps: await r.json().catch(() => null) }))`);
  const vue = async () => (await api(`/v1/projets/${PROJET}/suivi?fenetre=3600`)).corps;

  etape("Espace par passkey, agent enrôlé et connecté avec le bloc observability");
  await aller("/inscription");
  await remplir("Adresse", ESPACE);
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "suivi@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => ev("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await jusqua(() => ev(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "parcours d'ajout de serveur ouvert");
  const code = await jusqua(() => ev("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code d'enrôlement");
  const etat = join(dossier, "agent");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", central, "--code", code, "--dossier", etat]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await voir(empreinte.split(" ")[0]);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etat, "--mesures", "0", "--sondes", "0", "--sauvegardes", "0",
    "--connecteurs", "0", "--derive", "0", "--port-http", "0", "--port-https", "0"], { env: { ...process.env, KANTAMA_ESSAI: ESSAI } });

  etape("Lecture de la pile par l'agent");
  const v = await jusqua(async () => {
    const x = await vue();
    const p = x?.sources?.find((s) => s.name === "prometheus");
    return x?.sources?.length === 4 && p?.queries?.[0]?.value === 1 && p.queries[1].value === 2 ? x : null;
  }, 150000, 2000, "Prometheus a scruté node_exporter et l'agent l'a lu");
  const p = v.sources.find((s) => s.name === "prometheus");
  verifier(p.ok && p.queries[2].value > 0, `requêtes PromQL réelles : node_exporter en ligne = 1, 2 cibles, ${Math.round(p.queries[2].value)} Mio disponibles`);
  const kuma = v.sources.find((s) => s.name === "kuma");
  verifier(kuma.monitors.length === 2 && kuma.monitors[1].status === "down" && kuma.monitors[1].uptime_24h === 0.9583, "Uptime Kuma : deux moniteurs, « API paiements » en panne");
  const g = v.sources.find((s) => s.name === "glitchtip");
  verifier(!g.ok && /GLITCHTIP_TOKEN non saisi/.test(g.error) && !faux.vus.some((u) => u.startsWith("/api/0/")), "GlitchTip : jeton non saisi, rien n'est appelé sans lui");
  const al = await jusqua(async () => (await vue()).alertes.find((a) => /API paiements en panne/.test(a.titre)), 30000, 1000, "alerte du moniteur");
  verifier(al.gravite === "panne", `alerte « ${al.titre} » en gravité panne`);

  etape("Page Suivi");
  await aller(`/projets/${PROJET}/suivi`);
  await voir("node_exporter en ligne");
  await voir("API paiements");
  await voir("jeton GLITCHTIP_TOKEN non saisi");
  verifier(await ev("[...document.querySelectorAll('a')].some((a) => /\\/suivi$/.test(a.getAttribute('href') || '') && /Suivi/.test(a.innerText))"), "entrée « Suivi » dans le menu du projet");
  verifier((await ev("document.querySelectorAll('tr[data-requete]').length")) === 3, "les trois requêtes déclarées, et elles seules");
  await capturer("suivi");

  etape("Recherche dans le vrai Loki, lignes masquées par l'agent");
  const ns = BigInt(Date.now()) * 1000000n;
  const pousser = await fetch(`http://127.0.0.1:${P_LOKI}/loki/api/v1/push`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ streams: [{ stream: { job: "essai-kantama", container: "boutique-api-1" }, values: [[String(ns - 1000000000n), "démarrage du worker"], [String(ns), "paiement refusé token=sk_live_navigateur12345"]] }] }) })
    .then((r) => r.status).catch(() => 0);
  if (pousser !== 204) {
    await jusqua(async () => (await fetch(`http://127.0.0.1:${P_LOKI}/ready`).then((r) => r.ok).catch(() => false)), 120000, 2000, "Loki prêt");
    await fetch(`http://127.0.0.1:${P_LOKI}/loki/api/v1/push`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ streams: [{ stream: { job: "essai-kantama", container: "boutique-api-1" }, values: [[String(BigInt(Date.now()) * 1000000n), "paiement refusé token=sk_live_navigateur12345"]] }] }) });
  }
  await remplir("Texte cherché", "refusé");
  await jusqua(async () => {
    await cliquer("^Chercher$");
    await attendre(1500);
    return /paiement refusé/.test(await ev("document.body.innerText"));
  }, 60000, 1000, "ligne trouvée dans Loki");
  const texte = await ev("document.body.innerText");
  verifier(!/sk_live_navigateur/.test(texte) && /token=••••/.test(texte), "ligne masquée par l'agent avant l'envoi (token=••••)");
  verifier(/\|= "refusé"/.test(texte), "texte cherché envoyé comme une chaîne LogQL");
  await capturer("suivi-loki");

  etape("Relire maintenant, Variables : cible « jeton à saisir »");
  const avant = (await vue()).lu_le;
  await cliquer("Relire maintenant");
  await voir("Relecture demandée");
  await jusqua(async () => (await vue()).lu_le > avant, 30000, 1000, "nouvelle lecture");
  verifier(true, "relecture faite par l'agent à la demande");
  await aller(`/projets/${PROJET}/variables`);
  await voir("glitchtip");
  await voir("jeton à saisir");
  await capturer("variables-cible-suivi");
  faux.s.close();
}

main()
  .catch(async (e) => {
    console.error(`\nÉCHEC : ${e.message}`);
    if (nav) await nav.diagnostic();
    verifier(false, e.message);
  })
  .finally(async () => {
    await attendre(300);
    nettoyer();
    terminer();
  });
