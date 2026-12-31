// Essai du lot N1 (ressources de l'hôte), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + VRAI agent Linux dans un conteneur jetable, qui lit le VRAI /proc de l'hôte
//   Docker par un montage en lecture seule (--hote-racine /host).
//
//   pnpm build && node outils/hote_navigateur.mjs AGENT_LINUX DOSSIER_CAPTURES
//   (AGENT_LINUX : `GOOS=linux CGO_ENABLED=0 go build -o … ./cmd/kantama` depuis agent/)
//
// Parcours : espace par passkey, agent enrôlé (conteneur busybox), relevés de l'hôte toutes les 5 s ; page Serveur : processeur,
// mémoire, charge, disques réels, réseau, prévision qui dit « pas assez de mesures » ; seuils enregistrés par le formulaire (journal),
// valeur hors bornes refusée au champ ; alerte « disque » cohérente avec le relevé (seuil abaissé sous l'occupation réelle) ; vue
// téléphone. Retire à la fin le conteneur et la base.

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, PY, SERVEUR, SUFFIXE, attendre, demarrerServeurs, etape, jusqua, lancer, ouvrirNavigateur, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/hote_navigateur.mjs AGENT_LINUX DOSSIER_CAPTURES");
  process.exit(2);
}
const ESSAI = SUFFIXE || "nav";
const BASE = suffixer("kantama_hote");
const ESPACE = "hote";
const PROJET = "essai-hote";
const CONTENEUR = `kantama-essai-hote-${ESSAI}`;
const docker = (...a) => spawnSync("docker", a, { encoding: "utf-8" });
const dossier = mkdtempSync(join(tmpdir(), "kantama-hote-nav-"));

function nettoyer() {
  docker("rm", "-f", CONTENEUR);
  docker("rm", "-f", `${CONTENEUR}-enrol`);
  spawnSync(PY, ["-c", `import asyncio, asyncpg
async def m():
    a = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/kantama")
    await a.execute("DROP DATABASE IF EXISTS ${BASE} WITH (FORCE)")
    await a.close()
asyncio.run(m())`]);
}

