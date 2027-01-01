// Essai de bout en bout du lot M (budgets de coûts), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + vrai agent + serveur FACTICE local des plateformes.
//
//   pnpm build && node outils/budgets_navigateur.mjs AGENT FACTICE DOSSIER_CAPTURES
//   (AGENT : go build ./cmd/kantama ; FACTICE : go build ./cmd/kantama-factice ; KANTAMA_ESSAI doit être posé)
//
// AUCUN compte réel, aucun jeton réel, aucune vraie API : l'agent vise le serveur factice (boucle locale, mode essai).
// Parcours : espace Équipe → agent enrôlé → jeton Vercel chiffré dans le navigateur et signé → budget du projet créé dans
// l'écran Coûts (une devise, seuils 50/80/100) → les coûts montent : coût saisi, puis coût lu par API (le faux serveur
// ajoute une ligne de facturation, « Relire les plateformes ») → alerte 80 %, puis coût saisi → alerte 100 % (dépassé) →
// projection et sa méthode, coût d'une autre devise montré à part → tiroir d'une action qui coûte : avertissement, rien
// de bloqué → économie préparée (brouillon, jamais transmis sans signature) → jauge de la vue d'ensemble → rapport du mois
// (CSV et page imprimable) → Activité.

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, attendre, demarrerServeurs, enfants, etape, jusqua, lancer, ouvrirNavigateur, PY, SERVEUR, SUFFIXE, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, FACTICE, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !FACTICE || !CAPTURES) {
  console.error("usage : node outils/budgets_navigateur.mjs AGENT FACTICE DOSSIER_CAPTURES");
  process.exit(2);
}
if (!SUFFIXE) {
  console.error("KANTAMA_ESSAI doit être posé : l'agent n'accepte le serveur factice qu'en mode essai.");
  process.exit(2);
}
const BASE = suffixer("kantama_console_budgets");
const ESPACE = "budgets-essai";
const PROJET = "essai-budgets";
const JETON = `vcp_essai_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}_budgets`;
const dossier = mkdtempSync(join(tmpdir(), "kantama-e2e-bu-"));
const etatAgent = join(dossier, "agent");
const maintenant = new Date();
const MOIS = `${maintenant.getUTCFullYear()}-${String(maintenant.getUTCMonth() + 1).padStart(2, "0")}`;

