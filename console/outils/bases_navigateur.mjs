// Essai des lots N6 (base de données en lecture seule) et N7 (conteneurs), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + VRAI agent + VRAI PostgreSQL et un worker busybox dans un projet compose jetable.
//
//   pnpm build && node outils/bases_navigateur.mjs AGENT DOSSIER_CAPTURES
//
// N6 : requête déclarée lancée depuis la page Base de données (colonnes sensibles masquées par l'agent) ; requête libre (Équipe,
// gestionnaire) ; écriture cachée dans une CTE refusée par PostgreSQL ; table intacte ; journal sql.lu. N7 : Architecture montre
// Arrêter / Démarrer / Mettre à l'échelle et les noms des variables du conteneur (pas leurs valeurs).

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, PY, SUFFIXE, attendre, demarrerServeurs, etape, jusqua, lancer, ouvrirNavigateur, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/bases_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const ESSAI = SUFFIXE || "nav";
const BASE = suffixer("kantama_bases");
const PROJET = "essai-bases";
const PROJET_COMPOSE = `kantama-essai-${ESSAI}-n6`;
const dossier = mkdtempSync(join(tmpdir(), "kantama-bases-nav-"));
const compose = join(dossier, "compose.yml");
const dc = (...a) => spawnSync("docker", ["compose", "-f", compose, ...a], { encoding: "utf-8" });

function nettoyer() {
  dc("down", "-t", "0", "-v");
  spawnSync(PY, ["-c", `import asyncio, asyncpg
async def m():
    a = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/kantama")
    await a.execute("DROP DATABASE IF EXISTS ${BASE} WITH (FORCE)")
    await a.close()
asyncio.run(m())`]);
}

let nav;
async function main() {
  if ((spawnSync("docker", ["ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`], { encoding: "utf-8" }).stdout || "").trim()) {
    throw new Error(`le projet compose ${PROJET_COMPOSE} existe déjà : essai annulé`);
  }
  etape("Projet compose jetable : PostgreSQL (rôle de lecture) et un worker busybox");
  writeFileSync(compose, `name: ${PROJET_COMPOSE}
services:
  postgres:
    image: postgres:16-alpine
    environment: {POSTGRES_PASSWORD: essai, POSTGRES_DB: boutique}
  worker:
    image: busybox:1.37.0
    command: [sleep, "3600"]
    environment: {FILE_ATTENTE: commandes, JETON_INTERNE: valeur-secrete-xyz}
`);
  const up = dc("up", "-d", "--quiet-pull");
  if (up.status !== 0) throw new Error(up.stderr);
  const init = `create table clients (id int primary key, nom text, telephone text, note text);
insert into clients values (1,'Awa','+224620000000','ok'),(2,'Ibrahima','+224621111111','token=sk_live_abcdef123456');
create role lecture login; grant select on clients to lecture;`;
  await jusqua(() => dc("exec", "-T", "postgres", "psql", "-U", "postgres", "-d", "boutique", "-v", "ON_ERROR_STOP=1", "-c", init).status === 0, 90000, 1000, "PostgreSQL prêt");
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(manifeste, `version: 1
project: {name: ${PROJET}, label: Essai base}
environments: [production]
services:
  - {name: postgres, kind: compose, compose: compose.yml}
  - {name: worker, kind: compose, compose: compose.yml, scale: {min: 1, max: 2}}
databases:
  - name: base
    service: postgres
    database: boutique
    user: lecture
    mask: [telephone]
    free: true
    timeout: 5s
    queries:
      - {id: clients, label: Les clients, sql: "select id, nom, telephone, note from clients order by id"}
`);
  const central = await demarrerServeurs(BASE, { journal: process.env.KANTAMA_DEBUG ? "info" : "warning" });
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const ev = (js) => cdp.eval(js);

  etape("Espace par passkey, agent enrôlé et connecté, formule Équipe");
  await aller("/inscription");
  await remplir("Adresse", "bases");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "bases@exemple.com");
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
  spawnSync(PY, ["-c", `import asyncio, asyncpg
async def m():
    a = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/${BASE}")
    await a.execute("UPDATE espaces SET formule = 'equipe' WHERE slug = 'bases'")
    await a.close()
asyncio.run(m())`]);
  lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etat, "--mesures", "0", "--sondes", "0", "--sauvegardes", "0",
    "--connecteurs", "0", "--derive", "0", "--port-http", "0", "--port-https", "0"], { env: { ...process.env, KANTAMA_ESSAI: ESSAI } });
  await jusqua(async () => (await ev(`fetch('/v1/projets/${PROJET}/bases').then((r) => r.json()).then((x) => x.bases?.length === 1)`)), 60000, 1000, "base annoncée par l'agent");

  etape("N6 : requête déclarée, colonnes masquées par l'agent");
  await aller(`/projets/${PROJET}/bases`);
  await voir("Les clients");
  await cliquer("^Lancer$");
  await voir("Ibrahima", 40000);
  const texte = await ev("document.querySelector('[data-resultat]').innerText");
  verifier(/••••/.test(texte) && !/\+224/.test(texte) && !/sk_live/.test(texte), "téléphone masqué (colonne), jeton masqué (valeur), par l'agent");
  await capturer("base-declaree");

  etape("N6 : requête libre ; écriture cachée refusée par PostgreSQL ; table intacte");
  await remplir("Requête SQL", "with x as (delete from clients returning *) select * from x");
  await cliquer("^Lire$");
  await voir("must be at the top level|read-only transaction", 40000);
  await remplir("Requête SQL", "select * from clients for update");
  await cliquer("^Lire$");
  await voir("read-only transaction", 40000);
  await capturer("base-ecriture-refusee");
  await remplir("Requête SQL", "select count(*) as n from clients");
  await cliquer("^Lire$");
  await jusqua(async () => (await ev("(document.querySelector('[data-resultat] tbody') || {}).innerText || ''")).trim() === "2", 40000, 500, "table intacte");
  verifier(true, "deux clients après les tentatives d'écriture : rien n'a été effacé");
  const journal = await ev("fetch('/v1/journal?derniers=50').then((r) => r.json())");
  const lus = journal.filter((e) => e.type === "sql.lu");
  verifier(lus.length >= 4 && !JSON.stringify(lus).includes("Ibrahima"), `journal : ${lus.length} lectures inscrites, sans valeur`);

  etape("N7 : Architecture, gestes et noms de variables du worker");
  await aller(`/projets/${PROJET}/architecture?service=worker`);
  await voir("Mettre à l'échelle worker", 30000);
  await voir("Arrêter worker");
  await voir("JETON_INTERNE");
  verifier(!(await ev("document.body.innerText.includes('valeur-secrete-xyz')")), "noms des variables du conteneur affichés, jamais leurs valeurs");
  await capturer("architecture-worker");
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
