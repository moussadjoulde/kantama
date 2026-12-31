// Essai de la barre latérale d'un projet, DANS UN VRAI NAVIGATEUR : console + central + Chrome (passkey virtuelle)
// + vrai agent + projet compose busybox décrit par le manifeste d'exemple (exemples/kaloum-shop.kantama.yaml,
// sondes réécrites vers un service local : aucune vraie adresse n'est jamais appelée).
//
//   pnpm build && node outils/barre_projet_navigateur.mjs AGENT DOSSIER_CAPTURES
//
// Parcours, en thème sombre puis de jour : chaque onglet du projet ouvert par un CLIC dans la barre (entrées
// principales, puis entrées des sous-listes : Activité, Coûts, Erreurs signalées, Tâches planifiées), menu
// réduit puis déplié ; à 390 px, le tiroir du téléphone ouvert sur chaque onglet. À chaque écran : une capture
// et des contrôles stables :
//   - une seule entrée principale active, et c'est celle de l'onglet ouvert ; au plus une entrée active dans
//     sa sous-liste ;
//   - aucune entrée écrasée : chaque entrée garde sa hauteur (31 px, 27 px dans une sous-liste) quel que soit
//     le nombre d'entrées ouvertes ;
//   - aucun texte qui déborde de son entrée, aucun défilement horizontal de la barre ;
//   - la largeur utile de la barre ne bouge pas d'un onglet à l'autre (pas de saut à l'apparition d'une
//     barre de défilement) ; les entrées principales gardent leur place horizontale ;
//   - à 900 px de haut, la barre entière ne défile pas et garde sa hauteur : une longue sous-liste défile
//     en elle-même ;
//   - le pied de la barre (Retours, Réduire le menu) reste joignable par le défilement de la barre ;
//   - au téléphone : le tiroir tient dans l'écran, défile s'il le faut, jamais à l'horizontale ; il montre
//     les onglets du projet ouvert, l'onglet courant actif.

import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, CONSOLE, attendre, demarrerServeurs, etape, jusqua, lancer, ouvrirNavigateur, portAuHasard, SUFFIXE, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/barre_projet_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const PROJET_COMPOSE = `kantama-essai-${SUFFIXE || "nav"}-barre`;
const docker = (...a) => spawnSync("docker", a, { encoding: "utf-8" });
const dossier = mkdtempSync(join(tmpdir(), "kantama-barre-nav-"));
// Le projet de l'exemple prend le suffixe de l'essai : l'agent ne confond jamais ses conteneurs avec ceux d'un
// vrai projet « kaloum-shop » déployé sur la machine.
const PROJET = `kaloum-shop-${SUFFIXE || "nav"}`;
const BASE = `/projets/${PROJET}`;

// Onglets du projet : [texte de l'entrée cliquée, chemin attendu, entrée principale qui doit être active, parent
// dont la sous-liste porte l'entrée (sous-onglets)].
const ONGLETS = [
  ["Architecture", "/architecture", "Architecture"],
  ["Observer", "/observer", "Observer"],
  ["Journaux", "/journaux", "Journaux"],
  ["Actions", "/actions", "Actions"],
  ["Procédures", "/procedures", "Procédures"],
  ["Déploiements", "/deploiements", "Déploiements"],
  ["Variables", "/variables", "Variables"],
  ["Dérive", "/derive", "Dérive"],
  ["Sauvegardes", "/sauvegardes", "Sauvegardes"],
  ["Réglages", "/reglages", "Réglages"],
  ["Vue du projet", "", "Vue du projet"],
  ["Activité", "/activite", "Vue du projet", "sous"],
  ["Coûts", "/couts", "Vue du projet", "sous"],
  ["Observer", "/observer", "Observer"],
  ["Erreurs signalées", "/erreurs", "Observer", "sous"],
  ["Sauvegardes", "/sauvegardes", "Sauvegardes"],
  ["Tâches planifiées", "/taches", "Tâches planifiées"],
  ["Actions", "/actions", "Actions"],
];

