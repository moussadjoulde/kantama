// Essai du lot L (accès d'urgence et revue des accès), DANS UN VRAI NAVIGATEUR, à deux membres :
//   console + central + Chrome (passkeys virtuelles) + VRAI agent + vrai Docker compose (busybox).
//   Deux contextes de navigation séparés : le propriétaire (deux appareils : PC et téléphone) et Awa (gestionnaire).
//
//   pnpm build && node outils/urgence_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES
//
// Parcours : espace (Entreprise), agent enrôlé ; Awa invitée, approuvée, connue de l'agent (ordres signés) ; politique
// avec accès d'urgence (deux gestionnaires, sans carence, gel franchissable) signée à deux appareils, puis gel de la
// production ; un ordre valablement signé est REFUSÉ par l'agent (gel) ; le même ordre préparé en urgence, justification
// signée : bandeau rouge, alerte à tous les gestionnaires ; signé par le propriétaire puis par Awa (son tiroir) ; l'agent
// l'ACCEPTE malgré le gel (reçu signé : gel franchi) et l'exécute ; alerte ouverte jusqu'à la revue après coup, faite dans
// le tiroir ; campagne de revue des accès menée jusqu'au bout (chacun revoit les accès de l'autre, un retrait prépare un
// ordre signé sans rien retirer chez l'agent, clôture confirmée par passkey) ; rapport de conformité qui la porte.

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, CONSOLE_URL, Cdp, PORT_CHROME, PY, SERVEUR, SUFFIXE, attendre, demarrerServeurs, enfants, etape, jusqua, lancer, ouvrirNavigateur, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/urgence_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const ESSAI = SUFFIXE || "nav";
const PROJET_COMPOSE = `kantama-essai-${ESSAI}-urg`;
const BASE = suffixer("kantama_urgence");
const ESPACE = "urgence";
const PROJET = "essai-urgence";
const RAISON = "Paiements en panne depuis 14 h : le correctif doit passer pendant le gel";

const docker = (...a) => spawnSync("docker", a, { encoding: "utf-8" });
const dossier = mkdtempSync(join(tmpdir(), "kantama-urg-nav-"));
const compose = join(dossier, "compose.yml");

/** Signe l'ordre `id` DANS LA PAGE, avec l'authentificateur branché (même chemin que le tiroir, sans l'interface). */
async function signerDansPage(id) {
  const b = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  const v = (x) => btoa(String.fromCharCode(...new Uint8Array(x))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const o = await (await fetch(`/v1/ordres/${encodeURIComponent(id)}`)).json();
  const c = await navigator.credentials.get({ publicKey: { challenge: b(o.defi), rpId: o.rp_id, userVerification: "required" } });
  const r = c.response;
  const credential = {
    id: c.id, rawId: v(c.rawId), type: c.type, clientExtensionResults: {},
    response: { clientDataJSON: v(r.clientDataJSON), authenticatorData: v(r.authenticatorData), signature: v(r.signature), userHandle: r.userHandle ? v(r.userHandle) : null },
  };
  const rep = await fetch(`/v1/ordres/${encodeURIComponent(id)}/approbations`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ credential }) });
  return { statut: rep.status, corps: await rep.json() };
}

