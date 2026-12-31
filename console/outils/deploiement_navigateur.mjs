// Essai de bout en bout du lot 3, DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + vrai agent + vrai Git + vrai Docker/kamal-proxy.
//
//   pnpm build && node outils/deploiement_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES
//
// Parcours : espace créé par passkey → agent enrôlé et approuvé dans la console → page Déploiements :
// « Déployer » v1 (relecture, signature, déroulé en direct, résultat signé) → v2 sous tir continu
// (aucune requête perdue) → « Revenir à » v1. Retire à la fin le proxy, le réseau et les images de l'essai.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { AIDES, attendre, demarrerServeurs, enfants, etape, jusqua, lancer, ouvrirNavigateur, portAuHasard, suffixer, terminer, verifier } from "./commun.mjs";

const PROXY = suffixer("kantama-proxy", "-");
const RESEAU = suffixer("kantama", "-");

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/deploiement_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const PROJET = "vitrine-" + randomBytes(3).toString("hex");
const HOTE = `${PROJET}.kantama.test`;

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf-8", ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} : ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

function depotGit() {
  const d = mkdtempSync(join(tmpdir(), "kantama-depot-"));
  const g = (...a) => sh("git", ["-C", d, "-c", "user.name=Ibrahima D.", "-c", "user.email=essai@kantama.test", "-c", "commit.gpgsign=false", ...a]);
  sh("git", ["init", "--quiet", "--initial-branch", "main", d]);
  mkdirSync(join(d, "app", "www"), { recursive: true });
  writeFileSync(join(d, "app", "Dockerfile"), 'FROM busybox:1.36\nCOPY www /www\nCMD ["httpd", "-f", "-p", "8080", "-h", "/www"]\n');
  writeFileSync(join(d, "app", "www", "up"), "ok\n");
  const v = {};
  for (const [n, msg] of [["v1", "vitrine : première page"], ["v2", "vitrine : nouvelle page d'accueil"]]) {
    writeFileSync(join(d, "app", "www", "version"), `${n}\n`);
    g("add", ".");
    g("commit", "--quiet", "-m", msg);
    v[n] = g("rev-parse", "HEAD");
  }
  return { d, v };
}

function lire(port) {
  return new Promise((ok) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/version", headers: { Host: HOTE }, timeout: 3000 }, (r) => {
      let corps = "";
      r.on("data", (c) => (corps += c));
      r.on("end", () => ok({ code: r.statusCode, corps: corps.trim() }));
    });
    req.on("error", () => ok({ code: 0, corps: "" }));
    req.on("timeout", () => (req.destroy(), ok({ code: 0, corps: "" })));
  });
}

function nettoyer() {
  const d = (...a) => spawnSync("docker", a, { encoding: "utf-8" });
  for (const id of (d("ps", "-aq", "--filter", `label=kantama.projet=${PROJET}`).stdout || "").split(/\s+/).filter(Boolean)) d("rm", "-f", id);
  for (const id of (d("images", "-q", "--filter", `label=kantama.projet=${PROJET}`).stdout || "").split(/\s+/).filter(Boolean)) d("image", "rm", "-f", id);
  d("rm", "-f", PROXY);
  d("network", "rm", RESEAU);
  d("volume", "rm", `${PROXY}-config`);
}

