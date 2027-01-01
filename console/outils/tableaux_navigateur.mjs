// Essai du lot N11 (tableaux enregistrés), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + VRAI agent Linux dans un conteneur jetable qui lit le VRAI /proc de l'hôte
//   Docker (--hote-racine /host, relevés toutes les 3 s), comme l'essai du lot N1.
//
//   pnpm build && node outils/tableaux_navigateur.mjs AGENT_LINUX DOSSIER_CAPTURES
//   (AGENT_LINUX : `GOOS=linux CGO_ENABLED=0 go build -o … ./cmd/kantama` depuis agent/)
//
// Parcours : espace par passkey (Solo), agent enrôlé ; page Tableaux : un tableau composé dans l'éditeur (processeur et mémoire, un
// disque), enregistré, tracé avec les vraies mesures ; une série non gardée refusée ; la limite de Solo (3) atteinte : « Nouveau
// tableau » se grise, la création est refusée (402), la modification reste permise ; retrait. Retire à la fin le conteneur et la base.

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, PY, SUFFIXE, attendre, demarrerServeurs, etape, jusqua, lancer, ouvrirNavigateur, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/tableaux_navigateur.mjs AGENT_LINUX DOSSIER_CAPTURES");
  process.exit(2);
}
const ESSAI = SUFFIXE || "nav";
const BASE = suffixer("kantama_tableaux");
const PROJET = "essai-tableaux";
const CONTENEUR = `kantama-tableaux-${ESSAI}`;
const dossier = mkdtempSync(join(tmpdir(), "kantama-tableaux-nav-"));
const docker = (...a) => spawnSync("docker", a, { encoding: "utf-8" });