// Mesure de la barre de l'ordinateur (dans la page).
const MESURE = `(() => {
  const n = document.querySelector('.gx-n');
  if (!n) return null;
  const nom = (a) => a.innerText.trim().replace(/\\s+/g, ' ');
  const principales = [...n.querySelectorAll(':scope > a')];
  const sous = [...n.querySelectorAll('.gx-sl a')];
  const rn = n.getBoundingClientRect();
  return {
    actives: principales.filter((a) => a.classList.contains('on')).map(nom),
    sousActives: sous.filter((a) => a.classList.contains('on')).map(nom),
    ecrasees: principales.filter((a) => Math.abs(a.getBoundingClientRect().height - 31) > 0.5).map((a) => nom(a) + ' : ' + a.getBoundingClientRect().height.toFixed(1))
      .concat(sous.filter((a) => Math.abs(a.getBoundingClientRect().height - 27) > 0.5).map((a) => nom(a) + ' : ' + a.getBoundingClientRect().height.toFixed(1))),
    debordements: [...principales, ...sous].filter((a) => { const s = a.querySelector('span'); return a.scrollWidth > a.clientWidth + 0.5 || (s && s.scrollHeight > s.clientHeight + 1); }).map(nom),
    horizontal: n.scrollWidth > n.clientWidth,
    largeur: n.clientWidth,
    hauteur: Math.round(rn.height),
    gauches: principales.map((a) => Math.round(a.getBoundingClientRect().left)),
    largeurs: principales.map((a) => Math.round(a.getBoundingClientRect().width)),
    pied: (() => { const b = n.querySelector('.gx-nb a:last-child'); if (!b) return false; return b.offsetTop + b.offsetHeight <= n.scrollHeight && getComputedStyle(n).overflowY !== 'hidden'; })(),
    defile: n.scrollHeight > n.clientHeight,
    nbSous: sous.length,
  };
})()`;

// Mesure de la barre réduite (icônes seules).
const MESURE_REDUIT = `(() => {
  const n = document.querySelector('.gx.k-reduit .gx-n');
  if (!n) return null;
  const vis = (e) => e.getClientRects().length > 0;
  const liens = [...n.querySelectorAll(':scope > a, .gx-nb a')].filter(vis);
  const principales = [...n.querySelectorAll(':scope > a')].filter(vis);
  const rn = n.getBoundingClientRect();
  const centres = liens.map((a) => { const i = a.querySelector('svg') || a; const r = i.getBoundingClientRect(); return r.left + r.width / 2; });
  return {
    sansNom: liens.filter((a) => !(a.getAttribute('title') || a.getAttribute('aria-label') || '').trim()).map((a) => a.getAttribute('href')),
    ecartCentres: centres.length ? Math.round((Math.max(...centres) - Math.min(...centres)) * 10) / 10 : 0,
    sousVisibles: [...n.querySelectorAll('.gx-sl')].filter(vis).length,
    horizontal: n.scrollWidth > n.clientWidth,
    coupees: liens.filter((a) => { const r = a.getBoundingClientRect(); return r.right > rn.right + 0.5 || r.left < rn.left - 0.5 || a.scrollWidth > a.clientWidth + 0.5; }).map((a) => a.getAttribute('title') || a.getAttribute('href')),
    largeur: n.clientWidth,
    tops: principales.map((a) => Math.round(a.getBoundingClientRect().top - rn.top + n.scrollTop)),
    hauteurs: principales.map((a) => Math.round(a.getBoundingClientRect().height)),
    actives: principales.filter((a) => a.classList.contains('on')).map((a) => a.getAttribute('title')),
    pied: (() => { const b = n.querySelector('.gx-nb a:last-child'); return !!b && b.offsetTop + b.offsetHeight <= n.scrollHeight && getComputedStyle(n).overflowY !== 'hidden'; })(),
  };
})()`;

