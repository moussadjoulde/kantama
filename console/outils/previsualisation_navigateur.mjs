// Essai de bout en bout du lot 3b (prévisualisations par branche), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + vrai agent + vrai Git + vrai Docker/kamal-proxy.
//
//   pnpm build && node outils/previsualisation_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES
//
// Parcours : espace et agent → production v1 déployée depuis la page → « Prévisualiser » une branche
// (relecture : branche ET commit signés, déroulé, résultat signé) pendant un tir continu sur la production
// (aucune requête perdue) → limite « max » visible → « Retirer » → seconde branche → échéance (ttl 2 min) :
// l'agent la retire de lui-même, l'avis signé apparaît dans Activité. Nettoie tout à la fin.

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
  console.error("usage : node outils/previsualisation_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const ALEA = randomBytes(3).toString("hex");
const PROJET = "atelier-" + ALEA;
const HOTE = `${PROJET}.kantama.test`;
const DOMAINE_PV = `pv-${ALEA}.kantama.test`;
const BRANCHE_A = "feature/nouvelle-page";
const BRANCHE_B = "essai-couleurs";
const hotePv = (b) => `${b.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.${DOMAINE_PV}`;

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
  writeFileSync(join(d, "app", "www", "version"), "prod-v1\n");
  g("add", ".");
  g("commit", "--quiet", "-m", "atelier : page d'accueil");
  const v = { prod: g("rev-parse", "HEAD") };
  for (const [b, version, msg] of [[BRANCHE_A, "pv-a", "nouvelle page produits"], [BRANCHE_B, "pv-b", "essai de couleurs"]]) {
    g("checkout", "--quiet", "-b", b, "main");
    writeFileSync(join(d, "app", "www", "version"), `${version}\n`);
    g("commit", "--quiet", "-am", msg);
    v[b] = g("rev-parse", "HEAD");
  }
  g("checkout", "--quiet", "main");
  return { d, v };
}