let nav;
async function main() {
  if (docker("inspect", CONTENEUR).status === 0) throw new Error(`un conteneur « ${CONTENEUR} » existe déjà : essai annulé pour ne pas y toucher`);
  etape("Central, console, navigateur ; agent Linux copié dans un dossier monté");
  copyFileSync(AGENT, join(dossier, "kantama"));
  writeFileSync(join(dossier, "kantama.yaml"), `version: 1\nproject: {name: ${PROJET}, label: Essai serveur}\nenvironments: [production]\n`);
  const central = await demarrerServeurs(BASE, { journal: process.env.KANTAMA_DEBUG ? "info" : "warning" });
  const port = new URL(central).port;
  const depuisConteneur = `http://host.docker.internal:${port}`;
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const ev = (js) => cdp.eval(js);
  const api = (chemin, methode = "GET", corps) =>
    ev(`fetch(${JSON.stringify(chemin)}, { method: ${JSON.stringify(methode)}, headers: { 'Content-Type': 'application/json' }${corps ? `, body: ${JSON.stringify(JSON.stringify(corps))}` : ""} }).then(async (r) => ({ statut: r.status, corps: await r.json().catch(() => null) }))`);
  const vue = async () => (await api(`/v1/projets/${PROJET}/hote?fenetre=900`)).corps;

  etape("Espace par passkey, agent enrôlé depuis un conteneur Linux");
  await aller("/inscription");
  await remplir("Adresse", ESPACE);
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "hote@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => ev("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await jusqua(() => ev(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "parcours d'ajout de serveur ouvert");
  const code = await jusqua(() => ev("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code d'enrôlement");
  const monter = ["-v", `${dossier.replace(/\\/g, "/")}:/k`, "--add-host", "host.docker.internal:host-gateway"];
  const enrol = lancer("docker", ["run", "--rm", "--name", `${CONTENEUR}-enrol`, ...monter, "busybox:1.37.0", "/k/kantama", "agent", "enroler", "--central", depuisConteneur, "--code", code, "--dossier", "/k/etat"]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 30000, 200, "empreinte");
  await voir(empreinte.split(" ")[0]);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  // L'hôte Docker monté en lecture seule sur /host : l'agent y lit /proc et interroge chaque disque (statfs).
  lancer("docker", ["run", "--rm", "--name", CONTENEUR, ...monter, "-v", "/:/host:ro", "busybox:1.37.0", "/k/kantama", "agent", "connecter", "--central", depuisConteneur,
    "--manifeste", "/k/kantama.yaml", "--dossier", "/k/etat", "--hote-racine", "/host", "--mesures", "5s", "--sondes", "0", "--sauvegardes", "0", "--connecteurs", "0",
    "--derive", "0", "--port-http", "0", "--port-https", "0"]);
  const v1 = await jusqua(async () => {
    const x = await vue();
    return x?.releve && x.releve.cpu !== null && x.releve.disks.length ? x : null;
  }, 90000, 1000, "premier relevé de l'hôte");
  const r = v1.releve;
  verifier(r.cores > 0 && r.mem_total > 0 && r.mem_pct > 0 && r.mem_pct < 100, `mémoire et cœurs réels (${r.cores} cœurs, ${Math.round(r.mem_total / 2 ** 20)} Mio, ${r.mem_pct} %)`);
  verifier(r.disks.every((d) => d.mount.startsWith("/") && d.total > 0 && d.used_pct >= 0 && d.used_pct <= 100), `disques réels relevés par statfs (${r.disks.map((d) => `${d.mount} ${d.used_pct} %`).join(", ")})`);
  verifier(!r.disks.some((d) => /^(\/proc|\/sys|\/dev|\/run)/.test(d.mount)) && !r.unavailable, "aucun système de fichiers virtuel, relevé disponible");
  verifier(r.cpu >= 0 && r.cpu <= 100 && r.load1 >= 0 && r.uptime > 0, `processeur ${r.cpu} %, charge ${r.load1}, démarré depuis ${r.uptime} s`);
  verifier(v1.previsions[r.disks[0].mount]?.etat === "insuffisant", "prévision : « pas assez de mesures », rien d'estimé");

  etape("Page Serveur du projet");
  await jusqua(async () => (await vue()).series.some((s) => s.cle === "h_cpu" && s.moy.filter((x) => x !== null).length >= 1), 30000, 1000, "séries");
  await aller(`/projets/${PROJET}/serveur`);
  await voir("Processeur");
  await voir("Mémoire installée");
  await voir(r.disks[0].mount === "/" ? "Point de montage" : r.disks[0].mount);
  await voir("pas assez de mesures");
  const texte = await ev("document.body.innerText");
  verifier(/relevé il y a \d+ s/.test(texte), "âge du relevé affiché");
  verifier((await ev("document.querySelectorAll('tr[data-disque]').length")) === r.disks.length, "une ligne par disque relevé");
  verifier(await ev("[...document.querySelectorAll('a')].some((a) => /\\/serveur$/.test(a.getAttribute('href') || '') && /Serveur/.test(a.innerText))"), "entrée « Serveur » dans le menu du projet");
  await capturer("serveur");

  etape("Seuils : refus au champ, enregistrement, alerte cohérente avec le relevé");
  await remplir("Disque · panne", "55");
  await remplir("Disque · alerte", "60");
  await cliquer("^Enregistrer$");
  await voir("le seuil de panne du disque doit dépasser celui d.alerte");
  await capturer("seuils-refus");
  // Seuil d'alerte juste sous l'occupation du disque le plus plein : l'alerte « disque » doit s'ouvrir au relevé suivant.
  const plein = [...r.disks].sort((a, b) => b.used_pct - a.used_pct)[0];
  const seuil = Math.max(50, Math.floor(plein.used_pct) - 1);
  await remplir("Disque · panne", "100");
  await remplir("Disque · alerte", String(seuil));
  await cliquer("^Enregistrer$");
  await jusqua(async () => (await vue()).seuils.disque === seuil, 15000, 300, "seuil enregistré");
  const journal = (await api("/v1/journal?derniers=50")).corps;
  verifier(journal.some((e) => e.type === "hote.seuils"), "seuils inscrits au journal chaîné");
  if (plein.used_pct >= seuil) {
    // Seuil de panne à 100 % : au relevé suivant, l'alerte du disque est ouverte en gravité « alerte » (une panne ouverte avec les
    // seuils par défaut est atténuée, pas fermée).
    const a = await jusqua(async () => (await vue()).alertes.find((x) => x.titre.includes(`disque ${plein.mount}`) && x.gravite === "alerte"), 30000, 1000, "alerte disque");
    verifier(!!a, `alerte « ${a.titre} » en gravité « alerte » au relevé suivant`);
    await aller(`/projets/${PROJET}/serveur`);
    await voir(`disque ${plein.mount} à`);
  } else {
    verifier((await vue()).alertes.length === 0, `disque le plus plein à ${plein.used_pct} % (< 50 %, seuil minimal) : aucune alerte, comme attendu`);
  }
  await capturer("seuils-alerte");
  // Retour aux valeurs par défaut.
  await cliquer("^Valeurs par défaut$");
  await jusqua(async () => (await vue()).seuils.disque === 85, 15000, 300, "défauts");
  verifier(true, "valeurs par défaut rétablies");

  etape("Vue téléphone");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await aller(`/projets/${PROJET}/serveur`);
  await voir("Processeur");
  const deborde = await ev("document.documentElement.scrollWidth > window.innerWidth + 1");
  verifier(!deborde, "aucun défilement horizontal au téléphone");
  await capturer("serveur-telephone");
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