function nettoyer() {
  docker("rm", "-f", CONTENEUR, `${CONTENEUR}-enrol`);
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
  writeFileSync(join(dossier, "kantama.yaml"), `version: 1\nproject: {name: ${PROJET}, label: Essai tableaux}\nenvironments: [production]\n`);
  const central = await demarrerServeurs(BASE, { journal: process.env.KANTAMA_DEBUG ? "info" : "warning" });
  const depuisConteneur = `http://host.docker.internal:${new URL(central).port}`;
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const ev = (js) => cdp.eval(js);
  const api = (chemin, methode = "GET", corps) =>
    ev(`fetch(${JSON.stringify(chemin)}, { method: ${JSON.stringify(methode)}, headers: { 'Content-Type': 'application/json' }${corps ? `, body: ${JSON.stringify(JSON.stringify(corps))}` : ""} }).then(async (r) => ({ statut: r.status, corps: await r.json().catch(() => null) }))`);

  etape("Espace par passkey, agent enrôlé depuis un conteneur Linux");
  await aller("/inscription");
  await remplir("Adresse", "tableaux");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "tableaux@exemple.com");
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
  lancer("docker", ["run", "--rm", "--name", CONTENEUR, ...monter, "-v", "/:/host:ro", "busybox:1.37.0", "/k/kantama", "agent", "connecter", "--central", depuisConteneur,
    "--manifeste", "/k/kantama.yaml", "--dossier", "/k/etat", "--hote-racine", "/host", "--mesures", "3s", "--sondes", "0", "--sauvegardes", "0", "--connecteurs", "0",
    "--derive", "0", "--securite", "0", "--port-http", "0", "--port-https", "0"]);
  const v = await jusqua(async () => {
    const x = (await api(`/v1/projets/${PROJET}/tableaux`)).corps;
    return x?.series?.some((s) => s.cle === "h_cpu") && x.series.some((s) => s.cle === "h_disk") ? x : null;
  }, 90000, 1000, "séries de l'hôte gardées par le central");
  const disque = v.series.find((s) => s.cle === "h_disk");
  verifier(v.limite === 3 && v.usage === 0, `catalogue : ${v.series.length} séries gardées (dont ${disque.libelle}) ; Solo : 3 tableaux`);

  etape("Composer un tableau dans l'éditeur, l'enregistrer, le voir tracé");
  await aller(`/projets/${PROJET}/tableaux`);
  await voir("Aucun tableau");
  await cliquer("^Nouveau tableau");
  await remplir("Nom", "Production");
  await cliquer("^Ajouter un panneau");
  await remplir("Titre du panneau 1", "Processeur et mémoire");
  await remplir("Série 1 du panneau 1", "h_cpu|");
  await cliquer("^Ajouter une série");
  await remplir("Série 2 du panneau 1", "h_mem|");
  await cliquer("^Ajouter un panneau");
  await remplir("Titre du panneau 2", "Disque");
  await remplir("Série 1 du panneau 2", `h_disk|${disque.etiquette}`);
  await capturer("tableaux-editeur");
  await cliquer("^Enregistrer");
  await voir("Processeur et mémoire");
  const t = (await api(`/v1/projets/${PROJET}/tableaux`)).corps.tableaux[0];
  verifier(t?.nom === "Production" && t.panneaux.length === 2 && t.panneaux[0].series.length === 2, "tableau enregistré : 2 panneaux, 3 séries");
  await jusqua(async () => (await api(`/v1/projets/${PROJET}/tableaux/${t.id}/donnees`)).corps.panneaux.every((p) => p.series.every((s) => s.valeurs.some((x) => x !== null))), 30000, 1000, "valeurs");
  await jusqua(() => ev("document.querySelectorAll('[data-tableau] svg').length >= 2"), 30000, 500, "graphes tracés");
  const d = (await api(`/v1/projets/${PROJET}/tableaux/${t.id}/donnees`)).corps;
  const cpu = d.panneaux[0].series[0];
  verifier(cpu.valeurs.length === 60 && cpu.valeurs.filter((x) => x !== null).length >= 1 && cpu.valeurs.includes(null), `processeur réel tracé (${cpu.valeurs.filter((x) => x !== null).length} cases mesurées, les autres vides)`);
  await capturer("tableaux-trace");

  etape("Série non gardée refusée ; limite de Solo ; modification et retrait");
  const refus = await api(`/v1/projets/${PROJET}/tableaux`, "POST", { nom: "x", fenetre: 3600, panneaux: [{ titre: "x", series: [{ cle: "prom", etiquette: "pile/inconnue" }] }] });
  verifier(refus.statut === 422, "série que le central ne garde pas : refusée (422)");
  for (const n of ["Deux", "Trois"]) await api(`/v1/projets/${PROJET}/tableaux`, "POST", { nom: n, fenetre: 3600, panneaux: [] });
  const quatre = await api(`/v1/projets/${PROJET}/tableaux`, "POST", { nom: "Quatre", fenetre: 3600, panneaux: [] });
  verifier(quatre.statut === 402 && quatre.corps?.detail?.ressource === "tableaux", "quatrième tableau refusé en Solo (402)");
  await aller(`/projets/${PROJET}/tableaux`);
  await voir("3 sur 3 dans l'espace");
  verifier(await ev("[...document.querySelectorAll('button')].some((b) => /Nouveau tableau/.test(b.innerText) && b.disabled)"), "« Nouveau tableau » grisé à la limite");
  await cliquer("^Modifier");
  await remplir("Nom", "Production (24 h)");
  await remplir("Fenêtre", "86400");
  await cliquer("^Enregistrer");
  await voir("Production \\(24 h\\)");
  verifier(true, "modification permise à la limite");
  await cliquer("^Modifier");
  await cliquer("^Retirer le tableau");
  await jusqua(async () => (await api(`/v1/projets/${PROJET}/tableaux`)).corps.usage === 2, 15000, 500, "retrait");
  const j = ((await api("/v1/journal?derniers=100")).corps ?? []).filter((e) => e.type.startsWith("tableau."));
  verifier(j.some((e) => e.type === "tableau.modifie") && j.some((e) => e.type === "tableau.retire"), `journal : ${j.length} événements de tableau`);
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
