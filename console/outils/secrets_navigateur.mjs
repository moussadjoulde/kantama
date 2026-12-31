// Essai de bout en bout du lot 5 (variables et secrets), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + vrai agent + vrai Docker compose.
//
//   pnpm build && node outils/secrets_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES
//
// Crée son PROPRE projet compose « kantama-essai-<KANTAMA_ESSAI>-sec » (busybox) dont le service lit le
// fichier de variables que l'agent tient (env_file, format raw). Parcours : espace par passkey → agent
// enrôlé et approuvé → page Variables : clé de l'agent vérifiée dans le navigateur, deux secrets saisis,
// lot relu (noms seulement) puis signé → l'agent le déchiffre, écrit le fichier, recrée le service : le
// conteneur voit les nouvelles valeurs → une action métier qui affiche le secret voit sa sortie masquée →
// remplacement et suppression (version 2) → la console ne réaffiche jamais une valeur, le central (base
// et réponses) n'en contient aucune. Retire le projet compose à la fin.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, attendre, demarrerServeurs, enfants, etape, jusqua, lancer, ouvrirNavigateur, PY, SUFFIXE, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/secrets_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const PROJET_COMPOSE = `kantama-essai-${SUFFIXE || "nav"}-sec`;
const BASE = suffixer("kantama_console5s");
const SECRET = `s3cr3t-Conakry-${Date.now().toString(36)}-«é»`;
const JETON = `jeton-${Math.random().toString(36).slice(2)}-0123456789`;
const SECRET2 = `remplace-${Date.now().toString(36)}-v2-secret`;

const docker = (...a) => spawnSync("docker", a, { encoding: "utf-8" });
const dossier = mkdtempSync(join(tmpdir(), "kantama-e2e5-sec-"));
const etatAgent = join(dossier, "agent");
const fichierVariables = join(etatAgent, "variables", "preproduction", "outil.env");
const compose = join(dossier, "compose.yml");