let nav;
async function main() {
  etape("Serveur factice des plateformes (boucle locale), central, console, navigateur");
  const factice = lancer(FACTICE, ["--jeton", JETON]);
  const urlFactice = await jusqua(() => (factice.sortie.match(/factice (http:\/\/127\.0\.0\.1:\d+)/) || [])[1], 10000, 100, "serveur factice");
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(
    manifeste,
    `version: 1
project: {name: ${PROJET}, label: Essai des budgets}
environments: [production, preproduction]
connectors:
  - {name: front, label: Site vitrine, provider: vercel, env: preproduction, token: VERCEL_TOKEN, project: prj_essai, team: team_essai, costs: api}
`,
  );
  const central = await demarrerServeurs(BASE);
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const texte = () => cdp.eval("document.body.innerText");
  const texteTiroir = () => cdp.eval("(document.querySelector('.ti') || document.body).innerText");
  const fermer = async () => {
    await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await attendre(400);
  };
  const defiler = (sel, bloc = "start") => cdp.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (e) e.scrollIntoView({ block: ${JSON.stringify(bloc)} }); return !!e; })()`);
  const budget = () => cdp.eval(`(() => { const b = document.querySelector('[data-budget]'); return b ? { franchis: b.dataset.franchis, consomme: b.querySelector('[data-consomme]')?.dataset.consomme, texte: b.innerText } : null; })()`);
  const alertesBudget = () => cdp.eval("fetch('/v1/alertes').then((r) => r.json()).then((x) => x.alertes.filter((a) => a.regle === 'budget').map((a) => a.donnees.seuil + ':' + a.gravite))");

  etape("Espace par passkey, agent enrôlé et approuvé depuis la console, formule Équipe");
  await aller("/inscription");
  await remplir("Adresse", ESPACE);
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", `${ESPACE}@exemple.com`);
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
  const f = spawnSync(PY, [join(SERVEUR, "outils", "formule.py"), "changer", ESPACE, "equipe", "--raison", "essai du lot M"], {
    cwd: SERVEUR, encoding: "utf-8", env: { ...process.env, KANTAMA_BASE_URL: `postgresql+asyncpg://kantama:kantama@127.0.0.1:5510/${BASE}`, PYTHONIOENCODING: "utf-8" },
  });
  if (f.status !== 0) throw new Error(f.stderr);
  const agent = lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etatAgent, "--sondes", "0", "--mesures", "0", "--sauvegardes", "0",
    "--derive", "0", "--connecteurs", "5s", "--essai-connecteurs", urlFactice]);
  await jusqua(() => /ESSAI : les connecteurs visent le serveur factice/.test(agent.sortie), 15000, 200, "agent en mode essai");
  verifier(true, "espace Équipe ; agent connecté, ses connecteurs visent le serveur factice local");

  etape("Jeton Vercel chiffré dans le navigateur pour l'agent, lot signé : l'agent lit les coûts par API");
  await jusqua(() => cdp.eval(`fetch('/v1/projets').then((r) => r.json()).then((l) => l.some((p) => p.nom === '${PROJET}'))`), 30000, 500, "projet annoncé par l'agent");
  await attendre(1500); // anti-rejeu : un ordre doit être émis après le démarrage de l'agent
  await aller(`/projets/${PROJET}/variables`);
  await voir("Chiffrées pour l'agent", 30000);
  await voir("Connecteur Vercel");
  await cliquer("^Ajouter une variable$");
  await jusqua(() => cdp.eval("document.getElementById('vr-nom') && document.getElementById('vr-nom').value === 'VERCEL_TOKEN'"), 10000, 200, "nom prérempli");
  await remplir("^Valeur$", JETON);
  await cliquer("Ajouter au lot");
  await voir("1 changement en attente");
  await cliquer("Relire et signer le lot");
  await voir("Chiffré pour");
  await cliquer("^Signer et ");
  await voir("Exécuté · reçu de l.agent", 90000);
  await fermer();
  await jusqua(() => cdp.eval(`fetch('/v1/projets/${PROJET}/couts').then((r) => r.json()).then((v) => v.lignes.some((l) => l.source === 'api'))`), 60000, 1000, "coûts lus par API");
  const base = Number(await cdp.eval(`fetch('/v1/projets/${PROJET}/couts').then((r) => r.json()).then((v) => (v.totaux[v.mois_courant] || {}).USD || '0')`));
  verifier(base >= 0 && base < 5, `coûts lus par l'API de facturation du faux serveur pour ${MOIS} : ${base.toFixed(2)} USD`);

  etape("Écran Coûts : budget du projet créé (une devise, seuils 50/80/100)");
  await aller("/couts");
  await voir("Budgets", 20000);
  await voir("Aucun budget");
  await cliquer("^Nouveau budget$");
  await remplir("^Libellé$", "Budget essai");
  await remplir("^Projet$", PROJET);
  await remplir("^Par mois$", "50");
  await remplir("^Devise$", "usd");
  await remplir("^Seuils", "50, 80, 100");
  await cliquer("^Créer le budget$");
  await jusqua(budget, 15000, 250, "budget affiché");
  const b0 = await budget();
  verifier(/Budget essai/.test(b0.texte) && /50,00 USD/.test(b0.texte) && b0.franchis === "", `budget créé en USD (devise mise en majuscules) : ${b0.consomme} USD consommés, aucun seuil franchi`);
  await capturer("budget-cree");

  etape("Les coûts montent : coût saisi (20 USD), puis coût lu par API (+20 USD) → alerte 80 %");
  const saisir = async (libelle, montant, devise) => {
    await aller(`/projets/${PROJET}/couts`);
    await voir("Par plateforme et par mois", 20000);
    await cliquer("Saisir un coût mensuel");
    await remplir("^Plateforme$", "serveur");
    await remplir("^Libellé$", libelle);
    await remplir("^Montant mensuel$", montant);
    await remplir("^Devise$", devise);
    await cliquer("^Enregistrer$");
    await voir("Coûts saisis");
    await voir(libelle);
  };
  await saisir("VPS de production", "20", "USD");
  await saisir("Hébergement en euros", "300", "EUR");
  const facture = await fetch(`${urlFactice}/factice/charges`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ debut: `${MOIS}-02T00:00:00Z`, cout: 20 }) });
  verifier(facture.ok, "faux serveur : une ligne de facturation de 20 USD ajoutée au projet Vercel d'essai");
  await aller(`/projets/${PROJET}`);
  await cliquer("Relire les plateformes");
  await jusqua(() => cdp.eval(`fetch('/v1/budgets').then((r) => r.json()).then((v) => v.budgets[0].etat.franchis.includes(80))`), 60000, 1000, "seuil de 80 % franchi");
  verifier(JSON.stringify(await alertesBudget()) === JSON.stringify(["80:alerte"]), "une seule alerte ouverte : 80 % (celle de 50 % n'est pas répétée), gravité alerte");
  await aller("/couts");
  await jusqua(async () => (await budget())?.franchis === "50,80", 15000, 250, "budget à jour");
  const b1 = await budget();
  verifier(/franchis : 50 %, 80 %/.test(b1.texte) && /Non compté \(autre devise, jamais converti\) : 300,00 EUR/.test(b1.texte), `${b1.consomme} USD consommés ; les 300 EUR sont montrés à part, jamais convertis`);
  verifier(/Projection : .* en fin de mois|Projection indisponible/.test(b1.texte), "projection de fin de mois affichée comme telle (ou indisponible, sans chiffre inventé)");
  if (/Projection : /.test(b1.texte)) {
    await cliquer("^Méthode$");
    await voir("Projection linéaire sur les relevés réels");
    verifier(/relevés après .* j × \d+ ÷ /.test(await texte()), "méthode : le calcul de chaque coût lu par API, refaisable à la main");
  }
  await defiler("[data-budget]");
  await capturer("budget-80");
  await aller("/alertes");
  await voir("Budget « Budget essai » : 80 % atteints", 20000);
  await capturer("alerte-80");

  etape("Coût saisi (+10 USD) → 100 % : budget dépassé");
  await saisir("Sauvegardes externes", "10", "USD");
  await jusqua(async () => JSON.stringify(await alertesBudget()) === JSON.stringify(["100:alerte"]), 20000, 500, "alerte de dépassement");
  verifier(true, "alerte 100 % ouverte, celle de 80 % fermée (« seuil suivant ») ; gravité alerte (panne non choisie)");
  await aller("/alertes");
  await voir("Budget « Budget essai » dépassé", 20000);
  await capturer("alerte-100");
  await aller("/couts");
  await jusqua(async () => (await budget())?.franchis === "50,80,100", 15000, 250, "budget dépassé à l'écran");
  const b2 = await budget();
  verifier(/Économies possibles, à signer/.test(b2.texte) && /en pause/.test(b2.texte), "économie proposée : mettre le projet en pause (à préparer puis signer)");
  await defiler("[data-budget]");
  await capturer("budget-depasse");

  etape("Économie préparée : brouillon dans le tiroir, jamais transmis sans signature");
  await jusqua(() => cdp.eval("(() => { const b = document.querySelector('[data-suggestion=\"core.project.pause\"]'); if (!b) return false; b.click(); return true; })()"), 15000, 250, "bouton Préparer");
  await voir("Sceau de l.ordre", 20000);
  verifier(/core\.project\.pause/.test(await texteTiroir()), "tiroir : core.project.pause relu dans les octets, en attente de signature");
  await capturer("economie-preparee");
  await fermer();
  const pause = await cdp.eval("fetch('/v1/ordres').then((r) => r.json()).then((l) => l.filter((o) => o.action === 'core.project.pause').map((o) => o.statut + ':' + (o.transmis_le || 0)))");
  verifier(pause.length === 1 && /^(draft|expired):0$/.test(pause[0]), `ordre de pause : ${pause[0]} — jamais transmis à l'agent sans signature`);

  etape("Tiroir d'une action qui coûte : le budget dépassé avertit, rien n'est bloqué");
  await aller(`/projets/${PROJET}`);
  await voir("Déploiements", 30000);
  await jusqua(
    () => cdp.eval(`(() => { const s = document.querySelector('[data-connecteur="front"] [data-section="deployments"]'); const b = s && [...s.querySelectorAll('button')].find((x) => x.innerText.trim() === 'Redéployer' && !x.disabled); if (!b) return false; b.click(); return true; })()`),
    15000,
    250,
    "bouton Redéployer",
  );
  await voir("Sceau de l.ordre");
  await voir("Budget dépassé");
  const t1 = await texteTiroir();
  verifier(/Budget « Budget essai » dépassé ce mois-ci/.test(t1) && /rien n'est bloqué/.test(t1), "avertissement dans le tiroir de core.vercel.redeploy");
  verifier(/Signer et /.test(t1), "la signature reste proposée : un budget ne bloque rien");
  await capturer("tiroir-avertissement");
  await fermer();

  etape("Vue d'ensemble : jauge du budget du projet");
  await aller("/");
  await jusqua(() => cdp.eval(`(() => { const c = document.querySelector('[data-budget-projet="${PROJET}"]'); return !!c && /USD/.test(c.innerText) && !!c.querySelector('.bu-j.depasse'); })()`), 20000, 250, "jauge de la vue d'ensemble");
  verifier(true, "colonne Budget : jauge rouge (dépassé), pourcentage et devise");
  await defiler(`[data-budget-projet="${PROJET}"]`, "center");
  await capturer("vue-ensemble-jauge");

  etape("Rapport du mois : CSV et page imprimable");
  const csv = await cdp.eval(`fetch('/v1/budgets/rapport.csv?mois=${MOIS}').then(async (r) => r.headers.get('content-type') + '\\n' + (await r.text()))`);
  verifier(/^text\/csv/.test(csv) && /type;mois;projet;plateforme;poste;source;devise;montant/.test(csv), "CSV : en-tête attendu");
  verifier(new RegExp(`budget;${MOIS};${PROJET};\\(toutes\\);Budget essai;;USD;`).test(csv) && /;EUR;300\.00/.test(csv) && /;saisi;USD;20\.00/.test(csv), "CSV : le budget, les coûts saisis et lus par API, l'euro à part");
  await aller(`/v1/budgets/rapport?mois=${MOIS}&format=html`);
  await voir("Rapport mensuel des coûts", 15000);
  const t2 = await texte();
  verifier(/Budget essai/.test(t2) && /Totaux par devise/.test(t2) && /EUR/.test(t2) && /USD/.test(t2), "page imprimable : budgets et totaux par devise");
  await capturer("rapport-imprimable");

  etape("Activité : seuils franchis inscrits au journal chaîné");
  await aller("/activite");
  await voir("Chaîne intacte", 20000);
  const t3 = await texte();
  verifier(/Budget créé · Budget essai/.test(t3) && /Budget à 80 % · Budget essai/.test(t3) && /Budget dépassé · Budget essai/.test(t3), "Activité : budget créé, 80 %, dépassé");
  await capturer("activite");
  verifier(nav.erreursConsole.length === 0, `aucune erreur dans la console du navigateur${nav.erreursConsole.length ? ` : ${nav.erreursConsole.slice(0, 3).join(" | ")}` : ""}`);
  agent.kill();
  factice.kill();
}

main()
  .catch(async (e) => {
    verifier(false, e.message);
    if (nav) await nav.diagnostic();
    for (const p of enfants) if (/agent|factice/.test(p.spawnargs.join(" "))) console.error(`--- ${p.spawnargs.slice(1, 3).join(" ")}\n${p.sortie.slice(-2500)}`);
  })
  .finally(() => terminer());
