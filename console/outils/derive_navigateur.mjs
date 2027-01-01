// Essai du lot K (dérive et conformité), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (deux passkeys virtuelles) + VRAI agent + vrai Git + vrai Docker (compose busybox, kamal-proxy).
//
//   pnpm build && node outils/derive_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES
//
// Parcours : espace (PC et téléphone), agent enrôlé, formule Entreprise ; déploiement signé du service « app » : l'écran
// Dérive dit « Conforme à l'état signé ». Puis des gestes `docker` à la main : `docker restart` du service compose, conteneur
// de l'app relancé sous le même nom avec une autre image → l'agent signe les écarts, l'alerte s'ouvre. « Reprendre l'état
// signé » prépare le redéploiement du commit signé : relu et signé, il clôt les dérives de l'app. « Accepter comme nouvelle
// référence » (deux appareils) clôt le redémarrage. Enfin, rapport de conformité généré, page imprimable, JSON vérifié par
// le vérificateur publié, hors ligne. Retire à la fin le projet compose, les conteneurs, les images, le proxy et le réseau.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, CONSOLE, PY, SUFFIXE, attendre, demarrerServeurs, enfants, etape, jusqua, lancer, ouvrirNavigateur, portAuHasard, SERVEUR, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/derive_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const ESSAI = SUFFIXE || "nav";
const PROJET_COMPOSE = `kantama-essai-${ESSAI}-drv`;
const PROXY = `kantama-proxy-${ESSAI}`;
const RESEAU = `kantama-${ESSAI}`;
const IMAGE_MANUELLE = `kantama-essai-manuel-${ESSAI}:1`;
const BASE = suffixer("kantama_derive");
const ESPACE = "derive";
const PROJET = "essai-derive";
const VERIFICATEUR = resolve(CONSOLE, "..", "docs", "ecrans", "site", "verifier_export.py");

const docker = (...a) => spawnSync("docker", a, { encoding: "utf-8" });
function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf-8", ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} : ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}
const dossier = mkdtempSync(join(tmpdir(), "kantama-derive-nav-"));
const compose = join(dossier, "compose.yml");

function depotGit() {
  const d = join(dossier, "depot");
  const g = (...a) => sh("git", ["-C", d, "-c", "user.name=Ibrahima D.", "-c", "user.email=essai@kantama.test", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...a]);
  mkdirSync(join(d, "app", "www"), { recursive: true });
  sh("git", ["init", "--quiet", "--initial-branch", "main", d]);
  writeFileSync(join(d, "app", "Dockerfile"), 'FROM busybox:1.37.0\nCOPY www /www\nCMD ["httpd", "-f", "-p", "8080", "-h", "/www"]\n');
  writeFileSync(join(d, "app", "www", "up"), "ok\n");
  g("add", ".");
  g("commit", "--quiet", "-m", "vitrine : première page");
  return { d, v1: g("rev-parse", "HEAD") };
}

function nettoyer() {
  docker("compose", "-f", compose, "down", "-t", "0", "--remove-orphans");
  for (const id of (docker("ps", "-aq", "--filter", `label=kantama.projet=${PROJET}`).stdout || "").split(/\s+/).filter(Boolean)) docker("rm", "-f", id);
  for (const id of (docker("images", "-q", "--filter", `label=kantama.projet=${PROJET}`).stdout || "").split(/\s+/).filter(Boolean)) docker("image", "rm", "-f", id);
  docker("image", "rm", "-f", IMAGE_MANUELLE);
  docker("rm", "-f", PROXY);
  docker("network", "rm", RESEAU);
  docker("volume", "rm", `${PROXY}-config`);
}