let nav;
async function main() {
  if (spawnSync("docker", ["inspect", PROXY]).status === 0) throw new Error(`un conteneur « ${PROXY} » existe déjà sur cette machine : essai annulé pour ne pas y toucher`);
  etape("Dépôt Git, central, console, navigateur");
  const { d: depot, v } = depotGit();
  const central = await demarrerServeurs(suffixer("kantama_console3"));
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const dossier = mkdtempSync(join(tmpdir(), "kantama-agent-"));
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(manifeste, `version: 1
project: {name: ${PROJET}, label: Vitrine}
environments: [production]
services:
  - name: web
    kind: app
    deploy:
      repo: ${JSON.stringify(depot.replace(/\\/g, "/"))}
      branch: main
      context: app
      port: 8080
      health: /up
      hosts: {production: [${HOTE}]}
`);
  verifier(true, `v1 ${v.v1.slice(0, 7)} · v2 ${v.v2.slice(0, 7)}`);

  etape("Espace par passkey, puis agent enrôlé et approuvé depuis la console");
  await aller("/inscription");
  await remplir("Adresse", "vitrine");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "vitrine@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => cdp.eval("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await jusqua(() => cdp.eval(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "parcours d'ajout de serveur ouvert");
  const code = await jusqua(() => cdp.eval("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code d'enrôlement");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", central, "--code", code, "--dossier", dossier]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await voir(empreinte.split(" ")[0]);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  const portProxy = await portAuHasard();
  const agent = lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", dossier, "--port-http", String(portProxy), "--port-https", "0", "--proxy-nom", PROXY, "--reseau", RESEAU]);
  verifier(true, "agent enrôlé, approuvé et connecté");

  etape("Page Déploiements : versions disponibles annoncées par l'agent");
  await attendre(1500);
  await aller(`/projets/${PROJET}/deploiements`);
  await voir(v.v2.slice(0, 7), 40000);
  verifier(await cdp.eval(`document.body.innerText.includes(${JSON.stringify(v.v1.slice(0, 7))}) && /jamais déployé/.test(document.body.innerText)`), "v1 et v2 listées, rien en ligne");
  await capturer("deploiements-vide");

  const deployer = async (sha) => {
    await jusqua(() => cdp.eval(`(() => { const tr = [...document.querySelectorAll('tr')].find(t => t.innerText.includes(${JSON.stringify(sha.slice(0, 7))}) && [...t.querySelectorAll('button')].some(b => /Déployer/.test(b.innerText) && !b.disabled)); if (!tr) return false; [...tr.querySelectorAll('button')].find(b => /Déployer/.test(b.innerText)).click(); return true; })()`), 30000, 300, `bouton Déployer ${sha.slice(0, 7)}`);
    await voir("Sceau de l.ordre");
  };
  const signerEtAttendre = async (nom) => {
    await cliquer("^Signer et ");
    await voir("Exécuté · reçu de l.agent|Échec · résultat signé", 240000);
    const ok = await cdp.eval("/Exécuté · reçu de l.agent/.test(document.body.innerText)");
    await capturer(nom);
    await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await attendre(400);
    return ok;
  };

  etape("Déployer v1 : relecture du commit signé, déroulé en direct, résultat signé");
  await deployer(v.v1);
  verifier(await cdp.eval(`document.querySelector('.ti').innerText.includes(${JSON.stringify(v.v1)})`), "le SHA complet de v1 figure dans ce que l'on signe");
  await capturer("relire-deploiement");
  verifier(await signerEtAttendre("deploiement-v1"), "v1 exécuté (résultat signé de l'agent)");
  verifier((await lire(portProxy)).corps === "v1", "le proxy sert v1");

  etape("Déployer v2 sous tir continu");
  let total = 0;
  let erreurs = 0;
  const vues = new Set();
  let actif = true;
  const tirs = Array.from({ length: 4 }, async () => {
    while (actif) {
      const r = await lire(portProxy);
      total++;
      if (r.code !== 200) erreurs++;
      else vues.add(r.corps);
      await attendre(20);
    }
  });
  await deployer(v.v2);
  const ok2 = await signerEtAttendre("deploiement-v2");
  await attendre(500);
  actif = false;
  await Promise.all(tirs);
  verifier(ok2, "v2 exécuté");
  verifier(erreurs === 0 && total > 50, `${total} requêtes pendant le build et la bascule, ${erreurs} erreur(s), versions vues ${[...vues].sort().join(", ")}`);
  verifier((await lire(portProxy)).corps === "v2", "le proxy sert v2");

  etape("Revenir à v1 depuis la page");
  await aller(`/projets/${PROJET}/deploiements`);
  await cliquer(`Revenir à ${v.v1.slice(0, 7)}`, 30000);
  await voir("Sceau de l.ordre");
  verifier(await signerEtAttendre("retour-v1"), "retour arrière exécuté");
  verifier((await lire(portProxy)).corps === "v1", "le proxy sert de nouveau v1");
  await aller(`/projets/${PROJET}/deploiements`);
  await voir("Historique");
  await attendre(800);
  await capturer("deploiements-historique");
  await aller("/activite");
  await voir("Chaîne intacte");
  verifier(await cdp.eval("/Exécuté · core\\.deploy/.test(document.body.innerText)"), "Activité : résultats d'exécution dans le journal, chaîne intacte");
  await capturer("activite");
  verifier(nav.erreursConsole.length === 0, `aucune erreur dans la console du navigateur${nav.erreursConsole.length ? ` : ${nav.erreursConsole.slice(0, 3).join(" | ")}` : ""}`);
  agent.kill();
}

main()
  .catch(async (e) => {
    verifier(false, e.message);
    if (nav) await nav.diagnostic();
    for (const p of enfants) if (/agent/.test(p.spawnargs.join(" "))) console.error(`--- ${p.spawnargs.slice(1, 3).join(" ")}\n${p.sortie.slice(-2500)}`);
  })
  .finally(() => {
    nettoyer();
    terminer();
  });
