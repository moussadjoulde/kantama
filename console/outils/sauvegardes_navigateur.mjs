// Essai de bout en bout du lot 5 (sauvegardes, tâches planifiées, erreurs), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + vrai agent + vraie base PostgreSQL (Docker) + vrai SDK Sentry.
//
//   pnpm build && node outils/sauvegardes_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES
//
// Parcours : espace par passkey → agent enrôlé (planning des sauvegardes toutes les 2 s, sans sonde) → la
// sauvegarde planifiée apparaît → « Lancer une sauvegarde » signé → « Essai de restauration » signé, réussi
// (3 tables, lignes comptées, requête témoin) → le fichier est corrompu sur le disque → l'essai signé échoue,
// l'alerte « restauration d'essai en échec » s'ouvre → vue d'ensemble des sauvegardes → tâche planifiée :
// URL de signal créée, signaux start + réussite, puis une fin manquée ouvre une alerte « en retard » →
// erreurs : DSN créé, le SDK Sentry Python envoie une exception, elle arrive dans la page Erreurs, masquée.
// Tout ce qui a été lancé est arrêté et retiré à la fin (projet compose « kantama-essai-<essai>-nav »).

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, attendre, demarrerServeurs, enfants, etape, jusqua, lancer, ouvrirNavigateur, PY, SUFFIXE, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/sauvegardes_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const dossier = mkdtempSync(join(tmpdir(), "kantama-e2e5b-nav-"));
const projetCompose = `kantama-essai-${SUFFIXE || "nav"}-nav`;
const compose = join(dossier, "compose.yml");
const docker = (...args) => {
  const r = spawnSync("docker", args, { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`docker ${args.slice(0, 4).join(" ")} : ${r.stderr}`);
  return r.stdout;
};
const base = suffixer("kantama_console5b");

let nav;
let agent;
let etiquette = "label=kantama.restauration=aucun";
async function main() {
  etape("Base PostgreSQL de l'essai (Docker), central, console, navigateur");
  writeFileSync(compose, `name: ${projetCompose}\nservices:\n  base:\n    image: postgres:16.14-alpine\n    environment: {POSTGRES_USER: app, POSTGRES_PASSWORD: essai-nav, POSTGRES_DB: app}\n`);
  docker("compose", "-f", compose, "up", "-d", "--quiet-pull");
  await jusqua(() => spawnSync("docker", ["compose", "-f", compose, "exec", "-T", "base", "pg_isready", "-h", "127.0.0.1", "-U", "app", "-q"]).status === 0, 90000, 500, "base prête");
  docker("compose", "-f", compose, "exec", "-T", "base", "psql", "-U", "app", "-d", "app", "-v", "ON_ERROR_STOP=1", "-q", "-c",
    "create table commandes (id serial primary key, client text); insert into commandes (client) select 'client-' || g || '@exemple.com' from generate_series(1, 1200) g;" +
    "create table produits (id serial primary key, nom text); insert into produits (nom) select 'produit ' || g from generate_series(1, 80) g; create table vide (id int);");
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(
    manifeste,
    `version: 1
project: {name: essai-sauvegardes, label: Essai des sauvegardes}
environments: [production]
services:
  - {name: base, kind: compose, compose: compose.yml}
backups:
  - name: base
    kind: postgres
    service: base
    database: app
    user: app
    every: 24h
    keep: 5
    check: "select count(*) from commandes"
jobs:
  - {name: export, label: Export comptable, every: 1m, grace: 1m}
`,
  );
  const central = await demarrerServeurs(base);
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const texte = () => cdp.eval("document.body.innerText");

  etape("Espace par passkey, agent enrôlé et connecté (planning des sauvegardes toutes les 2 s)");
  await aller("/inscription");
  await remplir("Adresse", "sauvegardes");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "sauvegardes@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => cdp.eval("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await jusqua(() => cdp.eval(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "ajout de serveur");
  const code = await jusqua(() => cdp.eval("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code");
  const etatAgent = join(dossier, "agent");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", central, "--code", code, "--dossier", etatAgent]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  etiquette = `label=kantama.restauration=${empreinte.replace(/ /g, "")}`;
  await voir(empreinte.split(" ")[0]);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  agent = lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etatAgent, "--sondes", "0", "--sauvegardes", "2s"]);
  await jusqua(() => cdp.eval("fetch('/v1/projets').then(r => r.json()).then(l => l.some(p => p.nom === 'essai-sauvegardes'))"), 30000, 300, "projet annoncé");
  verifier(true, "agent enrôlé, approuvé et connecté");

  etape("Sauvegarde planifiée faite par l'agent à son démarrage (avis signé)");
  await aller("/projets/essai-sauvegardes/sauvegardes");
  await voir("planifiée\\s+\\d+,\\d Kio", 60000);
  const t0 = await texte();
  verifier(/Sauvegardes · base/.test(t0) && /postgres · app · service base/.test(t0) && /\d+,\d Kio/.test(t0), "copie gardée sur le serveur : taille, source, déclencheur « planifiée »");
  const fichiers = () => readdirSync(join(etatAgent, "sauvegardes", "base")).filter((f) => f.endsWith(".ksv"));
  const clair = fichiers().some((f) => readFileSync(join(etatAgent, "sauvegardes", "base", f)).includes("@exemple.com"));
  verifier(fichiers().length === 1 && !clair, "un fichier .ksv sur le disque de l'agent, sans aucune donnée en clair");
  await capturer("sauvegarde-planifiee");

  etape("Lancer une sauvegarde : ordre signé, résultat signé");
  await cliquer("^Lancer une sauvegarde$");
  await voir("Sceau de l.ordre");
  await capturer("tiroir-sauvegarde");
  await cliquer("^Signer et ");
  await voir("chiffrée pour la clé de l'agent, gardée sur le serveur", 60000);
  verifier(/Empreinte du fichier chiffré/.test(await texte()), "résultat signé : identifiant, taille, empreinte du fichier chiffré");
  await capturer("sauvegarde-signee");
  await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true"); // planche v8 : le reçu propose « Voir dans Activité » et « Copier le reçu »
  await jusqua(() => fichiers().length === 2, 15000, 250, "deux fichiers");

  etape("Essai de restauration signé : conteneur jetable, vérifications, requête témoin");
  await voir("sur ordre signé");
  await cliquer("^Essai de restauration$");
  await voir("Sceau de l.ordre");
  await cliquer("^Signer et ");
  await voir("Essai réussi · 3 tables sur 3", 120000);
  const te = await texte();
  verifier(/1[\s ]?280 lignes/.test(te) && /select count\(\*\) from commandes → 1200/.test(te) && /postgres:16\.14-alpine · sans réseau/.test(te),
    "1 280 lignes comptées, requête témoin → 1200, conteneur postgres:16.14-alpine sans réseau");
  await capturer("essai-reussi");
  await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true"); // planche v8 : le reçu propose « Voir dans Activité » et « Copier le reçu »
  await voir("Essai de \\d\\d:\\d\\d");
  verifier(/Vérifications/.test(await texte()) && /Conteneur détruit/.test(await texte()), "panneau de l'essai : étapes signées par l'agent");
  const restes = spawnSync("docker", ["ps", "-aq", "--filter", etiquette], { encoding: "utf-8" }).stdout.trim();
  verifier(restes === "", "aucun conteneur jetable resté après l'essai");
  await capturer("projet-sauvegardes");

  etape("Sauvegarde corrompue sur le disque : l'essai signé échoue, une alerte s'ouvre");
  const recente = fichiers().map((f) => join(etatAgent, "sauvegardes", "base", f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  const octets = readFileSync(recente);
  octets[Math.floor(octets.length / 2)] ^= 0x20;
  writeFileSync(recente, octets);
  await cliquer("^Essai de restauration$");
  await voir("Sceau de l.ordre");
  await cliquer("^Signer et ");
  await voir("empreinte du fichier différente", 60000);
  // Le tiroir charge le résultat signé après l'en-tête : attendre sa ligne plutôt que la lire au vol.
  await voir("La base en place n'a pas été touchée", 30000);
  verifier(true, "échec signé : « empreinte du fichier différente », base en place intacte");
  await capturer("essai-corrompu");
  await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true"); // planche v8 : le reçu propose « Voir dans Activité » et « Copier le reçu »
  await aller("/alertes");
  await voir("essai-sauvegardes · base : restauration d'essai en échec", 30000);
  verifier(/En panne/.test(await texte()), "alerte « restauration d'essai en échec » ouverte, en panne");
  await capturer("alerte-essai");

  etape("Vue d'ensemble des sauvegardes");
  await aller("/sauvegardes");
  await voir("Sauvegardes par base");
  // Le titre s'affiche avant les lignes (chargées ensuite) : on attend le contenu attendu lui-même.
  const ligneProjet = (tv) => /essai-sauvegardes/.test(tv) && /postgres · app/.test(tv) && /échec · \d\d:\d\d/.test(tv);
  const tv = await jusqua(async () => {
    const t = await texte();
    return ligneProjet(t) ? t : false;
  }, 15000, 250, "ligne du projet dans la vue d'ensemble des sauvegardes").catch(() => texte());
  verifier(ligneProjet(tv), "ligne du projet : dernière taille, essai en échec");
  await capturer("vue-ensemble-sauvegardes");

  etape("Tâche planifiée : URL de signal, signaux, puis une fin manquée ouvre une alerte");
  await aller("/projets/essai-sauvegardes/taches");
  await voir("Export comptable");
  verifier(/sans URL de signal/.test(await texte()), "tâche déclarée, sans URL de signal");
  await cliquer("Obtenir l'URL");
  const url = await jusqua(() => cdp.eval("document.querySelector('[data-url-signal] code')?.innerText.trim()"), 15000, 250, "URL affichée");
  verifier(url.startsWith(`${central}/v1/signal/`), "URL de signal montrée une seule fois");
  await capturer("tache-url");
  verifier((await (await fetch(`${url}/start`)).text()) === "OK\n", "signal « start » accepté");
  await attendre(1200);
  verifier((await fetch(url, { method: "POST", body: "sortie de la commande" })).status === 200, "signal de réussite accepté");
  await aller("/projets/essai-sauvegardes/taches");
  await voir("à l'heure");
  verifier(!(await texte()).includes(url), "après rechargement, l'URL n'est plus affichée");
  await capturer("tache-a-l-heure");
  // Le temps passe : on recule la dernière fin de 5 minutes dans la base de l'essai (every 1 min + grâce 1 min).
  const r = spawnSync(PY, ["-c", `import asyncio, asyncpg
async def m():
    c = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/${base}")
    await c.execute("update taches set fin_le = fin_le - 300, debut_le = debut_le - 300, succes_le = succes_le - 300, signal_le = signal_le - 300")
    await c.close()
asyncio.run(m())`], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(r.stderr);
  await aller("/alertes");
  await voir("essai-sauvegardes · Export comptable : tâche en retard", 30000);
  verifier(true, "alerte « tâche en retard » ouverte par le central");
  await capturer("alerte-tache");
  await aller("/projets/essai-sauvegardes/taches");
  await voir("en retard");

  etape("Erreurs : DSN créé, le SDK Sentry Python envoie une exception");
  await aller("/projets/essai-sauvegardes/erreurs");
  await cliquer("Créer le DSN");
  const dsn = await jusqua(() => cdp.eval("document.querySelector('[data-dsn]')?.innerText.trim()"), 15000, 250, "DSN affiché");
  verifier(dsn.includes(`@${central.replace("http://", "")}/v1/sentry/`), "DSN pointé vers ce central");
  const sdk = spawnSync(PY, ["-c", `import sentry_sdk
sentry_sdk.init(dsn=${JSON.stringify(dsn)}, environment="production", release="essai@1.0.0", default_integrations=False)
sentry_sdk.set_user({"email": "awa.diallo@exemple.com", "ip_address": "41.202.219.77"})
def rapprocher(reference):
    raise RuntimeError(f"paiement {reference} introuvable pour awa.diallo@exemple.com")
try:
    rapprocher("PAY-1042")
except Exception as e:
    sentry_sdk.capture_exception(e)
sentry_sdk.flush(10)`], { encoding: "utf-8", timeout: 30000 });
  verifier(sdk.status === 0, `le SDK Sentry a envoyé l'événement${sdk.status ? ` : ${sdk.stderr}` : ""}`);
  await voir("RuntimeError: paiement PAY-1042 introuvable pour \\[email\\]", 30000);
  const tr = await texte();
  verifier(!tr.includes("awa.diallo@exemple.com") && !tr.includes("41.202.219.77"), "e-mail et adresse IP masqués ou jetés");
  await jusqua(() => cdp.eval("(() => { const l = document.querySelector('tr.er-l'); if (!l) return false; l.click(); return true; })()"), 10000, 250, "ligne de l'erreur");
  await voir("rapprocher:[0-9]");
  verifier(/production · essai@1\.0\.0/.test(await texte()) && /__main__ in rapprocher:\d+/.test(await texte()),"détail : environnement, version, pile d'appels");
  await capturer("erreurs");
  await aller("/alertes");
  await voir("essai-sauvegardes · nouvelle erreur : RuntimeError", 30000);
  verifier(true, "alerte « nouvelle erreur » ouverte");
  await aller("/activite");
  await voir("Chaîne intacte");
  verifier(/Sauvegarde planifiée · base/.test(await texte()), "Activité : avis signé de la sauvegarde planifiée, chaîne intacte");
  await capturer("activite");
  verifier(nav.erreursConsole.length === 0, `aucune erreur dans la console du navigateur${nav.erreursConsole.length ? ` : ${nav.erreursConsole.slice(0, 3).join(" | ")}` : ""}`);
}

main()
  .catch(async (e) => {
    verifier(false, e.message);
    if (nav) await nav.diagnostic();
    for (const p of enfants) if (/agent/.test(p.spawnargs.join(" "))) console.error(`--- ${p.spawnargs.slice(1, 3).join(" ")}\n${p.sortie.slice(-3000)}`);
  })
  .finally(async () => {
    agent?.kill();
    await attendre(300);
    spawnSync("docker", ["compose", "-f", compose, "down", "-v", "-t", "0", "--remove-orphans"]);
    for (const id of spawnSync("docker", ["ps", "-aq", "--filter", etiquette], { encoding: "utf-8" }).stdout.split(/\s+/).filter(Boolean)) spawnSync("docker", ["rm", "-f", id]);
    terminer();
  });
