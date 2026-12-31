// Essai de bout en bout du déploiement compose, DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + vrai agent + vrai Git + vrai Docker Compose.
//
//   KANTAMA_ESSAI=dc pnpm build && node outils/deploiement_compose_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES
//
// Reproduit la production KALOUM-SHOP en local (jamais un vrai serveur) : dépôt « distant » nu, clone de travail sur
// develop, deux fichiers compose (base + override), .env.prod non suivi avec une variable obligatoire, un service
// construit avec healthcheck, un nginx pour le geste après déploiement, un service qui ne doit pas bouger ; la pile est
// lancée à la main comme là-bas. Parcours : agent enrôlé → page Déploiements : commits proposés (v2 poussée, fetch par
// « Actualiser ») → « Déployer » v2 (relecture du commit, des services et du geste signés ; déroulé ; résultat signé) →
// historique → « Revenir à » v1. Retire à la fin les conteneurs, l'image construite, le réseau et la base de l'essai.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { AIDES, attendre, demarrerServeurs, enfants, etape, jusqua, lancer, ouvrirNavigateur, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/deploiement_compose_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const ALEA = randomBytes(3).toString("hex");
const PROJET = "pile-" + ALEA;
const PILE = suffixer("kantama-essai", "-") + "-" + ALEA + "-pile"; // nom du dossier = projet compose
const IMAGE = PILE + "-api:local";
const RACINE = mkdtempSync(join(tmpdir(), "kantama-compose-"));
const DISTANT = join(RACINE, "distant.git");
const TRAVAIL = join(RACINE, PILE);
const POSTE = join(RACINE, "poste");

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf-8", ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} : ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}
const git = (dir, ...a) => sh("git", ["-C", dir, "-c", "user.name=Ibrahima D.", "-c", "user.email=essai@kantama.test", "-c", "commit.gpgsign=false", ...a]);
const ecrire = (dir, nom, texte) => {
  const p = join(dir, ...nom.split("/"));
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, texte);
};
const compose = (...a) => sh("docker", ["compose", "--env-file", join(TRAVAIL, ".env.prod"), "-f", join(TRAVAIL, "docker-compose.yml"), "-f", join(TRAVAIL, "docker-compose.prod.yml"), ...a]);
const conteneur = (service) => sh("docker", ["ps", "-aq", "--no-trunc", "--filter", `label=com.docker.compose.project=${PILE}`, "--filter", `label=com.docker.compose.service=${service}`]);

function pile() {
  git(RACINE, "init", "--quiet", "--bare", "--initial-branch", "develop", DISTANT);
  git(RACINE, "clone", "--quiet", DISTANT, TRAVAIL);
  git(TRAVAIL, "checkout", "--quiet", "-b", "develop");
  ecrire(TRAVAIL, ".gitignore", ".env.prod\n");
  ecrire(TRAVAIL, "docker-compose.yml", `services:
  api:
    build: ./api
    image: ${IMAGE}
    environment:
      SECRET_PROD: \${SECRET_PROD:?SECRET_PROD manquante (.env.prod)}
    healthcheck:
      test: ["CMD", "sh", "-c", "test ! -f /tmp/malade"]
      interval: 1s
      timeout: 2s
      retries: 2
  nginx:
    image: nginx:1.27-alpine
  autre:
    image: busybox:1.37.0
    command: [sleep, "86400"]
`);
  ecrire(TRAVAIL, "docker-compose.prod.yml", "services:\n  api:\n    environment:\n      DEPUIS_OVERRIDE: prod\n");
  ecrire(TRAVAIL, "api/Dockerfile", 'FROM busybox:1.37.0\nCOPY version /version\nCMD ["sleep", "86400"]\n');
  ecrire(TRAVAIL, "api/version", "v1\n");
  git(TRAVAIL, "add", ".");
  git(TRAVAIL, "commit", "--quiet", "-m", "API : première version");
  const v1 = git(TRAVAIL, "rev-parse", "HEAD");
  git(TRAVAIL, "push", "--quiet", "-u", "origin", "develop");
  ecrire(TRAVAIL, ".env.prod", "SECRET_PROD=valeur-de-production\n");
  // Lancée à la main, comme en production.
  sh("docker", ["compose", "--env-file", ".env.prod", "-f", "docker-compose.yml", "-f", "docker-compose.prod.yml", "up", "-d", "--build", "--quiet-pull"], { cwd: TRAVAIL });
  return v1;
}

