// Essai du lot J (procédures et ordres planifiés), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + VRAI agent + vrai Docker compose (busybox) + faux service de santé local.
//
//   pnpm build && node outils/procedures_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES
//
// Parcours : espace Entreprise par passkey, agent enrôlé et approuvé ; page Procédures (deux procédures annoncées par l'agent,
// avec leur empreinte) ; « Mise en production » (3 étapes) préparée, relue étape par étape dans le tiroir, signée UNE fois,
// exécutée dans l'ordre par l'agent (la 3e attend la sonde de santé), déroulé par étape ; « Procédure qui casse » arrêtée à
// l'étape 2 (la 3e jamais lancée) ; Activité ; ordre planifié (heure choisie dans le tiroir, signée), gardé par l'agent, rien
// avant son heure, exécuté à l'heure injectée (--essai-horloge-politique, jamais de vraie attente) ; un second ordre planifié
// annulé par un ordre signé depuis la page Planifiés, jamais exécuté ; téléphone (390 px).

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, attendre, demarrerServeurs, enfants, etape, jusqua, lancer, ouvrirNavigateur, portLibre, PY, SERVEUR, SUFFIXE, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/procedures_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const ESSAI = SUFFIXE || "nav";
const PROJET_COMPOSE = `kantama-essai-${ESSAI}-proc`;
const BASE = suffixer("kantama_procedures");
const ESPACE = "procedures";
const PROJET = "essai-procedures";

const docker = (...a) => spawnSync("docker", a, { encoding: "utf-8" });
const dossier = mkdtempSync(join(tmpdir(), "kantama-proc-nav-"));
const compose = join(dossier, "compose.yml");
const horloge = join(dossier, "horloge");

// Faux service de santé local (ports 18000 à 18999) : la 3e étape de la procédure l'attend.
let appelsSante = 0;
const sante = http.createServer((_, r) => {
  appelsSante++;
  r.writeHead(appelsSante <= 1 ? 503 : 200, { "Content-Type": "text/plain" });
  r.end(appelsSante <= 1 ? "démarrage" : "ok");
});