// Mesure du tiroir du téléphone.
const MESURE_TEL = `(() => {
  const t = document.querySelector('.gc-tn');
  if (!t) return null;
  const nav = t.querySelector('nav');
  const liens = [...t.querySelectorAll('nav a')];
  const nom = (a) => a.innerText.trim().replace(/\\s+/g, ' ');
  const r = t.getBoundingClientRect();
  return {
    dansEcran: r.bottom <= innerHeight + 0.5 && r.right <= innerWidth + 0.5,
    horizontal: t.scrollWidth > t.clientWidth || (nav && nav.scrollWidth > nav.clientWidth) || document.documentElement.scrollWidth > innerWidth,
    ecrasees: liens.filter((a) => a.getBoundingClientRect().height < parseFloat(getComputedStyle(a).height) - 0.5 || a.getBoundingClientRect().height < 30).map((a) => nom(a) + ' : ' + a.getBoundingClientRect().height.toFixed(1)),
    debordements: liens.filter((a) => a.scrollWidth > a.clientWidth + 0.5).map(nom),
    joignable: (() => { const d = liens[liens.length - 1]; if (!d) return false; const s = nav && getComputedStyle(nav).overflowY; return d.getBoundingClientRect().bottom <= r.bottom + 0.5 || s === 'auto' || s === 'scroll'; })(),
    actives: liens.filter((a) => a.classList.contains('on')).map(nom),
    projet: liens.map(nom),
  };
})()`;