function nettoyer() {
  spawnSync("docker", ["compose", "-p", PILE, "--env-file", join(TRAVAIL, ".env.prod"), "-f", join(TRAVAIL, "docker-compose.yml"), "-f", join(TRAVAIL, "docker-compose.prod.yml"), "down", "-t", "0", "--remove-orphans"], { encoding: "utf-8" });
  spawnSync("docker", ["image", "rm", "-f", IMAGE], { encoding: "utf-8" });
  try {
    rmSync(RACINE, { recursive: true, force: true });
  } catch {
    /* dossier temporaire : retiré par le système à défaut */
  }
}

let nav;
async function main() {
  if (sh("docker", ["ps", "-aq", "--filter", `label=com.docker.compose.project=${PILE}`])) throw new Error(`le projet compose ${PILE} existe déjà : essai annulé`);
  etape("Pile compose lancée à la main, central, console, navigateur");
  const v1 = pile();
  const idNginx = conteneur("nginx");
  const idAutre = conteneur("autre");
  const central = await demarrerServeurs(suffixer("kantama_compose"));
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const dossier = mkdtempSync(join(tmpdir(), "kantama-agent-"));
  const manifeste = join(dossier, "kantama.yaml");
  const fichiers = `compose: [${JSON.stringify(join(TRAVAIL, "docker-compose.yml").replace(/\\/g, "/"))}, ${JSON.stringify(join(TRAVAIL, "docker-compose.prod.yml").replace(/\\/g, "/"))}]
    env_file: ${JSON.stringify(join(TRAVAIL, ".env.prod").replace(/\\/g, "/"))}`;
  writeFileSync(manifeste, `version: 1
project: {name: ${PROJET}, label: Pile compose}
environments: [production]
source:
  path: ${JSON.stringify(TRAVAIL.replace(/\\/g, "/"))}
  branch: develop
  after_deploy: [nginx.reload]
  health_timeout: 90s
services:
  - name: api
    kind: compose
    ${fichiers}
    build: true
    health: {docker: true}
  - name: nginx
    kind: compose
    ${fichiers}
  - name: autre
    kind: compose
    ${fichiers}
actions:
  - id: nginx.reload
    label: Recharger nginx
    level: single
    run: {service: nginx, command: [nginx, -s, reload]}
`);
  verifier(compose("exec", "-T", "api", "cat", "/version") === "v1", `pile ${PILE} en marche sur v1 ${v1.slice(0, 7)}`);

  etape("Espace par passkey, agent enrôlé et approuvé depuis la console");
  await aller("/inscription");
  await remplir("Adresse", "pile");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "pile@exemple.com");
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
  const agent = lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", dossier, "--sondes", "5s"]);
  verifier(true, "agent enrôlé, approuvé et connecté (aucun service « app » : pas de kamal-proxy)");

  etape("Page Déploiements : la pile, l'arbre propre, v1 en place");
  await attendre(1500);
  await aller(`/projets/${PROJET}/deploiements`);
  await voir("Pile compose", 40000);
  await voir("propre, sur develop");
  verifier(await cdp.eval(`document.querySelector('[data-compose]').innerText.includes(${JSON.stringify(v1.slice(0, 7))})`), "v1 en place, annoncée par l'agent");

  etape("v2 poussée depuis un poste ; « Actualiser » : l'agent fait git fetch et la propose");
  git(RACINE, "clone", "--quiet", "--branch", "develop", DISTANT, POSTE);
  ecrire(POSTE, "api/version", "v2\n");
  git(POSTE, "commit", "--quiet", "-am", "API : paiements par lien");
  const v2 = git(POSTE, "rev-parse", "HEAD");
  git(POSTE, "push", "--quiet", "origin", "develop");
  await cliquer("^Actualiser$");
  await jusqua(() => cdp.eval(`!!document.querySelector('[data-compose] tr[data-commit="${v2}"]')`), 40000, 400, "v2 proposée");
  await capturer("compose-commits-proposes");
  verifier(true, `v2 ${v2.slice(0, 7)} proposée (commit annoncé par l'agent, jamais fabriqué)`);
  const idAPI = conteneur("api");

  const signerEtAttendre = async (nom) => {
    await cliquer("^Signer et ");
    await voir("Exécuté · reçu de l.agent|Échec · résultat signé", 240000);
    const ok = await cdp.eval("/Exécuté · reçu de l.agent/.test(document.body.innerText)");
    await capturer(nom);
    await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await attendre(400);
    return ok;
  };

  etape("Déployer v2 : relecture du commit, des services et du geste signés, déroulé, résultat signé");
  await cdp.eval(`document.querySelector('[data-compose] tr[data-commit="${v2}"] button').click()`);
  await voir("Sceau de l.ordre");
  const tiroir = await cdp.eval("document.querySelector('.ti').innerText");
  verifier(tiroir.includes(v2) && /api/.test(tiroir) && tiroir.includes("nginx.reload"), "le SHA complet, le service api et nginx.reload figurent dans ce que l'on signe");
  await capturer("compose-relire");
  verifier(await signerEtAttendre("compose-deploiement-v2"), "v2 déployé (résultat signé de l'agent)");
  verifier(compose("exec", "-T", "api", "cat", "/version") === "v2" && conteneur("api") !== idAPI, "api reconstruit sur v2");
  const env = compose("exec", "-T", "api", "env");
  verifier(env.includes("SECRET_PROD=valeur-de-production") && env.includes("DEPUIS_OVERRIDE=prod"), "variables de .env.prod et de l'override présentes");
  verifier(/SIGHUP/.test(spawnSync("docker", ["logs", idNginx], { encoding: "utf-8" }).stderr + spawnSync("docker", ["logs", idNginx], { encoding: "utf-8" }).stdout), "nginx rechargé (geste après déploiement)");
  verifier(conteneur("nginx") === idNginx && conteneur("autre") === idAutre, "nginx et autre non touchés");
  verifier(git(TRAVAIL, "rev-parse", "HEAD") === v2 && git(TRAVAIL, "symbolic-ref", "HEAD") === "refs/heads/develop", "clone sur v2, branche develop (git pull possible)");

  etape("Historique, puis « Revenir à » v1");
  await aller(`/projets/${PROJET}/deploiements`);
  await jusqua(() => cdp.eval(`!!document.querySelector('[data-compose] tr[data-historique="${v2}"]')`), 30000, 400, "historique de l'agent");
  await capturer("compose-historique");
  await cdp.eval(`[...document.querySelectorAll('[data-compose] tr[data-historique="${v2}"] button')].find(b => /Revenir à/.test(b.innerText)).click()`);
  await voir("Sceau de l.ordre");
  verifier(await cdp.eval(`document.querySelector('.ti').innerText.includes(${JSON.stringify(v1)})`), "le retour vise le SHA complet de v1");
  verifier(await signerEtAttendre("compose-retour-v1"), "retour arrière exécuté");
  verifier(compose("exec", "-T", "api", "cat", "/version") === "v1" && git(TRAVAIL, "rev-parse", "HEAD") === v1, "api de nouveau sur v1");
  await aller(`/projets/${PROJET}/deploiements`);
  await voir("retour réussi", 30000);
  verifier(await cdp.eval("/Revenir à un commit déjà déployé|retour à un commit déjà déployé/.test(document.body.innerText)"), "le retour figure dans l'historique des ordres");
  await capturer("compose-apres-retour");
  await aller("/activite");
  await voir("Chaîne intacte");
  verifier(await cdp.eval("/core\\.compose\\.(deploy|rollback)/.test(document.body.innerText)"), "Activité : résultats d'exécution au journal, chaîne intacte");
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
