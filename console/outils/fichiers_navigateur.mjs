// Essai du lot N8 (fichiers de configuration), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + VRAI agent + VRAI nginx (Docker), dont le fichier securite.conf est monté
//   SEUL dans le conteneur, comme les .conf de KALOUM-SHOP.
//
//   pnpm build && node outils/fichiers_navigateur.mjs AGENT DOSSIER_CAPTURES
//
// Parcours : espace par passkey (Équipe), agent enrôlé ; page Fichiers : lecture (un second fichier porte un jeton : masqué,
// lecture seule) ; une modification refusée par « nginx -t » est signée : l'agent remet l'ancien contenu, rien n'est rechargé ;
// une modification valable est signée : le conteneur voit le nouveau contenu, nginx l'a rechargé (en-tête servi).

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { AIDES, PY, SUFFIXE, attendre, demarrerServeurs, etape, jusqua, lancer, ouvrirNavigateur, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/fichiers_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const ESSAI = SUFFIXE || "nav";
const BASE = suffixer("kantama_fichiers");
const PROJET = "essai-fichiers";
const COMPOSE_P = `kantama-essai-${ESSAI}-n8nav`;
const dossier = mkdtempSync(join(tmpdir(), "kantama-fichiers-nav-"));
const conf = join(dossier, "securite.conf");
const jeton = join(dossier, "amont.conf");
const compose = join(dossier, "compose.yml");
const AVANT = "add_header X-Kantama avant always;\n";
// Le nom du projet compose est DANS le fichier : l'agent, qui lance « docker compose -f … exec », vise le même projet.
const dc = (...args) => spawnSync("docker", ["compose", "-f", compose, ...args], { encoding: "utf-8" });

function nettoyer() {
  dc("down", "-t", "0");
  spawnSync(PY, ["-c", `import asyncio, asyncpg
async def m():
    a = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/kantama")
    await a.execute("DROP DATABASE IF EXISTS ${BASE} WITH (FORCE)")
    await a.close()
asyncio.run(m())`]);
}

let nav;
async function main() {
  etape("Vrai nginx (fichier monté seul), central, console, navigateur");
  writeFileSync(conf, AVANT);
  writeFileSync(jeton, 'proxy_set_header Authorization "Bearer abcdefghijklmnopqrstuvwxyz012345";\n');
  writeFileSync(compose, `name: ${COMPOSE_P}\n` + "services:\n  nginx:\n    image: nginx:1.27-alpine\n    volumes:\n      - ./securite.conf:/etc/nginx/conf.d/securite.conf:ro\n");
  const up = dc("up", "-d");
  verifier(up.status === 0, `nginx démarré (${COMPOSE_P})`);
  const manifeste = join(dossier, "kantama.yaml");
  const p = (x) => JSON.stringify(x.replace(/\\/g, "/"));
  writeFileSync(manifeste, `version: 1
project: {name: ${PROJET}, label: Essai fichiers}
environments: [recette]
services:
  - {name: nginx, kind: compose, compose: ${p(compose)}}
config_files:
  - id: securite
    label: En-têtes de sécurité
    description: Inclus par nginx dans le bloc http.
    path: ${p(conf)}
    test: {service: nginx, command: [nginx, -t], timeout: 30s}
    reload: {service: nginx, command: [nginx, -s, reload], timeout: 30s}
  - {id: amont, label: En-têtes vers l'amont, path: ${p(jeton)}}
`);
  const central = await demarrerServeurs(BASE, { journal: process.env.KANTAMA_DEBUG ? "info" : "warning" });
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const ev = (js) => cdp.eval(js);
  const api = (chemin) => ev(`fetch(${JSON.stringify(chemin)}).then(async (r) => ({ statut: r.status, corps: await r.json().catch(() => null) }))`);
  const entete = () => {
    const r = dc("exec", "-T", "nginx", "wget", "-qS", "-O", "/dev/null", "http://127.0.0.1/");
    return `${r.stderr}${r.stdout}`;
  };
  await jusqua(() => /X-Kantama: avant/.test(entete()), 30000, 500, "nginx sert l'en-tête de départ");

  etape("Espace par passkey (Équipe), agent enrôlé et connecté");
  await aller("/inscription");
  await remplir("Adresse", "fichiers");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "fichiers@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => ev("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  spawnSync(PY, ["-c", `import asyncio, asyncpg
async def m():
    a = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/${BASE}")
    await a.execute("UPDATE espaces SET formule = 'equipe'")
    await a.close()
asyncio.run(m())`]);
  await jusqua(() => ev(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "parcours d'ajout de serveur ouvert");
  const code = await jusqua(() => ev("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code d'enrôlement");
  const etat = join(dossier, "agent");
  mkdirSync(etat, { recursive: true });
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", central, "--code", code, "--dossier", etat]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await voir(empreinte.split(" ")[0]);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etat, "--mesures", "0", "--sondes", "0", "--sauvegardes", "0",
    "--connecteurs", "0", "--derive", "0", "--port-http", "0", "--port-https", "0"], { env: { ...process.env, KANTAMA_ESSAI: ESSAI } });
  const v0 = await jusqua(async () => {
    const x = (await api(`/v1/projets/${PROJET}/fichiers`)).corps;
    return x?.fichiers?.length === 2 && x.pris_en_charge ? x : null;
  }, 60000, 1000, "fichiers annoncés par l'agent");
  verifier(v0.droit === true && v0.fichiers[0].editable && !v0.fichiers[1].editable && !JSON.stringify(v0).includes("X-Kantama"), "inventaire : taille et empreinte, jamais le contenu ; « amont » en lecture seule");

  etape("Lecture : masquée par l'agent");
  await aller(`/projets/${PROJET}/fichiers`);
  await voir("En-têtes de sécurité");
  const lireBouton = (id) => ev(`(() => { const b = [...document.querySelectorAll('[data-fichier="${id}"] button')].find((x) => /^(Lire|Relire)/.test(x.innerText.trim())); if (!b) return false; b.click(); return true; })()`);
  await jusqua(() => lireBouton("amont"), 10000, 250, "bouton Lire (amont)");
  await voir("Bearer ••••");
  verifier(!(await ev("document.body.innerText.includes('abcdefghijklmnop')")), "jeton masqué par l'agent avant de partir ; ce fichier se lit seulement");
  await jusqua(() => lireBouton("securite"), 10000, 250, "bouton Lire (securite)");
  await voir("X-Kantama avant");
  await capturer("fichiers-lecture");

  etape("Modification refusée par nginx -t : signée, ancien contenu remis, rien rechargé");
  await cliquer("^Modifier");
  await remplir("Contenu de", "add_header X-Kantama ;\nbogus_directive on;\n");
  await voir("Préparer la modification \\(3 lignes\\)");
  await capturer("fichiers-edition");
  await cliquer("^Préparer la modification");
  await voir("Contenu signé");
  await capturer("fichiers-tiroir");
  await cliquer("^Signer et ");
  const ordre1 = await jusqua(async () => {
    const l = (await api("/v1/ordres")).corps ?? [];
    const o = l.find((x) => x.action === "core.config.apply" && ["succeeded", "failed"].includes(x.statut));
    return o ? (await api(`/v1/ordres/${o.id}`)).corps : null;
  }, 90000, 1000, "résultat signé de la première modification");
  verifier(ordre1.statut === "failed" && ordre1.resultat?.config?.restored === true && ordre1.resultat.config.reload === null && /test refusé/.test(ordre1.resultat.reason ?? ""),
    `échec signé : test refusé, ancien contenu remis, rien rechargé (${ordre1.resultat?.reason})`);
  verifier((ordre1.resultat?.config?.test?.tail ?? []).some((l) => /test failed/.test(l)), "c'est bien nginx -t qui a refusé (sa sortie est dans le résultat signé)");
  verifier(readFileSync(conf, "utf-8") === AVANT && /X-Kantama: avant/.test(entete()), "fichier remis à l'identique ; nginx sert toujours l'ancienne configuration");
  await cliquer("Fermer|×").catch(() => undefined);

  etape("Modification valable : signée, vue par le conteneur (même fichier), rechargée");
  await aller(`/projets/${PROJET}/fichiers`);
  await jusqua(() => lireBouton("securite"), 10000, 250, "bouton Lire");
  await voir("X-Kantama avant");
  await cliquer("^Modifier");
  await remplir("Contenu de", "add_header X-Kantama apres always;\n");
  await cliquer("^Préparer la modification");
  await voir("Contenu signé");
  await cliquer("^Signer et ");
  const ordre2 = await jusqua(async () => {
    const l = (await api("/v1/ordres")).corps ?? [];
    const o = l.find((x) => x.action === "core.config.apply" && x.id !== ordre1.id && ["succeeded", "failed"].includes(x.statut));
    return o ? (await api(`/v1/ordres/${o.id}`)).corps : null;
  }, 90000, 1000, "résultat signé de la seconde modification");
  verifier(ordre2.statut === "succeeded" && ordre2.resultat?.config?.phase === "reloaded" && ordre2.resultat.config.after === ordre2.resultat.config.wanted,
    `réussite signée : écrit, testé, rechargé ; empreinte relue = empreinte signée (${ordre2.resultat?.reason ?? ordre2.resultat?.config?.phase})`);
  verifier(dc("exec", "-T", "nginx", "cat", "/etc/nginx/conf.d/securite.conf").stdout.trim() === "add_header X-Kantama apres always;", "le conteneur voit le nouveau contenu (écrit en place)");
  await jusqua(() => /X-Kantama: apres/.test(entete()), 20000, 500, "nginx sert le nouvel en-tête");
  verifier(true, "nginx rechargé : X-Kantama: apres");
  await capturer("fichiers-resultat");
  const j = ((await api("/v1/journal?derniers=100")).corps ?? []).filter((e) => e.type === "config.lu");
  verifier(j.length >= 3 && !JSON.stringify(j).includes("Bearer"), `journal : ${j.length} lectures inscrites, sans contenu`);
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