function lire(port, hote) {
  return new Promise((ok) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/version", headers: { Host: hote }, timeout: 3000 }, (r) => {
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

const conteneurs = () =>
  (spawnSync("docker", ["ps", "-a", "--filter", `label=kantama.projet=${PROJET}`, "--format", "{{.Label \"kantama.preview\"}}"], { encoding: "utf-8" }).stdout || "")
    .split(/\s+/)
    .filter(Boolean);

let nav;
async function main() {
  if (spawnSync("docker", ["inspect", PROXY]).status === 0) throw new Error(`un conteneur « ${PROXY} » existe déjà sur cette machine : essai annulé pour ne pas y toucher`);
  etape("Dépôt Git (main + deux branches), central, console, navigateur");
  const { d: depot, v } = depotGit();
  const central = await demarrerServeurs(suffixer("kantama_console3b"));
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const dossier = mkdtempSync(join(tmpdir(), "kantama-agent-"));
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(manifeste, `version: 1
project: {name: ${PROJET}, label: Atelier}
environments: [production, preproduction]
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
      previews: {environment: preproduction, host: "{branch}.${DOMAINE_PV}", max: 1, ttl: 2m}
`);
  verifier(true, `production ${v.prod.slice(0, 7)} · ${BRANCHE_A} ${v[BRANCHE_A].slice(0, 7)} · ${BRANCHE_B} ${v[BRANCHE_B].slice(0, 7)}`);

  etape("Espace par passkey, agent enrôlé, approuvé et connecté");
  await aller("/inscription");
  await remplir("Adresse", "atelier");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "atelier@exemple.com");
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
  const port = await portAuHasard();
  const agent = lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", dossier, "--port-http", String(port), "--port-https", "0",
    "--proxy-nom", PROXY, "--reseau", RESEAU, "--surveillance", "2s"]);
  verifier(true, "agent connecté (retrait des prévisualisations échues toutes les 2 s)");

  etape("Page Déploiements : branches annoncées par l'agent, hors production");
  // Machine chargée : l'agent peut mettre plusieurs secondes à annoncer son inventaire (proxy, git). On
  // attend l'annonce, comme les autres harnais (projet et inventaire sont inscrits ensemble).
  await jusqua(() => cdp.eval(`fetch('/v1/projets').then(r => r.json()).then(l => l.some(p => p.nom === ${JSON.stringify(PROJET)}))`), 60000, 500, "projet annoncé");
  await aller(`/projets/${PROJET}/deploiements`);
  await voir("Prévisualisations · web", 40000);
  await jusqua(() => cdp.eval(`!!document.querySelector('[data-previsualisations="web"] tr[data-branche="${BRANCHE_B}"]')`), 40000, 300, "branches listées");
  const texteSection = () => cdp.eval(`document.querySelector('[data-previsualisations="web"]').innerText`);
  let t = await texteSection();
  verifier(t.includes(BRANCHE_A) && t.includes(v[BRANCHE_A].slice(0, 7)) && t.includes("nouvelle page produits") && !/\bmain\b.*Prévisualiser/.test(t) && !t.includes(v.prod.slice(0, 7)),
    "branches listées avec leur dernier commit, la production exclue");
  verifier(/Aucune prévisualisation en ligne/.test(t) && /0 sur 1 en ligne/.test(t), "rien en ligne, limite 1 affichée");
  await capturer("previsualisations-vide");

  const signerEtAttendre = async (nom) => {
    await cliquer("^Signer et ");
    await voir("Exécuté · reçu de l.agent|Échec · résultat signé", 240000);
    const ok = await cdp.eval("/Exécuté · reçu de l.agent/.test(document.body.innerText)");
    await capturer(nom);
    await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await attendre(400);
    return ok;
  };
  const boutonBranche = (branche, re, zone = "") => jusqua(() => cdp.eval(`(() => {
      const tr = [...document.querySelectorAll('[data-previsualisations="web"] tr[data-branche="${branche}"]')]${zone};
      const b = tr && [...tr.querySelectorAll('button')].find(b => /${re}/.test(b.innerText) && !b.disabled);
      if (!b) return false; b.click(); return true; })()`), 30000, 300, `bouton ${re} ${branche}`);

  etape("Production : déployer v1 depuis « Versions disponibles »");
  await jusqua(() => cdp.eval(`(() => { const tr = [...document.querySelectorAll('tr')].find(t => t.innerText.includes(${JSON.stringify(v.prod.slice(0, 7))}) && [...t.querySelectorAll('button')].some(b => /Déployer/.test(b.innerText) && !b.disabled)); if (!tr) return false; [...tr.querySelectorAll('button')].find(b => /Déployer/.test(b.innerText)).click(); return true; })()`), 30000, 300, "bouton Déployer");
  await voir("Sceau de l.ordre");
  verifier(await signerEtAttendre("production-v1"), "production v1 exécutée");
  verifier((await lire(port, HOTE)).corps === "prod-v1", "le proxy sert la production");

  etape(`Prévisualiser ${BRANCHE_A} pendant un tir continu sur la production`);
  let total = 0;
  let erreurs = 0;
  let actif = true;
  const tirs = Array.from({ length: 4 }, async () => {
    while (actif) {
      const r = await lire(port, HOTE);
      total++;
      if (r.code !== 200 || r.corps !== "prod-v1") erreurs++;
      await attendre(20);
    }
  });
  await aller(`/projets/${PROJET}/deploiements`);
  await boutonBranche(BRANCHE_A, "Prévisualiser", "[0]");
  await voir("Sceau de l.ordre");
  const tiroir = await cdp.eval("document.querySelector('.ti').innerText");
  verifier(tiroir.includes(`"${BRANCHE_A}"`) && tiroir.includes(v[BRANCHE_A]) && /core\.preview\.deploy/.test(tiroir) && /preproduction/.test(tiroir),
    "on signe la branche ET le SHA complet, en preproduction");
  verifier(/la production n.est pas touchée/.test(tiroir), "l'écran dit ce que fera l'agent");
  await capturer("relire-previsualisation");
  const okA = await signerEtAttendre("previsualisation-a");
  await attendre(500);
  actif = false;
  await Promise.all(tirs);
  verifier(okA, "prévisualisation exécutée (résultat signé de l'agent)");
  verifier(erreurs === 0 && total > 50, `production : ${total} requêtes pendant le build et la mise en ligne, ${erreurs} erreur(s)`);
  const ra = await lire(port, hotePv(BRANCHE_A));
  verifier(ra.code === 200 && ra.corps === "pv-a", `${hotePv(BRANCHE_A)} sert la branche (${ra.code} ${ra.corps})`);
  verifier((await lire(port, HOTE)).corps === "prod-v1", "la production sert toujours v1");

  etape("En ligne : adresse, échéance ; la limite (max 1) bloque une seconde branche");
  await aller(`/projets/${PROJET}/deploiements`);
  await jusqua(() => cdp.eval(`!!document.querySelector('[data-previsualisations="web"] a[href="http://${hotePv(BRANCHE_A)}"]')`), 30000, 300, "lien de la prévisualisation");
  t = await texteSection();
  verifier(/1 sur 1 en ligne/.test(t) && /dans [12] min/.test(t), "1 sur 1 en ligne, échéance dans 2 min");
  verifier(/Limite de 1 prévisualisation atteinte/.test(t), "la limite est expliquée");
  verifier(await cdp.eval(`[...document.querySelector('[data-previsualisations="web"] tr[data-branche="${BRANCHE_B}"]').querySelectorAll('button')].every(b => b.disabled)`),
    `« Prévisualiser » ${BRANCHE_B} désactivé`);
  await capturer("previsualisation-en-ligne");

  etape(`Retirer ${BRANCHE_A}`);
  await boutonBranche(BRANCHE_A, "Retirer", `.find(t => t.innerText.includes(${JSON.stringify(DOMAINE_PV)}))`);
  await voir("Sceau de l.ordre");
  verifier(/core\.preview\.remove/.test(await cdp.eval("document.querySelector('.ti').innerText")), "ordre de retrait relu");
  verifier(await signerEtAttendre("retrait-a"), "retrait exécuté");
  const apres = await lire(port, hotePv(BRANCHE_A));
  verifier(apres.code !== 200 && !conteneurs().includes("feature-nouvelle-page"), `adresse retirée (${apres.code}), conteneur supprimé`);
  verifier((await lire(port, HOTE)).corps === "prod-v1", "la production sert toujours v1");

  etape(`Prévisualiser ${BRANCHE_B}, puis la laisser échoir (ttl 2 min)`);
  await aller(`/projets/${PROJET}/deploiements`);
  await boutonBranche(BRANCHE_B, "Prévisualiser", "[0]");
  await voir("Sceau de l.ordre");
  verifier(await signerEtAttendre("previsualisation-b"), `${BRANCHE_B} exécutée`);
  verifier((await lire(port, hotePv(BRANCHE_B))).corps === "pv-b", `${hotePv(BRANCHE_B)} sert la branche`);
  // Sans recharger : l'agent envoie son inventaire APRÈS le résultat (2 s et plus sur une machine
  // chargée) ; la page doit se mettre à jour d'elle-même à son arrivée (événement « inventaire » du flux).
  await jusqua(async () => /1 sur 1 en ligne/.test(await texteSection()) && (await texteSection()).includes(hotePv(BRANCHE_B)), 30000, 500, "B en ligne");
  verifier(true, `${BRANCHE_B} en ligne sur la page restée ouverte, mise à jour seule à l'arrivée de l'inventaire`);
  const debut = Date.now();
  await jusqua(async () => /Aucune prévisualisation en ligne/.test(await texteSection()), 200000, 1000, "retrait à l'échéance");
  verifier(true, `retirée par l'agent à son échéance, sans ordre (${Math.round((Date.now() - debut) / 1000)} s d'attente) ; la page s'est mise à jour seule`);
  const b = await lire(port, hotePv(BRANCHE_B));
  verifier(b.code !== 200 && conteneurs().length === 0, `adresse et conteneur retirés (${b.code})`);
  verifier((await lire(port, HOTE)).corps === "prod-v1", "la production sert toujours v1");
  await capturer("apres-echeance");

  etape("Historique et Activité");
  t = await cdp.eval("document.body.innerText");
  verifier(t.includes(`prévisualisation de ${BRANCHE_A}`) && t.includes(`retrait de la prévisualisation ${BRANCHE_A}`), "historique : prévisualisations et retrait");
  await aller("/activite");
  await voir("Chaîne intacte");
  await voir(`Prévisualisation échue retirée · ${BRANCHE_B}`);
  verifier(true, "Activité : avis signé d'échéance inscrit au journal, chaîne intacte");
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