let nav;
async function main() {
  if ((docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim()) {
    throw new Error(`le projet compose « ${PROJET_COMPOSE} » existe déjà : essai annulé pour ne pas y toucher`);
  }
  etape(`Projet compose d'essai « ${PROJET_COMPOSE} » (api_core, api_payment) d'après le manifeste d'exemple`);
  const port = await portAuHasard();
  mkdirSync(join(dossier, "infra"));
  writeFileSync(join(dossier, "api.sh"), "mkdir -p /www && echo ok > /www/health && httpd -f -p 8080 -h /www\n");
  writeFileSync(
    join(dossier, "infra", "docker-compose.yml"),
    `name: ${PROJET_COMPOSE}
services:
  api_core:
    image: busybox:1.37.0
    command: [sh, /app.sh]
    ports: ["127.0.0.1:${port}:8080"]
    volumes: ["../api.sh:/app.sh:ro"]
  api_payment:
    image: busybox:1.37.0
    command: [sleep, "86400"]
`,
  );
  writeFileSync(join(dossier, "infra", "docker-compose.prod.yml"), "services:\n  api_payment:\n    restart: unless-stopped\n");
  const up = docker("compose", "-f", join(dossier, "infra", "docker-compose.yml"), "-f", join(dossier, "infra", "docker-compose.prod.yml"), "up", "-d", "--quiet-pull");
  if (up.status !== 0) throw new Error(up.stderr);
  // Le manifeste d'exemple tel quel, sondes réécrites vers le service local de l'essai.
  const exemple = readFileSync(join(CONSOLE, "..", "exemples", "kaloum-shop.kantama.yaml"), "utf-8");
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(manifeste, exemple.replace(/https:\/\/api\.kaloumshop\.com\/(payment\/)?health/g, `http://127.0.0.1:${port}/health`).replace(/^  name: kaloum-shop$/m, `  name: ${PROJET}`));
  if (!readFileSync(manifeste, "utf-8").includes(`name: ${PROJET}`)) throw new Error("nom du projet d'essai non posé dans le manifeste");
  if (/kaloumshop/.test(readFileSync(manifeste, "utf-8"))) throw new Error("une adresse réelle reste dans le manifeste d'essai");

  const central = await demarrerServeurs(suffixer("kantama_barre"));
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, cliquer, remplir, voir } = nav;

  etape("Espace par passkey, agent enrôlé, approuvé et connecté");
  await aller("/inscription");
  await remplir("Adresse", "barre");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "barre@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => cdp.eval("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await jusqua(() => cdp.eval(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "ajout de serveur");
  const code = await jusqua(() => cdp.eval("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code d'enrôlement");
  const etatAgent = join(dossier, "agent");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", central, "--code", code, "--dossier", etatAgent]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await voir(empreinte.split(" ")[0]);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  const agent = lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etatAgent, "--sondes", "5s", "--mesures", "5s"]);
  await aller(BASE);
  await jusqua(async () => {
    if (await cdp.eval("/Services/.test(document.body.innerText)")) return true;
    if (agent.exitCode !== null) throw new Error(`agent arrêté : ${agent.sortie.slice(-800)}`);
    await aller(BASE);
    return false;
  }, 40000, 1500, "projet annoncé par l'agent");
  verifier(true, `agent connecté, projet « ${PROJET} » annoncé (manifeste d'exemple)`);

  // Un vrai clic de souris (Input.dispatchMouseEvent) au centre de l'entrée, ramenée à l'écran au besoin.
  const clic = async (sel, texte) => {
    const p = await jusqua(
      () => cdp.eval(`(() => { const a = [...document.querySelectorAll(${JSON.stringify(sel)})].find((a) => a.innerText.trim() === ${JSON.stringify(texte)} && a.getClientRects().length); if (!a) return null;
        a.scrollIntoView({ block: 'nearest' }); const b = a.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`),
      15000, 250, `entrée « ${texte} »`,
    );
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await cdp.envoyer("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: "left", clickCount: 1 });
    // Souris écartée : la capture ne montre pas l'état de survol.
    await cdp.envoyer("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });
  };
  // Menu réduit : seules les icônes restent, l'entrée se repère par son infobulle (title).
  const clicTitre = async (sel, titre) => {
    const p = await jusqua(
      () => cdp.eval(`(() => { const a = [...document.querySelectorAll(${JSON.stringify(sel)})].find((a) => a.getAttribute('title') === ${JSON.stringify(titre)} && a.getClientRects().length); if (!a) return null;
        a.scrollIntoView({ block: 'nearest' }); const b = a.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`),
      15000, 250, `icône « ${titre} »`,
    );
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await cdp.envoyer("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: "left", clickCount: 1 });
    await cdp.envoyer("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });
  };
  // La barre est stable quand deux mesures à 400 ms d'écart sont identiques (sous-liste publiée par la page).
  const mesureStable = (expr) => jusqua(async () => {
    const a = JSON.stringify(await cdp.eval(expr));
    await attendre(400);
    const b = JSON.stringify(await cdp.eval(expr));
    return a === b && a !== "null" ? JSON.parse(a) : null;
  }, 15000, 100, "barre stable");

  const theme = async (t) => {
    await cdp.eval(`localStorage.setItem('kantama.theme', '${t}')`);
    await aller(BASE);
    await jusqua(() => cdp.eval(`document.documentElement.classList.contains('clair') === ${t === "clair"} && !!document.querySelector('.gx-n, .k-tel')`), 15000, 200, `thème ${t}`);
  };

  for (const [t, libelle] of [["sombre", "nuit"], ["clair", "jour"]]) {
    etape(`Ordinateur (1440 px), thème ${libelle} : chaque onglet ouvert par un clic dans la barre`);
    await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await theme(t);
    let reference = null;
    const fautes = { actives: [], sousActives: [], ecrasees: [], debordements: [], horizontal: [], largeur: [], gauches: [], pied: [], hauteur: [] };
    const introuvables = [];
    for (const [texte, suffixe, active, sous] of ONGLETS) {
      // L'entrée doit être dans la barre : sinon (sous-liste refermée), l'onglet s'ouvre par son adresse et la
      // faute est comptée.
      const sel = sous ? ".gx-n .gx-sl a" : ".gx-n > a";
      if (await jusqua(() => cdp.eval(`[...document.querySelectorAll(${JSON.stringify(sel)})].some((a) => a.innerText.trim() === ${JSON.stringify(texte)})`), 3000, 200, texte).catch(() => false)) await clic(sel, texte);
      else (introuvables.push(texte), await aller(BASE + suffixe));
      await jusqua(() => cdp.eval(`location.pathname === ${JSON.stringify(BASE + suffixe)}`), 15000, 150, `onglet ${texte}`);
      const m = await mesureStable(MESURE);
      await capturer(`${libelle}-1440-${(suffixe || "/vue").slice(1)}`);
      reference ??= m;
      if (m.actives.length !== 1 || m.actives[0] !== active) fautes.actives.push(`${texte} → [${m.actives.join(", ")}]`);
      if (m.sousActives.length > 1 || (sous && m.sousActives[0] !== texte)) fautes.sousActives.push(`${texte} → [${m.sousActives.join(", ")}]`);
      if (m.ecrasees.length) fautes.ecrasees.push(`${texte} → ${m.ecrasees.slice(0, 4).join(" ; ")}${m.ecrasees.length > 4 ? ` (+${m.ecrasees.length - 4})` : ""}`);
      if (m.debordements.length) fautes.debordements.push(`${texte} → ${m.debordements.join(", ")}`);
      if (m.horizontal) fautes.horizontal.push(texte);
      if (m.largeur !== reference.largeur) fautes.largeur.push(`${texte} : ${m.largeur} px (au lieu de ${reference.largeur})`);
      if (JSON.stringify(m.gauches) !== JSON.stringify(reference.gauches) || JSON.stringify(m.largeurs) !== JSON.stringify(reference.largeurs)) fautes.gauches.push(texte);
      if (!m.pied) fautes.pied.push(texte);
      if (m.hauteur !== reference.hauteur || m.defile) fautes.hauteur.push(`${texte} : ${m.hauteur} px${m.defile ? ", barre entière qui défile" : ""}`);
      console.log(`    ${texte.padEnd(18)} active=${m.actives.join("|")} sous=${m.nbSous} défile=${m.defile} largeur=${m.largeur} écrasées=${m.ecrasees.length}`);
    }
    verifier(!introuvables.length, `${libelle} : chaque onglet joignable par un clic dans la barre${introuvables.length ? ` (absents : ${introuvables.join(", ")})` : ""}`);
    verifier(!fautes.actives.length, `${libelle} : une seule entrée principale active, celle de l'onglet ouvert${fautes.actives.length ? ` (${fautes.actives.join(" ; ")})` : ""}`);
    verifier(!fautes.sousActives.length, `${libelle} : au plus une entrée active dans la sous-liste, celle du sous-onglet ouvert${fautes.sousActives.length ? ` (${fautes.sousActives.join(" ; ")})` : ""}`);
    verifier(!fautes.ecrasees.length, `${libelle} : aucune entrée écrasée (31 px, 27 px en sous-liste)${fautes.ecrasees.length ? ` (${fautes.ecrasees.join(" | ")})` : ""}`);
    verifier(!fautes.debordements.length, `${libelle} : aucun texte qui déborde de son entrée${fautes.debordements.length ? ` (${fautes.debordements.join(" | ")})` : ""}`);
    verifier(!fautes.horizontal.length, `${libelle} : aucun défilement horizontal de la barre${fautes.horizontal.length ? ` (${fautes.horizontal.join(", ")})` : ""}`);
    verifier(!fautes.largeur.length && !fautes.gauches.length, `${libelle} : largeur utile et place des entrées identiques d'un onglet à l'autre${fautes.largeur.length || fautes.gauches.length ? ` (${[...fautes.largeur, ...fautes.gauches].join(" ; ")})` : ""}`);
    verifier(!fautes.hauteur.length, `${libelle} : hauteur de barre stable, sans défilement d'ensemble à 900 px (la longue sous-liste défile en elle-même)${fautes.hauteur.length ? ` (${fautes.hauteur.join(" ; ")})` : ""}`);
    verifier(!fautes.pied.length, `${libelle} : pied de la barre joignable par défilement${fautes.pied.length ? ` (${fautes.pied.join(", ")})` : ""}`);

    // Menu réduit puis déplié, sur l'onglet le plus chargé (Actions).
    await clic(".gx-nb a[href='#menu']", "Réduire le menu");
    await jusqua(() => cdp.eval("!!document.querySelector('.gx.k-reduit')"), 5000, 100, "menu réduit");
    const r = await mesureStable(MESURE);
    await capturer(`${libelle}-1440-actions-menu-reduit`);
    verifier(r.nbSous === 0 || !r.horizontal, `${libelle} : menu réduit sans défilement horizontal`);

    // Menu réduit, onglet par onglet (clic sur l'icône, repérée par son infobulle) : icônes alignées, chaque
    // entrée nommée (title), aucune sous-liste ni entrée coupée ou débordante, barre identique d'un onglet à l'autre.
    let refReduit = null;
    const fautesR = { noms: [], alignement: [], sous: [], horizontal: [], coupees: [], stable: [], actives: [], pied: [] };
    for (const [texte, suffixe, active] of ONGLETS.filter(([, , , sous]) => !sous)) {
      await clicTitre(".gx-n > a", texte);
      await jusqua(() => cdp.eval(`location.pathname === ${JSON.stringify(BASE + suffixe)} && !!document.querySelector('.gx.k-reduit')`), 15000, 150, `onglet ${texte} (menu réduit)`);
      const m = await mesureStable(MESURE_REDUIT);
      await capturer(`${libelle}-1440-reduit-${(suffixe || "/vue").slice(1)}`);
      refReduit ??= m;
      if (m.sansNom.length) fautesR.noms.push(`${texte} → ${m.sansNom.join(", ")}`);
      if (m.ecartCentres > 1) fautesR.alignement.push(`${texte} : ${m.ecartCentres} px`);
      if (m.sousVisibles) fautesR.sous.push(texte);
      if (m.horizontal) fautesR.horizontal.push(texte);
      if (m.coupees.length) fautesR.coupees.push(`${texte} → ${m.coupees.join(", ")}`);
      if (m.largeur !== refReduit.largeur || JSON.stringify(m.tops) !== JSON.stringify(refReduit.tops) || JSON.stringify(m.hauteurs) !== JSON.stringify(refReduit.hauteurs)) fautesR.stable.push(texte);
      if (m.actives.length !== 1 || m.actives[0] !== active) fautesR.actives.push(`${texte} → [${m.actives.join(", ")}]`);
      if (!m.pied) fautesR.pied.push(texte);
    }
    verifier(!fautesR.noms.length, `${libelle} menu réduit : chaque entrée garde un nom (infobulle)${fautesR.noms.length ? ` (${fautesR.noms.join(" ; ")})` : ""}`);
    verifier(!fautesR.alignement.length, `${libelle} menu réduit : icônes alignées sur un même axe${fautesR.alignement.length ? ` (${fautesR.alignement.join(" ; ")})` : ""}`);
    verifier(!fautesR.sous.length && !fautesR.horizontal.length && !fautesR.coupees.length,
      `${libelle} menu réduit : aucune sous-liste affichée, aucune entrée coupée ni débordante${fautesR.sous.length || fautesR.horizontal.length || fautesR.coupees.length ? ` (${[...fautesR.sous, ...fautesR.horizontal, ...fautesR.coupees].join(" ; ")})` : ""}`);
    verifier(!fautesR.stable.length, `${libelle} menu réduit : largeur et place des entrées identiques d'un onglet à l'autre${fautesR.stable.length ? ` (${fautesR.stable.join(", ")})` : ""}`);
    verifier(!fautesR.actives.length, `${libelle} menu réduit : une seule entrée active, celle de l'onglet ouvert${fautesR.actives.length ? ` (${fautesR.actives.join(" ; ")})` : ""}`);
    verifier(!fautesR.pied.length, `${libelle} menu réduit : pied de la barre joignable${fautesR.pied.length ? ` (${fautesR.pied.join(", ")})` : ""}`);

    await clic(".gx-nb a[href='#menu']", "");
    await jusqua(() => cdp.eval("!document.querySelector('.gx.k-reduit')"), 5000, 100, "menu déplié");
    const d = await mesureStable(MESURE);
    await capturer(`${libelle}-1440-actions-menu-deplie`);
    verifier(!d.ecrasees.length && d.largeur === reference.largeur, `${libelle} : menu déplié à nouveau, entrées et largeur intactes`);

    etape(`Téléphone (390 px), thème ${libelle} : tiroir ouvert sur chaque onglet`);
    await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    const fautesTel = { ecran: [], horizontal: [], ecrasees: [], debordements: [], joignable: [], actives: [] };
    let suivant = BASE;
    for (const [texte, suffixe, active] of ONGLETS.filter(([, , , sous]) => !sous).slice(0, 11)) {
      // Le premier onglet s'ouvre par adresse ; les suivants, par un clic dans le tiroir quand il les montre.
      const viaTiroir = await cdp.eval(`!!document.querySelector('.gc-tn')`);
      if (viaTiroir && (await cdp.eval(`[...document.querySelectorAll('.gc-tn nav a')].some((a) => a.innerText.trim() === ${JSON.stringify(texte)})`))) {
        await clic(".gc-tn nav a", texte);
      } else {
        await aller(BASE + suffixe);
      }
      suivant = BASE + suffixe;
      await jusqua(() => cdp.eval(`location.pathname === ${JSON.stringify(suivant)} && !!document.querySelector('.k-tel')`), 15000, 150, `onglet ${texte} (téléphone)`);
      await jusqua(() => cdp.eval(`!document.querySelector('.gc-tn')`), 5000, 100, "tiroir refermé après la navigation");
      await clic(".k-tel .cth button.k-nu", "");
      const m = await mesureStable(MESURE_TEL);
      await capturer(`${libelle}-390-tiroir-${(suffixe || "/vue").slice(1)}`);
      if (!m.dansEcran) fautesTel.ecran.push(texte);
      if (m.horizontal) fautesTel.horizontal.push(texte);
      if (m.ecrasees.length) fautesTel.ecrasees.push(`${texte} → ${m.ecrasees.slice(0, 3).join(" ; ")}`);
      if (m.debordements.length) fautesTel.debordements.push(`${texte} → ${m.debordements.join(", ")}`);
      if (!m.joignable) fautesTel.joignable.push(texte);
      if (!m.actives.includes(active)) fautesTel.actives.push(`${texte} → [${m.actives.join(", ")}]`);
      console.log(`    ${texte.padEnd(18)} actives=${m.actives.join("|")} écrasées=${m.ecrasees.length} joignable=${m.joignable}`);
    }
    verifier(!fautesTel.ecran.length, `${libelle} 390 px : tiroir dans l'écran${fautesTel.ecran.length ? ` (${fautesTel.ecran.join(", ")})` : ""}`);
    verifier(!fautesTel.horizontal.length, `${libelle} 390 px : aucun défilement horizontal${fautesTel.horizontal.length ? ` (${fautesTel.horizontal.join(", ")})` : ""}`);
    verifier(!fautesTel.ecrasees.length && !fautesTel.debordements.length, `${libelle} 390 px : aucune entrée écrasée ni texte coupé${fautesTel.ecrasees.length || fautesTel.debordements.length ? ` (${[...fautesTel.ecrasees, ...fautesTel.debordements].join(" | ")})` : ""}`);
    verifier(!fautesTel.joignable.length, `${libelle} 390 px : toutes les entrées du tiroir joignables${fautesTel.joignable.length ? ` (${fautesTel.joignable.join(", ")})` : ""}`);
    verifier(!fautesTel.actives.length, `${libelle} 390 px : le tiroir montre les onglets du projet, l'onglet courant actif${fautesTel.actives.length ? ` (${fautesTel.actives.join(" ; ")})` : ""}`);
    await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
  }
  if (nav.erreursConsole.length) console.log(`  console du navigateur : ${nav.erreursConsole.slice(-5).join(" | ").slice(0, 1500)}`);
  agent.kill();
}

try {
  await main();
} catch (e) {
  verifier(false, e.message);
  if (nav) await nav.diagnostic();
} finally {
  docker("compose", "-f", join(dossier, "infra", "docker-compose.yml"), "-f", join(dossier, "infra", "docker-compose.prod.yml"), "down", "-v", "--remove-orphans");
  const restes = (docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim();
  verifier(restes === "", "projet compose d'essai retiré");
  terminer();
}