let nav;
async function main() {
  if ((docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim()) {
    throw new Error(`le projet compose « ${PROJET_COMPOSE} » existe déjà : essai annulé pour ne pas y toucher`);
  }
  let portSante = 0;
  for (let i = 0; i < 50 && !portSante; i++) {
    const p = 18000 + Math.floor(Math.random() * 1000);
    if (await portLibre(p)) portSante = p;
  }
  await new Promise((ok) => sante.listen(portSante, "127.0.0.1", ok));

  etape(`Projet compose d'essai « ${PROJET_COMPOSE} », faux service de santé (port ${portSante}), central, console, navigateur`);
  writeFileSync(compose, `name: ${PROJET_COMPOSE}\nservices:\n  outil:\n    image: busybox:1.37.0\n    command: [sleep, "86400"]\n`);
  const up = docker("compose", "-f", compose, "up", "-d", "--quiet-pull");
  if (up.status !== 0) throw new Error(up.stderr);
  writeFileSync(horloge, "0");
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(
    manifeste,
    `version: 1
project: {name: ${PROJET}, label: Essai procédures}
environments: [production]
services:
  - {name: outil, kind: compose, compose: compose.yml, health: {http: "http://127.0.0.1:${portSante}/sante"}}
actions:
  - id: outil.repeter
    label: Répéter un texte
    level: single
    params:
      - {name: texte, label: Texte à répéter, type: string, required: true, max_length: 200}
    run: {service: outil, command: [printf, "[%s]\\n", "{texte}"]}
  - id: outil.echouer
    label: Échouer exprès
    level: single
    run: {service: outil, command: [sh, -c, "echo arret-voulu; exit 3"]}
procedures:
  - id: release
    label: Mise en production
    description: Sauvegarde, mise en ligne, puis attente de la sonde de santé.
    environments: [production]
    steps:
      - action: outil.repeter
        params: {texte: sauvegarde}
      - action: outil.repeter
      - action: core.probe.check
        params: {service: outil, timeout: 30}
  - id: casse
    label: Procédure qui casse
    steps:
      - {action: outil.repeter, params: {texte: avant}}
      - {action: outil.echouer}
      - {action: outil.repeter, params: {texte: jamais}}
`,
  );
  const parCentral = await demarrerServeurs(BASE, { journal: process.env.KANTAMA_DEBUG ? "info" : "warning" });
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const api = (chemin, init) => cdp.eval(`fetch(${JSON.stringify(chemin)}, ${JSON.stringify(init ?? {})}).then(r => r.json())`);
  const texteTiroir = () => cdp.eval("(document.querySelector('.ti') || document.body).innerText");
  const fermer = async () => {
    await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await attendre(400);
  };
  const lignes = async (id) => (await api(`/v1/ordres/${id}/execution`)).map((l) => l.texte);

  etape("Espace par passkey, formule Entreprise, agent enrôlé, approuvé, connecté (horloge injectable)");
  await aller("/inscription");
  await remplir("Adresse", ESPACE);
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "proc@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => cdp.eval("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  const f = spawnSync(PY, [join(SERVEUR, "outils", "formule.py"), "changer", ESPACE, "entreprise", "--raison", "essai du lot J"], {
    cwd: SERVEUR, encoding: "utf-8", env: { ...process.env, KANTAMA_BASE_URL: `postgresql+asyncpg://kantama:kantama@127.0.0.1:5510/${BASE}`, PYTHONIOENCODING: "utf-8" },
  });
  if (f.status !== 0) throw new Error(f.stderr);
  await jusqua(() => cdp.eval(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "parcours d'ajout de serveur ouvert");
  const code = await jusqua(() => cdp.eval("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code d'enrôlement");
  const etatAgent = join(dossier, "agent");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", parCentral, "--code", code, "--dossier", etatAgent]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await voir(empreinte.split(" ")[0]);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  const argsAgent = ["agent", "connecter", "--central", parCentral, "--manifeste", manifeste, "--dossier", etatAgent, "--essai-horloge-politique", horloge,
    "--sondes", "0", "--mesures", "0", "--sauvegardes", "0", "--connecteurs", "0", "--proxy-nom", `kantama-proxy-${ESSAI}`, "--reseau", `kantama-${ESSAI}`];
  const agent = lancer(AGENT, argsAgent, { env: { ...process.env, KANTAMA_ESSAI: ESSAI } });
  const vue = await jusqua(async () => {
    const v = await api(`/v1/projets/${PROJET}/procedures`);
    return v?.agent_a_jour && v.procedures?.length === 2 ? v : null;
  }, 60000, 500, "procédures annoncées par l'agent");
  verifier(vue.droit === true && vue.planifies.droit === true && vue.planifies.agent_a_jour === true, "Entreprise : procédures et ordres planifiés permis, agent à jour");
  verifier(/^[0-9a-f]{64}$/.test(vue.procedures[0].sha256), `empreinte de « Mise en production » annoncée par l'agent : ${vue.procedures[0].sha256.slice(0, 12)}…`);

  etape("Page Procédures : liste, détail des étapes");
  await aller(`/projets/${PROJET}/procedures`);
  await voir("Mise en production");
  await jusqua(() => cdp.eval("document.querySelectorAll('[data-detail] [data-etape]').length === 3"), 20000, 300, "trois étapes affichées");
  verifier(/sauvegarde/.test(await cdp.eval("document.querySelector('[data-detail]').innerText")), "détail : paramètre fixé « texte = sauvegarde » affiché");
  await capturer("procedures-liste");

  const preparer = async (id) => {
    await aller(`/projets/${PROJET}/procedures`);
    await jusqua(() => cdp.eval(`(() => { const b = [...document.querySelectorAll('[data-procedure="${id}"] button')].find(b => /Préparer/.test(b.innerText) && !b.disabled); if (!b) return false; b.click(); return true; })()`), 30000, 300, `Préparer ${id}`);
    await voir("Préparer une procédure");
  };

  etape("« Mise en production » : 3 étapes préparées, relues, signées UNE fois, exécutées dans l'ordre");
  await preparer("release");
  await capturer("procedure-preparer");
  await remplir("Texte à répéter", "mise en ligne");
  await cliquer("^Préparer l.ordre \\(3 étapes\\)");
  await voir("Sceau de l.ordre");
  await jusqua(() => cdp.eval("document.querySelectorAll('.ti [data-etapes] [data-etape]').length === 3"), 20000, 300, "trois étapes dans le tiroir");
  const tP = await texteTiroir();
  verifier(/Les 3 étapes que vous signez, dans l.ordre/.test(tP) && /texte = "sauvegarde"/.test(tP) && /texte = "mise en ligne"/.test(tP) && /core\.probe\.check/.test(tP),
    "tiroir : les 3 étapes et leurs paramètres, relus dans les octets de l'ordre");
  verifier(/Une seule signature couvre ces étapes/.test(tP), "tiroir : une seule signature pour toutes les étapes");
  await capturer("procedure-tiroir");
  await cliquer("^Signer et ");
  const rel = await jusqua(async () => (await api("/v1/ordres")).find((o) => o.action === "core.procedure.run" && ["succeeded", "failed"].includes(o.statut)), 90000, 500, "procédure exécutée");
  verifier(rel.statut === "succeeded" && rel.recu.status === "accepted", "reçu signé (accepté) puis résultat signé : réussie");
  verifier(rel.signataires.length === 1, "une seule signature (une passkey) pour les trois étapes");
  const detRel = await api(`/v1/ordres/${rel.id}`);
  verifier(detRel.resultat.steps?.length === 3 && detRel.resultat.steps.every((s) => s.status === "succeeded"), "résultat signé : 3 étapes réussies, détaillées une par une");
  const lr = await lignes(rel.id);
  const iA = lr.findIndex((l) => l.includes("[sauvegarde]"));
  const iB = lr.findIndex((l) => l.includes("[mise en ligne]"));
  const iC = lr.findIndex((l) => /sonde saine/.test(l));
  verifier(iA >= 0 && iA < iB && iB < iC, "déroulé : étape 1 « [sauvegarde] », puis 2 « [mise en ligne] », puis 3 « sonde saine », dans cet ordre");
  verifier(appelsSante >= 2, `la 3e étape a attendu la sonde de santé (${appelsSante} appels, le premier en 503)`);
  await jusqua(() => cdp.eval("document.querySelectorAll('.ti [data-frise-procedure] [data-etat=\"ok\"]').length === 3"), 20000, 300, "frise : 3 étapes réussies");
  await voir("Procédure terminée");
  await capturer("procedure-reussie");
  await fermer();

  etape("« Procédure qui casse » : arrêt à l'étape 2, la 3e jamais lancée");
  await preparer("casse");
  await cliquer("^Préparer l.ordre \\(3 étapes\\)");
  await voir("Sceau de l.ordre");
  await cliquer("^Signer et ");
  const ko = await jusqua(async () => (await api("/v1/ordres")).find((o) => o.action === "core.procedure.run" && o.id !== rel.id && ["succeeded", "failed"].includes(o.statut)), 90000, 500, "procédure arrêtée");
  const detKo = await api(`/v1/ordres/${ko.id}`);
  verifier(ko.statut === "failed" && /étape 2\/3 \(outil\.echouer\) en échec/.test(detKo.resultat.reason), `résultat signé : « ${detKo.resultat.reason} »`);
  verifier(detKo.resultat.steps.map((s) => s.status).join(",") === "succeeded,failed,skipped", "étapes : réussie, en échec, non exécutée");
  const lk = await lignes(ko.id);
  verifier(lk.some((l) => l.includes("[avant]")) && !lk.some((l) => l.includes("[jamais]")), "déroulé : « [avant] » exécutée, « [jamais] » jamais lancée");
  await jusqua(() => cdp.eval("!!document.querySelector('.ti [data-procedure-arretee]') && document.querySelector('.ti [data-frise-procedure] [data-etape=\"3\"]')?.dataset.etat === 'saute'"), 20000, 300, "tiroir : arrêt affiché");
  await capturer("procedure-arretee");
  await fermer();

  etape("Activité : les deux procédures, et leur déroulé étape par étape");
  await aller("/activite");
  await voir("Procédure exécutée");
  await voir("Procédure arrêtée");
  verifier(/3\/3 étapes réussies/.test(await cdp.eval("document.body.innerText")) && /arrêt à l.étape 2/.test(await cdp.eval("document.body.innerText")), "Activité : « 3/3 étapes réussies » et « arrêt à l'étape 2 »");
  await capturer("activite-procedures");
  await aller(`/activite?ordre=${ko.id}`);
  await jusqua(() => cdp.eval("document.querySelectorAll('.ti [data-frise-procedure] [data-etape]').length === 3"), 20000, 300, "déroulé ouvert depuis l'Activité");
  verifier(true, "déroulé étape par étape ouvert depuis l'Activité");
  await capturer("activite-deroule");
  await fermer();

  const preparerAction = async (texte) => {
    await aller(`/projets/${PROJET}/actions`);
    await jusqua(
      () => cdp.eval(`(() => { const tr = [...document.querySelectorAll('tr')].find(t => t.innerText.includes('outil.repeter')); const b = tr && [...tr.querySelectorAll('button')].find(b => /Préparer/.test(b.innerText) && !b.disabled); if (!b) return false; b.click(); return true; })()`),
      30000, 300, "Préparer outil.repeter",
    );
    await voir("Préparer l'ordre");
    await remplir("Texte à répéter", texte);
    await cliquer("Préparer l'ordre");
    await voir("Sceau de l.ordre");
  };
  const planifierDans = async (secondes) => {
    const t = Math.floor(Date.now() / 1000) + secondes;
    const d = new Date(t * 1000);
    const z = (n) => String(n).padStart(2, "0");
    const v = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}T${z(d.getHours())}:${z(d.getMinutes())}`;
    await jusqua(() => cdp.eval("!!document.querySelector('.ti input[name=\"planifie_a\"]')"), 20000, 300, "champ « Heure prévue »");
    await cdp.eval(`(() => { const i = document.querySelector('.ti input[name="planifie_a"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(v)}); i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await cdp.eval(`(() => { const s = document.querySelector('.ti select[name="fenetre_s"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, '900'); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await cliquer("^Planifier$");
    await jusqua(() => cdp.eval("!!document.querySelector('.ti [data-planifie]')?.dataset.planifie"), 20000, 300, "ordre planifié dans le tiroir");
  };

  etape("Ordre planifié : heure choisie dans le tiroir, signée, gardée par l'agent ; rien avant son heure");
  await preparerAction("planifié");
  await planifierDans(10 * 60);
  const tPl = await texteTiroir();
  verifier(/Planifié · /.test(tPl) && /fenêtre 15 min/.test(tPl), "tiroir : « Planifié · … », fenêtre de 15 min, dans les octets à signer");
  await capturer("planifie-tiroir");
  await cliquer("^Signer et ");
  const pl = await jusqua(async () => (await api("/v1/ordres")).find((o) => o.action === "outil.repeter" && o.statut === "scheduled"), 60000, 500, "reçu « scheduled » de l'agent");
  verifier(pl.recu.status === "scheduled" && /planifié/.test(agent.sortie), "reçu signé : planifié, gardé par l'agent");
  await fermer();
  await aller("/planifies");
  await jusqua(() => cdp.eval(`!!document.querySelector('[data-planifie="${pl.id}"]')`), 20000, 300, "calendrier");
  await voir("Prochain ordre");
  verifier(/dans \d+ min/.test(await cdp.eval(`document.querySelector('[data-planifie="${pl.id}"] [data-dans]').innerText`)), "calendrier : compte à rebours « dans … min »");
  await capturer("planifies-calendrier");
  await attendre(3000);
  verifier((await api(`/v1/ordres/${pl.id}`)).statut === "scheduled" && (await lignes(pl.id)).length === 0, "avant son heure : rien d'exécuté");

  etape("Son heure venue (horloge injectée de l'agent, sans attendre) : exécuté une fois");
  const nb = pl.planifie.a;
  writeFileSync(horloge, String(nb - Math.floor(Date.now() / 1000) + 3));
  const fait = await jusqua(async () => {
    const o = await api(`/v1/ordres/${pl.id}`);
    return o.statut === "succeeded" ? o : null;
  }, 60000, 500, "ordre planifié exécuté");
  verifier(fait.resultat.not_before === nb, "résultat signé : porte l'heure signée");
  verifier((await lignes(pl.id)).some((l) => l.includes("[planifié]")), "sortie : « [planifié] »");

  etape("Annulation : un second ordre planifié, annulé par un ordre signé, jamais exécuté");
  await preparerAction("annulé");
  await planifierDans(40 * 60);
  await cliquer("^Signer et ");
  const pl2 = await jusqua(async () => (await api("/v1/ordres")).find((o) => o.action === "outil.repeter" && o.statut === "scheduled" && o.id !== pl.id), 60000, 500, "second ordre planifié");
  await fermer();
  await aller("/planifies");
  await jusqua(() => cdp.eval(`(() => { const b = document.querySelector('[data-annuler="${pl2.id}"]'); if (!b) return false; b.click(); return true; })()`), 20000, 300, "Annuler");
  await voir("Annuler un ordre planifié");
  verifier(new RegExp(pl2.id.slice(0, 8)).test(await texteTiroir()) || /order_id/.test(await texteTiroir()) || /Ordre planifié/.test(await texteTiroir()), "tiroir : l'ordre d'annulation désigne l'ordre planifié");
  await capturer("annulation-tiroir");
  await cliquer("^Signer et ");
  await jusqua(async () => (await api(`/v1/ordres/${pl2.id}`)).statut === "cancelled", 60000, 500, "ordre planifié annulé");
  const an = (await api("/v1/ordres")).find((o) => o.action === "core.schedule.cancel");
  verifier(an?.statut === "succeeded", "annulation signée, appliquée par l'agent (résultat signé)");
  verifier((await api(`/v1/ordres/${pl2.id}`)).resultat.status === "cancelled", "résultat signé de l'ordre annulé : « cancelled »");
  writeFileSync(horloge, String(pl2.planifie.a - Math.floor(Date.now() / 1000) + 5));
  await attendre(4000);
  verifier((await api(`/v1/ordres/${pl2.id}`)).statut === "cancelled" && !(await lignes(pl2.id)).some((l) => l.includes("[annulé]")), "son heure passée : jamais exécuté");
  await fermer();
  await aller("/planifies");
  await voir("Passés");
  await capturer("planifies-passes");

  etape("Téléphone (390 px) : Planifiés et Procédures sans défilement horizontal");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await aller("/planifies");
  await voir("Ordres planifiés");
  verifier(await cdp.eval("document.documentElement.scrollWidth <= window.innerWidth + 1"), "390 px : Planifiés sans défilement horizontal");
  await capturer("planifies-telephone");
  await aller(`/projets/${PROJET}/procedures`);
  await voir("Mise en production");
  verifier(await cdp.eval("document.documentElement.scrollWidth <= window.innerWidth + 1"), "390 px : Procédures sans défilement horizontal");
  await capturer("procedures-telephone");
  verifier(nav.erreursConsole.length === 0, `aucune erreur dans la console du navigateur${nav.erreursConsole.length ? ` : ${nav.erreursConsole.slice(0, 3).join(" | ")}` : ""}`);
  agent.kill();
}

main()
  .catch(async (e) => {
    verifier(false, e.message);
    if (nav) await nav.diagnostic();
    for (const p of enfants) if (/agent/.test(p.spawnargs.join(" "))) console.error(`--- ${p.spawnargs.slice(1, 3).join(" ")}\n${p.sortie.slice(-2500)}`);
    if (process.env.KANTAMA_DEBUG) for (const p of enfants) if (/uvicorn/.test(p.spawnargs.join(" "))) console.error(`--- central\n${p.sortie.slice(-3000)}`);
  })
  .finally(() => {
    sante.close();
    docker("compose", "-f", compose, "down", "-t", "0", "--remove-orphans");
    const reste = (docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim();
    verifier(!reste, `projet compose « ${PROJET_COMPOSE} » retiré`);
    terminer();
  });