/** Signe l'ordre `id` DANS LA PAGE, avec l'authentificateur branché (même chemin que le tiroir, sans l'interface). */
async function signerDansPage(id) {
  const b = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  const v = (x) => btoa(String.fromCharCode(...new Uint8Array(x))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const o = await (await fetch(`/v1/ordres/${encodeURIComponent(id)}`)).json();
  const c = await navigator.credentials.get({ publicKey: { challenge: b(o.defi), rpId: location.hostname, userVerification: "required" } });
  const r = c.response;
  const credential = {
    id: c.id, rawId: v(c.rawId), type: c.type, clientExtensionResults: {},
    response: { clientDataJSON: v(r.clientDataJSON), authenticatorData: v(r.authenticatorData), signature: v(r.signature), userHandle: r.userHandle ? v(r.userHandle) : null },
  };
  const rep = await fetch(`/v1/ordres/${encodeURIComponent(id)}/approbations`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ credential }) });
  return { statut: rep.status, corps: await rep.json() };
}

let nav;
async function main() {
  if ((docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim()) {
    throw new Error(`le projet compose « ${PROJET_COMPOSE} » existe déjà : essai annulé pour ne pas y toucher`);
  }
  if (docker("inspect", PROXY).status === 0) throw new Error(`un conteneur « ${PROXY} » existe déjà : essai annulé pour ne pas y toucher`);
  etape(`Dépôt Git, projet compose « ${PROJET_COMPOSE} », central, console, navigateur`);
  const { d: depot, v1 } = depotGit();
  writeFileSync(compose, `name: ${PROJET_COMPOSE}\nservices:\n  outil:\n    image: busybox:1.37.0\n    command: [sleep, "86400"]\n    restart: unless-stopped\n`);
  const up = docker("compose", "-f", compose, "up", "-d", "--quiet-pull");
  if (up.status !== 0) throw new Error(up.stderr);
  const port = await portAuHasard();
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(
    manifeste,
    `version: 1
project: {name: ${PROJET}, label: Essai dérive}
environments: [production]
services:
  - {name: outil, kind: compose, compose: compose.yml}
  - name: web
    kind: app
    deploy: {repo: ${JSON.stringify(depot.replace(/\\/g, "/"))}, branch: main, context: app, port: 8080, health: /up, hosts: {production: [web.${ESSAI}.kantama.test]}}
`,
  );
  const central = await demarrerServeurs(BASE, { journal: process.env.KANTAMA_DEBUG ? "info" : "warning", envCentral: { KANTAMA_SURVEILLANCE_S: "2" } });
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const ev = (js) => cdp.eval(js);
  const api = (chemin, methode = "GET", corps) =>
    ev(`fetch(${JSON.stringify(chemin)}, { method: ${JSON.stringify(methode)}, headers: { 'Content-Type': 'application/json' }${corps ? `, body: ${JSON.stringify(JSON.stringify(corps))}` : ""} }).then(async (r) => ({ statut: r.status, corps: await r.json().catch(() => null) }))`);
  const derive = async () => (await api(`/v1/projets/${PROJET}/derive`)).corps;
  const texteTiroir = () => ev("(document.querySelector('.ti') || document.body).innerText");
  const fermer = async () => {
    await ev("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await attendre(400);
  };
  // Deux appareils du propriétaire (PC, téléphone), un seul authentificateur branché à la fois.
  const opts = { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true };
  const cles = { pc: [], tel: [] };
  let branche = null;
  let idBranche = null;
  async function utiliser(ap) {
    if (branche === ap) return;
    if (idBranche) {
      cles[branche] = (await cdp.envoyer("WebAuthn.getCredentials", { authenticatorId: idBranche })).credentials;
      await cdp.envoyer("WebAuthn.removeVirtualAuthenticator", { authenticatorId: idBranche });
    }
    ({ authenticatorId: idBranche } = await cdp.envoyer("WebAuthn.addVirtualAuthenticator", { options: { ...opts, transport: ap === "pc" ? "internal" : "usb" } }));
    for (const credential of cles[ap]) await cdp.envoyer("WebAuthn.addCredential", { authenticatorId: idBranche, credential });
    branche = ap;
  }
  await cdp.envoyer("WebAuthn.disable");
  await cdp.envoyer("WebAuthn.enable", { enableUI: false });
  await utiliser("pc");
  const signer = async (id) => {
    const r = await ev(`(${signerDansPage.toString()})(${JSON.stringify(id)})`);
    if (r.statut !== 200) throw new Error(`signature de ${id} : ${r.statut} ${JSON.stringify(r.corps)}`);
    return r.corps;
  };
  const fini = (id, delai = 240000) =>
    jusqua(async () => {
      const o = (await api(`/v1/ordres/${id}`)).corps;
      return ["succeeded", "failed", "refused"].includes(o?.statut) ? o : null;
    }, delai, 500, `ordre ${id} traité par l'agent`);

  etape("Espace par passkey (PC), second appareil (téléphone), agent enrôlé avec les deux, formule Entreprise");
  await aller("/inscription");
  await remplir("Adresse", ESPACE);
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "derive@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => ev("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await aller("/appareils");
  await cliquer("^Ajouter un appareil$");
  await voir("Ajouter un appareil de confiance");
  await remplir("Nom de l.appareil", "iPhone · Face ID");
  await utiliser("tel");
  await cliquer("^Créer la passkey$");
  await voir("Les agents ne le connaissent pas encore");
  await utiliser("pc");
  await fermer();
  await aller("/agents");
  await jusqua(() => ev(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "parcours d'ajout de serveur ouvert");
  const code = await jusqua(() => ev("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code d'enrôlement");
  const etatAgent = join(dossier, "agent");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", central, "--code", code, "--dossier", etatAgent]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await voir(empreinte.split(" ")[0]);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  verifier((enrol.sortie.match(/PC HP|iPhone/g) || []).length >= 2, "la liste de confiance remise à l'agent porte les deux appareils du propriétaire");
  const f = spawnSync(PY, [join(SERVEUR, "outils", "formule.py"), "changer", ESPACE, "entreprise", "--raison", "essai du lot K"], {
    cwd: SERVEUR, encoding: "utf-8", env: { ...process.env, KANTAMA_BASE_URL: `postgresql+asyncpg://kantama:kantama@127.0.0.1:5510/${BASE}`, PYTHONIOENCODING: "utf-8" },
  });
  if (f.status !== 0) throw new Error(f.stderr);
  const agent = lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etatAgent, "--derive", "3s", "--derive-confirmation", "1s",
    "--sondes", "0", "--mesures", "0", "--sauvegardes", "0", "--connecteurs", "0", "--proxy-nom", PROXY, "--reseau", RESEAU, "--port-http", String(port), "--port-https", "0"],
  { env: { ...process.env, KANTAMA_ESSAI: ESSAI } });
  const v0 = await jusqua(async () => {
    const x = await derive();
    return x?.surveille && x.derniere_verification ? x : null;
  }, 60000, 500, "agent annoncé, dérive surveillée");
  verifier(v0.reference?.origin === "initial" && v0.attestation?.verifiee && v0.ouvertes.length === 0, "référence initiale prise par l'agent, attestation signée revérifiée, aucune dérive");

  etape("Déploiement signé du service « app » : aucune dérive ensuite");
  const prep = await api("/v1/ordres/preparation", "POST", { projet: PROJET, env: "production", action: "core.deploy", params: { service: "web", commit: v1 } });
  if (prep.statut !== 201) throw new Error(`préparation du déploiement : ${prep.statut} ${JSON.stringify(prep.corps)}`);
  await signer(prep.corps.id);
  const dep = await fini(prep.corps.id);
  verifier(dep.statut === "succeeded", `déploiement exécuté par l'agent (${dep.statut}${dep.resultat?.reason ? ` : ${dep.resultat.reason}` : ""})`);
  const apresDep = Math.floor(Date.now() / 1000) + 1;
  await attendre(1100);
  const demande = await api(`/v1/projets/${PROJET}/derive/verification`, "POST", {});
  verifier(demande.statut === 202, "« Vérifier maintenant » : passage demandé à l'agent");
  const v1d = await jusqua(async () => {
    const x = await derive();
    return x.derniere_verification > apresDep ? x : null;
  }, 60000, 500, "passage de l'agent après le déploiement");
  verifier(v1d.ouvertes.length === 0 && v1d.sujets.some((s) => s.subject === "app/production/web" && s.commit === v1), "après le déploiement signé : aucune dérive, la référence porte le commit signé");
  await aller(`/projets/${PROJET}/derive`);
  await voir("Conforme à l.état signé");
  await voir("Images en service");
  verifier(/aucun outil déclaré/.test(await ev("document.body.innerText")), "images en service, sans analyse inventée (aucun outil local déclaré)");
  await capturer("derive-conforme");

  etape("Gestes à la main : `docker restart` du service compose, conteneur de l'app relancé avec une autre image");
  const outil = docker("ps", "-q", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`, "--filter", "label=com.docker.compose.service=outil").stdout.trim();
  const app = v1d.sujets.find((s) => s.subject === "app/production/web")?.container ?? (await api(`/v1/projets/${PROJET}`)).corps.deploiements[0].current.conteneur;
  sh("docker", ["restart", "-t", "0", outil]);
  sh("docker", ["commit", app, IMAGE_MANUELLE]);
  sh("docker", ["rm", "-f", app]);
  sh("docker", ["run", "-d", "--name", app, "--network", RESEAU, "--restart", "unless-stopped", "--label", `kantama.projet=${PROJET}`, "--label", "kantama.env=production",
    "--label", "kantama.service=web", IMAGE_MANUELLE]);
  const v2 = await jusqua(async () => {
    const x = await derive();
    const c = x.ouvertes.map((d) => `${d.sujet}:${d.controle}`).sort().join(" ");
    return c.includes("app/production/web:image") && c.includes("compose/outil:restart") ? x : null;
  }, 90000, 500, "dérives signées par l'agent");
  verifier(true, `dérives constatées : ${v2.ouvertes.map((d) => `${d.sujet} · ${d.controle}`).join(", ")}`);
  const image = v2.ouvertes.find((d) => d.sujet === "app/production/web" && d.controle === "image");
  verifier(image.attendu.commit === v1 && image.reprise?.params.commit === v1, "l'avis signé désigne le commit signé ; « Reprendre l'état signé » le redéploierait");
  const alerte = await jusqua(async () => (await api("/v1/alertes?etat=actives")).corps.alertes.find((a) => a.regle === "derive"), 30000, 500, "alerte « derive »");
  verifier(/^Dérive · /.test(alerte.titre) && alerte.gravite === "alerte", `alerte : « ${alerte.titre} »`);
  await aller(`/projets/${PROJET}/derive`);
  await jusqua(() => ev("!!document.querySelector('[data-sujet=\"app/production/web\"][data-controle=\"image\"]')"), 20000, 300, "dérive de l'image affichée");
  await ev("document.querySelector('[data-sujet=\"app/production/web\"][data-controle=\"image\"]').click()");
  await jusqua(() => ev("!!document.querySelector('[data-comparaison]')"), 10000, 200, "comparaison attendu / observé");
  verifier(/État signé/.test(await ev("document.querySelector('[data-comparaison]').innerText")), "comparaison « état signé » / « observé par l'agent »");
  await capturer("derive-ouvertes");

  etape("« Reprendre l'état signé » : redéploiement du commit signé, relu et signé dans le tiroir");
  await ev("document.querySelector('[data-sujet=\"app/production/web\"][data-controle=\"image\"] [data-reprendre]').click()");
  await voir("Sceau de l.ordre");
  const tReprise = await texteTiroir();
  verifier(/core\.deploy/.test(tReprise) && tReprise.includes(v1.slice(0, 12)), "tiroir : core.deploy du commit signé, relu dans les octets");
  await capturer("tiroir-reprise");
  const brouillon = (await api("/v1/ordres")).corps.find((o) => o.action === "core.deploy" && o.statut === "draft");
  verifier(!!brouillon, "l'ordre de reprise attend une signature : rien n'est parti vers l'agent");
  await cliquer("^Signer et ");
  const reprise = await fini(brouillon.id);
  verifier(reprise.statut === "succeeded", "redéploiement signé exécuté par l'agent");
  await fermer();
  const v3 = await jusqua(async () => {
    const x = await derive();
    return x.ouvertes.every((d) => d.sujet !== "app/production/web") ? x : null;
  }, 90000, 500, "dérives de l'app closes");
  const closes = v3.closes.filter((d) => d.sujet === "app/production/web");
  verifier(closes.length >= 2 && closes.every((d) => d.resolution === "order" && d.ordre_id === brouillon.id), "dérives de l'app closes PAR l'ordre signé (avis de fin signés par l'agent)");

  etape("« Accepter comme nouvelle référence » : le redémarrage, deux appareils");
  await aller(`/projets/${PROJET}/derive`);
  await jusqua(() => ev("!!document.querySelector('[data-sujet=\"compose/outil\"] input[type=checkbox]')"), 20000, 300, "dérive du service compose affichée");
  await ev("document.querySelector('[data-sujet=\"compose/outil\"] input[type=checkbox]').click()");
  await cliquer("^Accepter comme nouvelle référence");
  await voir("Dérives acceptées comme nouvelle référence");
  await jusqua(() => ev("/celui que l.agent constate/.test(document.querySelector('[data-derives-signees]')?.innerText || '')"), 15000, 300, "état observé relu");
  verifier(true, "tiroir : dérive désignée relue dans les octets, état observé identique à celui que l'agent constate");
  await capturer("tiroir-acceptation");
  const acc = (await api("/v1/ordres")).corps.find((o) => o.action === "core.drift.accept" && o.statut === "draft");
  verifier(acc?.niveau === "double", "core.drift.accept : deux appareils");
  await fermer();
  await signer(acc.id);
  await utiliser("tel");
  await signer(acc.id);
  await utiliser("pc");
  const accepte = await fini(acc.id);
  verifier(accepte.statut === "succeeded" && accepte.recu.status === "accepted", "acceptation vérifiée et appliquée par l'agent (reçu et résultat signés)");
  const v4 = await jusqua(async () => {
    const x = await derive();
    return x.ouvertes.length === 0 ? x : null;
  }, 60000, 500, "plus aucune dérive ouverte");
  verifier(v4.closes.some((d) => d.sujet === "compose/outil" && d.resolution === "accepted" && d.ordre_id === acc.id), "redémarrage accepté par l'ordre signé");
  await jusqua(async () => !(await api("/v1/alertes?etat=actives")).corps.alertes.some((a) => a.regle === "derive"), 30000, 500, "alertes « derive » résolues");
  verifier(true, "alertes de dérive résolues");
  await aller(`/projets/${PROJET}/derive`);
  await voir("Conforme à l.état signé");
  await voir("Dérives closes");
  await capturer("derive-close");
  await aller("/");
  await jusqua(() => ev(`/aucune/.test(document.querySelector('[data-derive-projet="${PROJET}"]')?.innerText || '')`), 20000, 300, "vue d'ensemble : colonne Dérive");
  verifier(true, "vue d'ensemble : dérive « aucune » pour le projet");

  etape("Rapport de conformité : généré, page imprimable, JSON vérifié hors ligne par le vérificateur publié");
  await aller("/conformite");
  await voir("Générer un rapport");
  await cliquer("^Générer le rapport");
  const idRapport = await jusqua(() => ev("document.querySelector('[data-rapport]')?.dataset.rapport"), 30000, 300, "rapport généré");
  await capturer("conformite");
  const json = await ev(`fetch('/v1/conformite/rapports/${idRapport}?format=json').then(r => r.text())`);
  const r = JSON.parse(json);
  const c = Object.fromEntries(r.constats.map((x) => [x.id, x.valeur]));
  verifier(c.derives.constatees >= 3 && c.derives.closes_par_ordre >= 2 && c.derives.acceptees === 1 && c.derives.ouvertes === 0, `constat « dérives » : ${JSON.stringify(c.derives)}`);
  verifier(c.ordres.total >= 3 && c.revue_acces?.campagnes === 0 && !/mot de passe|whsec_|kscim_|derive@exemple\.com/.test(json), "ordres et signataires ; revue des accès versée (aucune campagne, lot L) ; aucun secret ni e-mail");
  const fichier = join(dossier, "rapport.json");
  writeFileSync(fichier, json, "utf-8");
  const verif = spawnSync("python", ["-I", "-X", "utf8", VERIFICATEUR, fichier], { encoding: "utf-8", env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
  verifier(verif.status === 0 && /Rapport vérifié/.test(verif.stdout), `vérificateur publié : ${(verif.stdout || verif.stderr).trim().split("\n").pop()}`);
  const faux = JSON.parse(json);
  faux.derives.liste[0].avis[0].octets = faux.derives.liste[0].avis[0].octets.replace(/^./, (x) => (x === "e" ? "f" : "e"));
  writeFileSync(fichier, JSON.stringify(faux), "utf-8");
  const verifFaux = spawnSync("python", ["-I", "-X", "utf8", VERIFICATEUR, fichier], { encoding: "utf-8", env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
  verifier(verifFaux.status === 1, "un avis de dérive retouché : le vérificateur le voit");
  await aller(`/v1/conformite/rapports/${idRapport}?format=html`);
  await voir("Rapport de conformité");
  verifier(await ev("!!document.getElementById('kantama-conformite')"), "page imprimable : faits du rapport et JSON exact joint");
  await capturer("rapport-imprimable");

  etape("Téléphone (390 px) : écrans Dérive et Conformité sans défilement horizontal");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  for (const chemin of [`/projets/${PROJET}/derive`, "/conformite"]) {
    await aller(chemin);
    await voir(chemin === "/conformite" ? "Rapports générés" : "Images en service");
    verifier(await ev("document.documentElement.scrollWidth <= window.innerWidth + 1"), `${chemin} à 390 px : pas de défilement horizontal`);
    await capturer(chemin === "/conformite" ? "conformite-telephone" : "derive-telephone");
  }
  verifier(nav.erreursConsole.length === 0, `aucune erreur dans la console du navigateur${nav.erreursConsole.length ? ` : ${nav.erreursConsole.slice(0, 3).join(" | ")}` : ""}`);
  agent.kill();
}

main()
  .catch(async (e) => {
    verifier(false, e.message);
    if (nav) await nav.diagnostic();
    for (const p of enfants) if (/agent/.test(p.spawnargs.join(" "))) console.error(`--- ${p.spawnargs.slice(1, 3).join(" ")}\n${p.sortie.slice(-3000)}`);
    if (process.env.KANTAMA_DEBUG) for (const p of enfants) if (/uvicorn/.test(p.spawnargs.join(" "))) console.error(`--- central\n${p.sortie.slice(-3000)}`);
  })
  .finally(() => {
    for (const p of enfants) if (/agent/.test(p.spawnargs.join(" "))) p.kill();
    nettoyer();
    const reste = (docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim() + (docker("ps", "-aq", "--filter", `label=kantama.projet=${PROJET}`).stdout || "").trim();
    verifier(!reste, `conteneurs de l'essai retirés (${PROJET_COMPOSE}, ${PROJET})`);
    terminer();
  });