/** Un autre contexte de navigation (cookies à part) avec son propre authentificateur virtuel. */
async function ouvrirContexte(captures, nom) {
  const version = await (await fetch(`http://127.0.0.1:${PORT_CHROME}/json/version`)).json();
  const navigateur = new Cdp(version.webSocketDebuggerUrl);
  await navigateur.pret;
  const { browserContextId } = await navigateur.envoyer("Target.createBrowserContext", { disposeOnDetach: false });
  const { targetId } = await navigateur.envoyer("Target.createTarget", { url: "about:blank", browserContextId });
  const cible = await jusqua(async () => (await (await fetch(`http://127.0.0.1:${PORT_CHROME}/json/list`)).json()).find((t) => t.id === targetId), 15000, 200, `onglet ${nom}`);
  const cdp = new Cdp(cible.webSocketDebuggerUrl);
  await cdp.pret;
  await cdp.envoyer("Page.enable");
  await cdp.envoyer("Runtime.enable");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.envoyer("WebAuthn.enable", { enableUI: false });
  await cdp.envoyer("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  let n = 0;
  return {
    cdp,
    ev: (js) => cdp.eval(js),
    aller: async (chemin) => {
      await cdp.envoyer("Page.navigate", { url: CONSOLE_URL + chemin });
      await jusqua(() => cdp.eval("document.readyState === 'complete'"), 30000, 200, `${nom} : chargement ${chemin}`);
    },
    voir: (re, delai = 20000) => jusqua(() => cdp.eval(`new RegExp(${JSON.stringify(re)}, 'i').test(document.body.innerText)`), delai, 250, `${nom} : texte /${re}/`),
    cliquer: (re) => jusqua(() => cdp.eval(`(${AIDES}, window.__k.cliquer(${JSON.stringify(re)}))`), 15000, 250, `${nom} : bouton /${re}/`),
    remplir: (re, v) => jusqua(() => cdp.eval(`(${AIDES}, window.__k.remplir(${JSON.stringify(re)}, ${JSON.stringify(v)}))`), 15000, 250, `${nom} : champ /${re}/`),
    capturer: async (quoi) => {
      await attendre(400);
      const { data } = await cdp.envoyer("Page.captureScreenshot", { format: "png" });
      const f = join(captures, `${nom}-${String(++n).padStart(2, "0")}-${quoi}.png`);
      writeFileSync(f, Buffer.from(data, "base64"));
      console.log(`  capture : ${f}`);
    },
  };
}

let nav;
let agent;
async function main() {
  if ((docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim()) {
    throw new Error(`le projet compose « ${PROJET_COMPOSE} » existe déjà : essai annulé pour ne pas y toucher`);
  }
  etape(`Projet compose d'essai « ${PROJET_COMPOSE} », central, console, navigateur`);
  writeFileSync(compose, `name: ${PROJET_COMPOSE}\nservices:\n  outil:\n    image: busybox:1.37.0\n    command: [sleep, "86400"]\n`);
  const up = docker("compose", "-f", compose, "up", "-d", "--quiet-pull");
  if (up.status !== 0) throw new Error(up.stderr);
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(
    manifeste,
    `version: 1
project: {name: ${PROJET}, label: Essai urgence}
environments: [preproduction, production]
services:
  - {name: outil, kind: compose, compose: compose.yml}
actions:
  - id: outil.repeter
    label: Mettre en ligne le correctif
    level: single
    params:
      - {name: texte, label: Texte à répéter, type: string, required: true, max_length: 200}
    run: {service: outil, command: [printf, "[%s]\\n", "{texte}"]}
`,
  );
  const central = await demarrerServeurs(BASE, { journal: process.env.KANTAMA_DEBUG ? "info" : "warning", envCentral: { KANTAMA_SURVEILLANCE_S: "2" } });
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const ev = (js) => cdp.eval(js);
  const api = (chemin, methode = "GET", corps) =>
    ev(`fetch(${JSON.stringify(chemin)}, { method: ${JSON.stringify(methode)}, headers: { 'Content-Type': 'application/json' }${corps ? `, body: ${JSON.stringify(JSON.stringify(corps))}` : ""} }).then(async (r) => ({ statut: r.status, corps: await r.json().catch(() => null) }))`);
  const signer = (page, id) => page.eval(`(${signerDansPage.toString()})(${JSON.stringify(id)})`);
  const texteTiroir = () => ev("(document.querySelector('.ti') || document.body).innerText");
  const fermer = async () => {
    await ev("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await attendre(400);
  };

  // Propriétaire : deux appareils (PC, téléphone), un seul authentificateur branché à la fois.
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
  /** Ordres qui desserrent (deux appareils du propriétaire), puis exécution par l'agent. */
  async function signerDeuxAppareils(ids, quoi) {
    for (const id of ids) {
      await utiliser("pc");
      const a = await signer(cdp, id);
      await utiliser("tel");
      const b = await signer(cdp, id);
      await utiliser("pc");
      if (a.statut !== 200 || b.statut !== 200) throw new Error(`signature de ${id} : ${a.statut} ${JSON.stringify(a.corps)} / ${b.statut} ${JSON.stringify(b.corps)}`);
    }
    const fin = await jusqua(async () => {
      const l = await Promise.all(ids.map((id) => api(`/v1/ordres/${id}`).then((r) => r.corps)));
      return l.every((o) => ["succeeded", "failed", "refused"].includes(o.statut)) ? l : null;
    }, 60000, 500, `exécution de ${quoi}`);
    verifier(fin.every((o) => o.statut === "succeeded"), `${quoi} : ${fin.map((o) => `${o.action} ${o.statut}`).join(", ")} (résultats signés par l'agent)`);
    return fin;
  }

  etape("Propriétaire : espace (Entreprise), second appareil, agent enrôlé et connecté");
  await aller("/inscription");
  await remplir("Adresse", ESPACE);
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "urgence@exemple.com");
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
  await ev("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true");
  await aller("/agents?ajout=1");
  const code = await jusqua(() => ev("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 20000, 250, "code d'enrôlement");
  await cliquer("^J.ai lanc");
  const etat = join(dossier, "agent");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", central, "--code", code, "--dossier", etat, "--manifeste", manifeste]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await voir("Vérifications en direct", 30000);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver avec ma passkey");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  const f = spawnSync(PY, [join(SERVEUR, "outils", "formule.py"), "changer", ESPACE, "entreprise", "--raison", "essai du lot L"], {
    cwd: SERVEUR, encoding: "utf-8", env: { ...process.env, KANTAMA_BASE_URL: `postgresql+asyncpg://kantama:kantama@127.0.0.1:5510/${BASE}`, PYTHONIOENCODING: "utf-8" },
  });
  if (f.status !== 0) throw new Error(f.stderr);
  agent = lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etat, "--sondes", "0", "--mesures", "0", "--sauvegardes", "0",
    "--connecteurs", "0", "--derive", "0", "--proxy-nom", `kantama-proxy-${ESSAI}`, "--reseau", `kantama-${ESSAI}`], { env: { ...process.env, KANTAMA_ESSAI: ESSAI } });
  await jusqua(async () => (await api("/v1/politiques")).corps?.agents?.[0]?.urgence_connue === true, 60000, 500, "agent annoncé, accès d'urgence connu");
  verifier(true, "l'agent annonce qu'il connaît l'accès d'urgence (emergency_v)");

  etape("Awa : invitée, sa passkey, approuvée ; connue de l'agent (ordres signés à deux appareils)");
  await aller("/membres");
  await cliquer("^Inviter un membre$");
  await voir("Pour qui");
  await remplir("Pour qui", "Awa");
  for (const env of ["preproduction", "production"]) {
    await ev(`(() => { const s = document.querySelector('[data-role-invite="${env}"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'signataire'); s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  }
  await cliquer("^Créer l.invitation$");
  const lien = await jusqua(() => ev("document.querySelector('[data-lien-invitation]')?.innerText"), 15000, 250, "lien d'invitation");
  await cliquer("^C.est noté$");
  const awa = await ouvrirContexte(CAPTURES, "awa");
  await awa.aller(new URL(lien).pathname + new URL(lien).search);
  await awa.voir("vous invite");
  await awa.remplir("Votre nom", "Awa");
  await awa.remplir("E-mail", "awa@exemple.com");
  await awa.remplir("Nom de cet appareil", "PC d'Awa");
  await awa.cliquer("Créer ma passkey et rejoindre");
  const codeAwa = (await jusqua(() => awa.ev("document.querySelector('[data-code-approbation]')?.innerText"), 20000, 250, "code d'approbation d'Awa")).trim();
  await aller("/membres");
  const vu = await jusqua(() => ev(`document.querySelector('[data-approbation="Awa"] [data-code]')?.innerText`), 20000, 250, "code d'Awa");
  verifier(vu === codeAwa, `Awa : le même code des deux côtés (${vu})`);
  await ev(`document.querySelector('[data-approbation="Awa"] [data-approuver]').click(), true`);
  await jusqua(() => ev("!!document.querySelector('[data-prepares]')"), 20000, 250, "approbation d'Awa");
  const confiance = (await api("/v1/ordres?statut=draft")).corps.filter((o) => o.action.startsWith("core."));
  await signerDeuxAppareils(confiance.map((o) => o.id), "Awa chez l'agent");
  await awa.voir("Vue d'ensemble|Bonjour", 20000);

  etape("Politique avec accès d'urgence (écran Politiques), signée à deux appareils : elle desserre");
  await aller("/politiques");
  await voir("Accès d.urgence");
  await jusqua(() => ev("(() => { const c = document.querySelector('[data-urgence-activer]'); if (!c || c.disabled) return false; if (!c.checked) c.click(); return true; })()"), 20000, 300, "case « Prévoir un accès d'urgence »");
  await voir("2 gestionnaires distincts · carence aucune · fenêtre 15 min · franchit : gel");
  await jusqua(() => ev("document.querySelector('[data-comparaison]')?.dataset.comparaison === 'double'"), 20000, 300, "comparaison : deux appareils");
  verifier(/accès d.urgence ouvert en production/.test(await ev("document.querySelector('[data-comparaison]').innerText")), "ouvrir l'accès d'urgence desserre : deux appareils");
  await capturer("politiques-urgence");
  await cliquer("^Préparer la politique$");
  await voir("Sceau de l.ordre");
  await fermer();
  const definir = await jusqua(async () => (await api("/v1/ordres?statut=draft")).corps.find((o) => o.action === "core.policy.set"), 15000, 300, "core.policy.set préparé");
  await signerDeuxAppareils([definir.id], "politique avec accès d'urgence");
  await jusqua(async () => (await api("/v1/politiques")).corps.agents[0].politique?.emergency?.signers === 2, 30000, 500, "section d'urgence annoncée par l'agent");

  etape("Gel de la production en un geste ; un ordre valablement signé est refusé par l'agent");
  await aller("/politiques");
  await remplir("Raison", "Campagne Tabaski");
  await ev(`(() => { const s = document.querySelector('[data-gel-duree]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, '3600'); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await cliquer("^Geler production");
  await voir("Sceau de l.ordre");
  await cliquer("^Signer et ");
  await jusqua(async () => (await api("/v1/ordres")).corps.find((o) => o.action === "core.freeze.set" && o.statut === "succeeded"), 60000, 500, "gel exécuté par l'agent");
  await fermer();
  await jusqua(async () => (await api("/v1/politiques")).corps.agents[0].maintenant.production.etat === "refuse", 30000, 500, "gel annoncé par l'agent");

  const preparer = async (texte) => {
    await aller(`/projets/${PROJET}/actions`);
    await jusqua(
      () => ev(`(() => { const tr = [...document.querySelectorAll('tr')].find(t => t.innerText.includes('outil.repeter') && t.innerText.includes('production')) || [...document.querySelectorAll('tr')].find(t => t.innerText.includes('outil.repeter')); const b = tr && [...tr.querySelectorAll('button')].find(b => /Préparer/.test(b.innerText) && !b.disabled); if (!b) return false; b.click(); return true; })()`),
      30000, 300, "Préparer outil.repeter",
    );
    await voir("Préparer l'ordre");
    await jusqua(() => ev(`(() => { const b = [...document.querySelectorAll('[role=radio]')].find(x => x.innerText.trim().startsWith('production')); if (!b) return false; b.click(); return b.getAttribute('aria-checked') === 'true' || true; })()`), 15000, 250, "environnement production");
    await jusqua(() => ev(`[...document.querySelectorAll('[role=radio]')].some(x => x.innerText.trim().startsWith('production') && x.getAttribute('aria-checked') === 'true')`), 15000, 250, "production choisie");
    await remplir("Texte à répéter", texte);
    await cliquer("Préparer l'ordre");
    await voir("Sceau de l.ordre");
  };
  await preparer("ordinaire pendant le gel");
  await jusqua(() => ev("document.querySelector('.ti [data-politique]')?.dataset.politique === 'refuse'"), 20000, 300, "verdict de la politique dans le tiroir");
  await cliquer("^Signer et ");
  const refuse = await jusqua(async () => (await api("/v1/ordres")).corps.find((o) => o.action === "outil.repeter" && o.statut === "refused"), 60000, 500, "reçu de refus");
  verifier(/gel de production/.test(refuse.recu.reason), `ordre ordinaire refusé par l'agent : « ${refuse.recu.reason} »`);
  await fermer();

  etape("Bris de glace : justification signée, bandeau rouge, alerte à tous les gestionnaires");
  await preparer("correctif 1.4.2");
  await jusqua(() => ev("!!document.querySelector('[data-urgence-ouvrir]')"), 20000, 300, "bouton « Urgence… » dans le tiroir");
  await capturer("tiroir-urgence-propose");
  await ev("document.querySelector('[data-urgence-ouvrir]').click(), true");
  await voir("Justification \\(signée avec l.ordre\\)");
  await remplir("Justification", RAISON);
  await capturer("tiroir-urgence-justification");
  await jusqua(() => ev("(() => { const b = document.querySelector('[data-urgence-demander]'); if (!b || b.disabled) return false; b.click(); return true; })()"), 15000, 300, "Préparer l'ordre d'urgence");
  await jusqua(() => ev("!!document.querySelector('[data-urgence-justification-signee]')"), 20000, 300, "justification relue dans les octets");
  const tU = await texteTiroir();
  verifier(tU.includes(RAISON) && /Ordre d.urgence/.test(tU) && /2 gestionnaires distincts/.test(tU), "tiroir : ordre d'urgence, justification relue dans les octets signés, deux gestionnaires");
  const urgente = await jusqua(async () => (await api("/v1/ordres?statut=draft")).corps.find((o) => o.urgence), 15000, 300, "ordre d'urgence préparé");
  const alerte = await jusqua(async () => (await api("/v1/alertes")).corps.alertes.find((a) => a.regle === "urgence"), 20000, 300, "alerte « urgence »");
  verifier(alerte.gravite === "panne" && alerte.detail.includes(RAISON), `alerte immédiate : « ${alerte.titre} » (panne)`);
  await jusqua(() => ev("!!document.querySelector('[data-bandeau-urgence]')"), 20000, 300, "bandeau rouge");
  verifier(true, "bandeau « Accès d'urgence en cours » dans la console");
  await capturer("urgence-bandeau-et-tiroir");
  await cliquer("^Signer \\(1 sur 2\\)|^Signer");
  await jusqua(async () => (await api(`/v1/ordres/${urgente.id}`)).corps.signees === 1, 30000, 300, "première signature");
  verifier((await api(`/v1/ordres/${urgente.id}`)).corps.statut === "draft", "une seule signature : l'ordre attend un second gestionnaire");
  await fermer();

  etape("Awa relit l'ordre d'urgence dans SON tiroir et le signe ; l'agent l'accepte malgré le gel et l'exécute");
  await awa.aller(`/?ordre=${encodeURIComponent(urgente.id)}`);
  await jusqua(() => awa.ev("!!document.querySelector('[data-urgence-justification-signee]')"), 20000, 300, "Awa : tiroir de l'ordre d'urgence");
  await awa.voir(RAISON.slice(0, 30));
  await jusqua(() => awa.ev("!!document.querySelector('[data-bandeau-urgence]')"), 20000, 300, "Awa : bandeau rouge");
  await awa.capturer("tiroir-urgence");
  await awa.cliquer("^Signer et |^Signer");
  const fait = await jusqua(async () => {
    const o = (await api(`/v1/ordres/${urgente.id}`)).corps;
    return o.statut === "succeeded" ? o : null;
  }, 90000, 500, "ordre d'urgence exécuté");
  verifier(fait.recu.status === "accepted" && JSON.stringify(fait.recu.urgence) === JSON.stringify({ bypassed: ["freeze"] }), "reçu signé de l'agent : accepté, gel franchi");
  verifier(/Ordre d'urgence .* accepté : outil.repeter en production, règles franchies : freeze/.test(agent.sortie), "l'agent journalise l'ordre d'urgence et la règle franchie");
  const lignes = (await api(`/v1/ordres/${urgente.id}/execution`)).corps;
  verifier(lignes.some((l) => l.texte.includes("[correctif 1.4.2]")), "sortie de la commande exécutée par l'agent : « [correctif 1.4.2] »");
  await awa.capturer("urgence-executee");

  etape("Revue obligatoire après coup : l'alerte reste ouverte jusqu'à la revue, faite dans le tiroir");
  verifier((await api("/v1/alertes")).corps.alertes.some((a) => a.regle === "urgence" && /utilisé/.test(a.titre)), "alerte « Accès d'urgence utilisé » toujours ouverte");
  verifier((await api(`/v1/alertes/${alerte.id}/resolution`, "POST")).statut === 409, "l'alerte ne se résout pas à la main");
  await aller("/");
  await jusqua(() => ev("!!document.querySelector('[data-bandeau-urgence-revoir]')"), 30000, 300, "bandeau « à revoir »");
  await capturer("urgence-a-revoir");
  await ev("document.querySelector('[data-bandeau-urgence-revoir] a').click(), true");
  await jusqua(() => ev("!!document.querySelector('[data-urgence-revue]')"), 20000, 300, "formulaire de revue");
  await remplir("Revue après coup", "Relu avec Awa : correctif 1.4.2 vérifié, paiements rétablis, gel maintenu.");
  await jusqua(() => ev("(() => { const b = document.querySelector('[data-urgence-revoir]'); if (!b || b.disabled) return false; b.click(); return true; })()"), 15000, 300, "Enregistrer la revue");
  await jusqua(() => ev("!!document.querySelector('[data-urgence-revue-faite]')"), 20000, 300, "revue enregistrée");
  await capturer("urgence-revue");
  await jusqua(async () => !(await api("/v1/alertes")).corps.alertes.some((a) => a.regle === "urgence"), 20000, 300, "alerte fermée par la revue");
  verifier(true, "l'alerte d'urgence s'est fermée à la revue, pas avant");
  await fermer();

  etape("Revue des accès : campagne ouverte, chacun revoit les accès de l'autre, un retrait sans rien retirer chez l'agent");
  await aller("/revue-acces");
  await cliquer("^Ouvrir une campagne$");
  await jusqua(() => ev("!!document.querySelector('[data-campagne]')"), 20000, 300, "campagne en cours");
  await capturer("revue-campagne");
  const camp = (await api("/v1/revue-acces")).corps.en_cours;
  const deIbrahima = camp.elements.filter((x) => x.nom === "Ibrahima D.");
  const dAwa = camp.elements.filter((x) => x.nom === "Awa");
  verifier(deIbrahima.length === 2 && dAwa.some((x) => x.genre === "role" && x.cible === "preproduction") && dAwa.some((x) => x.genre === "passkey"), `campagne : ${camp.elements.length} accès (rôles et passkeys de chacun)`);
  // Awa revoit les deux passkeys du propriétaire (on ne revoit pas ses propres accès).
  await awa.aller("/revue-acces");
  for (const x of deIbrahima) {
    await jusqua(() => awa.ev(`(() => { const b = document.querySelector('[data-confirmer="${x.id}"]'); if (!b || b.disabled) return false; b.click(); return true; })()`), 20000, 300, `Awa confirme ${x.libelle}`);
    await jusqua(async () => (await api("/v1/revue-acces")).corps.en_cours.elements.find((y) => y.id === x.id).decision === "confirme", 15000, 300, "décision enregistrée");
  }
  await awa.capturer("revue-par-awa");
  // Le propriétaire confirme les accès d'Awa, sauf son rôle en préproduction, qu'il retire.
  await aller("/revue-acces");
  for (const x of dAwa) {
    const geste = x.genre === "role" && x.cible === "preproduction" ? "retirer" : "confirmer";
    await jusqua(() => ev(`(() => { const b = document.querySelector('[data-${geste}="${x.id}"]'); if (!b || b.disabled) return false; b.click(); return true; })()`), 20000, 300, `${geste} ${x.libelle}`);
    await jusqua(async () => (await api("/v1/revue-acces")).corps.en_cours.elements.find((y) => y.id === x.id).decision !== null, 15000, 300, "décision enregistrée");
  }
  const retire = (await api("/v1/revue-acces")).corps.en_cours.elements.find((y) => y.genre === "role" && y.cible === "preproduction");
  const prepare = retire.suite?.ordres?.[0];
  verifier(retire.decision === "retire" && prepare, "rôle d'Awa en préproduction retiré au central ; ordre signé préparé pour l'agent");
  const o = (await api(`/v1/ordres/${prepare.id}`)).corps;
  verifier(o.action === "core.member.set" && o.statut === "draft", "l'ordre core.member.set attend des signatures : rien n'est transmis seul");
  const membreAwa = (await api("/v1/membres")).corps.membres.find((m) => m.nom === "Awa");
  verifier(membreAwa.agents.length === 1 && membreAwa.agents[0].signe.includes("preproduction") && membreAwa.agents[0].a_jour === false,
    "l'agent connaît toujours Awa en préproduction (aucun retrait automatique) : « à mettre à jour » jusqu'à l'ordre signé");
  await capturer("revue-decisions");

  etape("Clôture : rapport de revue relu et confirmé par passkey ; versé au rapport de conformité");
  await jusqua(() => ev("(() => { const b = document.querySelector('[data-clore]'); if (!b || b.disabled) return false; b.click(); return true; })()"), 20000, 300, "Clore la campagne");
  await jusqua(() => ev("!!document.querySelector('[data-relecture-rapport]')"), 20000, 300, "rapport relu");
  verifier(/1 retirés|1 retiré/.test(await ev("document.querySelector('[data-relecture-rapport]').innerText")), "rapport de revue relu dans ses octets : 1 retiré");
  await capturer("revue-rapport");
  await jusqua(() => ev("(() => { const b = document.querySelector('[data-confirmer-cloture]'); if (!b || b.disabled) return false; b.click(); return true; })()"), 15000, 300, "Confirmer par passkey");
  await jusqua(async () => (await api("/v1/revue-acces")).corps.historique.length === 1, 30000, 300, "campagne close");
  await voir("Campagnes closes");
  await capturer("revue-close");
  const journal = (await api("/v1/journal?derniers=400")).corps;
  verifier(journal.some((e) => e.type === "revue_acces.close") && journal.some((e) => e.type === "urgence.revue"), "journal chaîné : clôture de la revue et revue de l'urgence");
  const r = await api("/v1/conformite/rapports", "POST", { debut: Math.floor(Date.now() / 1000) - 3600, fin: Math.floor(Date.now() / 1000) });
  verifier(r.statut === 201, "rapport de conformité généré");
  const x = await ev(`fetch('/v1/conformite/rapports/${r.corps.id}?format=json').then(r => r.json())`);
  const c = Object.fromEntries(x.constats.map((k) => [k.id, k.valeur]));
  verifier(c.revue_acces?.closes === 1 && c.revue_acces?.retires === 1, `constat « revue des accès » : ${JSON.stringify(c.revue_acces)}`);
  verifier(c.acces_urgence?.ordres_urgence === 1 && c.acces_urgence?.revus === 1, `constat « accès d'urgence » : ${JSON.stringify(c.acces_urgence)}`);

  etape("Téléphone (390 px) : écran Revue des accès sans défilement horizontal");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await aller("/revue-acces");
  await voir("Campagnes closes");
  verifier(await ev("document.documentElement.scrollWidth <= window.innerWidth + 1"), "390 px : pas de défilement horizontal");
  await capturer("revue-telephone");
  verifier(nav.erreursConsole.length === 0, `aucune erreur dans la console du navigateur${nav.erreursConsole.length ? ` : ${nav.erreursConsole.slice(0, 3).join(" | ")}` : ""}`);
}

main()
  .catch(async (e) => {
    verifier(false, e.message);
    if (nav) await nav.diagnostic();
    for (const p of enfants) if (/agent/.test(p.spawnargs.join(" "))) console.error(`--- ${p.spawnargs.slice(1, 3).join(" ")}\n${p.sortie.slice(-2500)}`);
    if (process.env.KANTAMA_DEBUG) for (const p of enfants) if (/uvicorn/.test(p.spawnargs.join(" "))) console.error(`--- central\n${p.sortie.slice(-3000)}`);
  })
  .finally(() => {
    agent?.kill();
    docker("compose", "-f", compose, "down", "-t", "0", "--remove-orphans");
    const reste = (docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim();
    verifier(!reste, `projet compose « ${PROJET_COMPOSE} » retiré`);
    terminer();
  });