let nav;
async function main() {
  if ((docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim()) {
    throw new Error(`le projet compose « ${PROJET_COMPOSE} » existe déjà : essai annulé pour ne pas y toucher`);
  }
  etape(`Projet compose d'essai « ${PROJET_COMPOSE} » (il lit le fichier de variables de l'agent), central, console, navigateur`);
  writeFileSync(
    compose,
    `name: ${PROJET_COMPOSE}
services:
  outil:
    image: busybox:1.37.0
    command: [sleep, "86400"]
    env_file:
      - path: "${fichierVariables.replace(/\\/g, "/")}"
        required: false
        format: raw
`,
  );
  const up = docker("compose", "-f", compose, "up", "-d", "--quiet-pull");
  if (up.status !== 0) throw new Error(up.stderr);
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(
    manifeste,
    `version: 1
project: {name: essai-secrets, label: Essai des secrets}
environments: [production, preproduction]
services:
  - {name: outil, kind: compose, compose: compose.yml}
actions:
  - id: outil.afficher
    label: Afficher la variable MESSAGE
    level: single
    run: {service: outil, command: [printenv, MESSAGE]}
`,
  );
  const central = await demarrerServeurs(BASE);
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const texte = () => cdp.eval("document.body.innerText");
  const html = () => cdp.eval("document.documentElement.outerHTML");
  const texteTiroir = () => cdp.eval("(document.querySelector('.ti') || document.body).innerText");
  const fermer = async () => {
    await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await attendre(400);
  };
  const aucuneValeur = async (ou) => {
    const h = await html();
    return ![SECRET, JETON, SECRET2].some((s) => h.includes(s) || h.includes(encodeURIComponent(s))) || (console.error(`  valeur trouvée : ${ou}`), false);
  };

  etape("Espace par passkey, puis agent enrôlé et approuvé depuis la console");
  await aller("/inscription");
  await remplir("Adresse", "secrets");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "secrets@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => cdp.eval("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await jusqua(() => cdp.eval(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "parcours d'ajout de serveur ouvert");
  const code = await jusqua(() => cdp.eval("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code d'enrôlement");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", central, "--code", code, "--dossier", etatAgent]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await voir(empreinte.split(" ")[0]);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  const agent = lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etatAgent]);
  const cleAgent = await jusqua(() => (agent.sortie.match(/Clé de chiffrement : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "clé de chiffrement de l'agent");
  verifier(true, `agent connecté ; clé de chiffrement ${cleAgent} créée sur le serveur et annoncée`);

  etape("Page Variables : clé de l'agent vérifiée DANS LE NAVIGATEUR, empreinte affichée");
  await attendre(1500); // anti-rejeu : un ordre doit être émis après le démarrage de l'agent
  await aller("/projets/essai-secrets/variables");
  await voir("Chiffrées pour l'agent", 30000);
  const t0 = await texte();
  verifier(t0.includes(empreinte) && t0.includes(cleAgent), "l'empreinte de l'agent et l'identifiant de sa clé sont ceux que l'agent affiche");
  verifier(/preproduction · les valeurs sont chiffrées dans ce navigateur/.test(t0), "environnement non protégé choisi par défaut (préproduction)");
  verifier(!/ne cite pas encore ce fichier/.test(t0), "l'agent voit que le fichier compose cite le fichier de variables");
  await capturer("variables-vide");

  etape("Deux secrets saisis, mis dans le lot, relus (noms seulement) puis signés");
  const ajouter = async (n, v) => {
    await cliquer("^Ajouter une variable$");
    await remplir("^Nom$", n);
    await remplir("^Valeur$", v);
    await cliquer("Ajouter au lot");
    await voir(`${n}`);
  };
  await ajouter("MESSAGE", SECRET);
  await ajouter("API_TOKEN", JETON);
  await voir("2 changements en attente");
  const t1 = await texte();
  verifier(/Appliqués ensemble après une seule signature/.test(t1) && /sera recréé/.test(t1), "barre du lot : une signature en préproduction, service compose recréé");
  verifier(!t1.includes(SECRET) && !t1.includes(JETON), "les valeurs saisies ne sont pas affichées dans le tableau");
  await capturer("variables-lot");
  await cliquer("Relire et signer le lot");
  await voir("Différences");
  await voir("Chiffré pour");
  const t2 = await texteTiroir();
  verifier(/MESSAGE · ajout/.test(t2) && /API_TOKEN · ajout/.test(t2), "relecture : noms et opérations lus dans le lot chiffré");
  verifier(t2.includes(empreinte) && t2.includes(cleAgent), "relecture : chiffré pour CET agent et CETTE clé (vérifiée)");
  verifier(/core\.secrets\.apply/.test(t2) && /identique à l.empreinte signée, recalculé ici/.test(t2), "l'ordre signé porte l'empreinte du lot, recalculée dans le navigateur");
  verifier(await aucuneValeur("après le chiffrement"), "plus aucune valeur en clair dans la page (ni DOM, ni champs) une fois le lot chiffré");
  await capturer("lot-relecture");
  await cliquer("^Signer et ");
  await voir("Exécuté · reçu de l.agent", 90000);
  const t3 = await texteTiroir();
  verifier(/Appliqué · révision 1 · 2 écrites/.test(t3) && /service compose recréé/.test(t3), "résultat signé : révision 1, 2 variables écrites, service recréé");
  verifier(/Écrites\s*API_TOKEN, MESSAGE/.test(t3), "résultat signé : des noms, aucune valeur");
  await capturer("lot-applique");
  await fermer();

  etape("Sur le serveur : fichier 0600 écrit par l'agent, conteneur recréé qui lit les valeurs");
  const contenu = readFileSync(fichierVariables, "utf-8");
  verifier(contenu.includes(`MESSAGE=${SECRET}\n`) && contenu.includes(`API_TOKEN=${JETON}\n`), "le fichier de variables contient les valeurs déchiffrées");
  const vu = docker("compose", "-f", compose, "exec", "-T", "outil", "printenv", "MESSAGE");
  verifier(vu.stdout.trim() === SECRET, `le conteneur recréé voit MESSAGE (${vu.stdout.trim() === SECRET ? "identique" : JSON.stringify(vu.stdout.trim())})`);

  etape("Action métier qui affiche le secret : sortie masquée par l'agent");
  await aller("/projets/essai-secrets/actions");
  await jusqua(
    () => cdp.eval(`(() => { const tr = [...document.querySelectorAll('tr')].find(t => t.innerText.includes('outil.afficher')); const b = tr && [...tr.querySelectorAll('button')].find(b => /Préparer/.test(b.innerText) && !b.disabled); if (!b) return false; b.click(); return true; })()`),
    30000,
    300,
    "Préparer outil.afficher",
  );
  verifier(!(await texte()).includes("core.secrets.apply"), "core.secrets.apply ne se prépare pas depuis Actions (seulement avec son lot)");
  await cliquer("Préparer l'ordre");
  await voir("Sceau de l.ordre");
  await cliquer("^Signer et ");
  await voir("Exécuté · reçu de l.agent", 60000);
  const t4 = await texteTiroir();
  verifier(t4.includes("••••") && !t4.includes(SECRET), "sortie de printenv MESSAGE : « •••• », jamais la valeur");
  await capturer("action-masquee");
  await fermer();

  etape("Remplacement de MESSAGE et suppression de API_TOKEN : version 2, la console ne réaffiche rien");
  await aller("/projets/essai-secrets/variables");
  await voir("chiffrée · v1");
  const t5 = await texte();
  verifier(/MESSAGE[\s\S]*chiffrée · v1/.test(t5) && /Ibrahima D\./.test(t5), "MESSAGE : « chiffrée · v1 », auteur affiché");
  verifier(await aucuneValeur("page Variables rechargée"), "la page Variables ne contient aucune valeur");
  const ouvrirLigne = (n) =>
    jusqua(() => cdp.eval(`(() => { const tr = [...document.querySelectorAll('tr')].find(t => t.querySelector('td') && t.querySelector('td').innerText.trim().endsWith(${JSON.stringify(n)})); const b = tr && tr.querySelector('button[aria-label^="Remplacer ou supprimer"]'); if (!b || b.disabled) return false; b.click(); return true; })()`), 15000, 250, `édition de ${n}`);
  await ouvrirLigne("MESSAGE");
  await remplir("Nouvelle valeur", SECRET2);
  await cliquer("Remplacer dans le lot");
  await ouvrirLigne("API_TOKEN");
  await cliquer("^Supprimer$");
  await voir("2 changements en attente");
  await capturer("variables-lot-2");
  await cliquer("Relire et signer le lot");
  await voir("MESSAGE · remplacement");
  const t6 = await texteTiroir();
  verifier(/API_TOKEN · suppression/.test(t6) && /v2 · chiffrée/.test(t6), "relecture : remplacement (v1 → v2) et suppression");
  await cliquer("^Signer et ");
  await voir("Exécuté · reçu de l.agent", 90000);
  verifier(/révision 2 · 1 écrite, 1 retirée/.test(await texteTiroir()), "résultat signé : révision 2, 1 écrite, 1 retirée");
  await fermer();
  const contenu2 = readFileSync(fichierVariables, "utf-8");
  verifier(contenu2.includes(`MESSAGE=${SECRET2}\n`) && !contenu2.includes("API_TOKEN"), "fichier : MESSAGE remplacée, API_TOKEN retirée");
  verifier(docker("compose", "-f", compose, "exec", "-T", "outil", "printenv", "MESSAGE").stdout.trim() === SECRET2, "le conteneur recréé voit la nouvelle valeur");
  await aller("/projets/essai-secrets/variables");
  await voir("chiffrée · v2");
  verifier(!(await texte()).includes("API_TOKEN") && (await aucuneValeur("page Variables, version 2")), "page Variables : v2, API_TOKEN absente, aucune valeur");

  etape("Production : deux appareils exigés");
  await cliquer("^production$");
  await cliquer("^Ajouter une variable$");
  await remplir("^Nom$", "PROD_SECRET");
  await remplir("^Valeur$", "valeur-de-production-ab12");
  await cliquer("Ajouter au lot");
  await voir("deux signatures, sur deux appareils");
  verifier(true, "barre du lot en production : deux signatures, sur deux appareils");
  await capturer("production-deux-appareils");
  await cliquer("Annuler le lot");

  etape("Le central ne contient aucune valeur : réponses de l'API, base entière, journal chaîné");
  const api = await cdp.eval(`Promise.all(['/v1/projets/essai-secrets/variables', '/v1/ordres', '/v1/journal?derniers=500'].map((u) => fetch(u).then((r) => r.text()))).then((x) => x.join('\\n'))`);
  verifier(![SECRET, JETON, SECRET2].some((s) => api.includes(s)), "réponses du central : aucune valeur");
  const dump = spawnSync(PY, ["-c", `import asyncio, asyncpg, sys
async def m():
    c = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/${BASE}")
    t = [r["table_name"] for r in await c.fetch("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'")]
    out = []
    for x in t:
        out += [r["l"] for r in await c.fetch(f'SELECT t::text AS l FROM "{x}" t')]
    await c.close()
    sys.stdout.buffer.write("\\n".join(out).encode())
asyncio.run(m())`], { encoding: "utf-8", maxBuffer: 64 << 20 });
  verifier(dump.status === 0 && dump.stdout.length > 1000, `base du central lue (${dump.stdout.length} caractères)`);
  verifier(![SECRET, JETON, SECRET2, "valeur-de-production-ab12"].some((s) => dump.stdout.includes(s) || dump.stdout.includes(Buffer.from(s).toString("hex"))), "base du central : aucune valeur, ni en clair ni en hexadécimal");
  await aller("/activite");
  await voir("Chaîne intacte");
  verifier(/Lot de variables préparé/.test(await texte()), "Activité : « Lot de variables préparé », chaîne intacte");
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
    docker("compose", "-f", compose, "down", "-t", "0", "--remove-orphans");
    const reste = (docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim();
    verifier(!reste, `projet compose « ${PROJET_COMPOSE} » retiré`);
    terminer();
  });
