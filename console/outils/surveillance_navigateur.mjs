// Essai de bout en bout du lot 5 (surveillance), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + vrai agent + vrai service HTTP local + vrai récepteur de webhooks.
//
//   pnpm build && node outils/surveillance_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES
//
// Sans Docker : le service surveillé est un petit serveur HTTP local déclaré par `health.http`. Parcours :
// espace créé par passkey → agent enrôlé (sondes toutes les 2 s) → sonde saine dans la vue du projet →
// webhook réglé depuis la console (secret montré une fois, essai reçu et signature HMAC vérifiée) →
// projet publié sur la page de statut → le service TOMBE → alerte ouverte visible (page Alertes, badge du
// cadre, vue d'ensemble) et webhook « alerte.ouverte » reçu, signé → prise en main → le service REVIENT →
// alerte résolue d'elle-même, webhook « alerte.resolue » → Activité → page de statut publique lue SANS
// session, sans aucune donnée sensible. Tout ce qui a été lancé est arrêté à la fin.

import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, attendre, demarrerServeurs, enfants, etape, jusqua, lancer, ouvrirNavigateur, portAuHasard, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/surveillance_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
// Le central des essais accepte un webhook en http:// vers 127.0.0.1 (refusé en production).
process.env.KANTAMA_WEBHOOK_RESEAU_LOCAL = "true";

const dossier = mkdtempSync(join(tmpdir(), "kantama-e2e5-nav-"));
const serveurs = [];

// ── Service surveillé : répond 200 sur /sante ; on le coupe puis on le relance SUR LE MÊME PORT ──
const PORT_SERVICE = await portAuHasard();
let service = null;
function demarrerService() {
  return new Promise((ok) => {
    service = http.createServer((req, res) => {
      res.writeHead(req.url === "/sante" ? 200 : 404, { "Content-Type": "text/plain" });
      res.end("ok");
    });
    service.listen(PORT_SERVICE, "127.0.0.1", ok);
  });
}
function arreterService() {
  return new Promise((ok) => {
    if (!service) return ok();
    service.closeAllConnections();
    service.close(() => ok());
    service = null;
  });
}

// ── Récepteur de webhooks : garde le corps BRUT pour vérifier la signature ──
const recus = [];
const recepteur = http.createServer((req, res) => {
  const morceaux = [];
  req.on("data", (d) => morceaux.push(d));
  req.on("end", () => {
    recus.push({ entetes: req.headers, corps: Buffer.concat(morceaux) });
    res.writeHead(204);
    res.end();
  });
});
serveurs.push(recepteur);
const PORT_RECEPTEUR = await portAuHasard();
await new Promise((ok) => recepteur.listen(PORT_RECEPTEUR, "127.0.0.1", ok));
const URL_WEBHOOK = `http://127.0.0.1:${PORT_RECEPTEUR}/kantama`;

/** Ce que doit faire un récepteur : HMAC-SHA256(secret, "<t>." ‖ corps brut), horodatage récent. */
function signatureValide(secret, r) {
  const [t, v1] = String(r.entetes["kantama-signature"] ?? "").split(",").map((x) => x.split("=")[1]);
  if (!t || !v1 || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const attendu = createHmac("sha256", secret).update(`${t}.`).update(r.corps).digest();
  const recu = Buffer.from(v1, "hex");
  return recu.length === attendu.length && timingSafeEqual(recu, attendu);
}
const recusDe = (evenement) => recus.filter((r) => r.entetes["kantama-evenement"] === evenement);

let nav;
let agent;
async function main() {
  etape(`Service surveillé sur 127.0.0.1:${PORT_SERVICE}, récepteur de webhooks, central, console, navigateur`);
  await demarrerService();
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(
    manifeste,
    `version: 1
project: {name: essai-surveillance, label: Essai de surveillance}
environments: [production]
services:
  - name: api
    kind: compose
    compose: compose.yml
    health: {http: "http://127.0.0.1:${PORT_SERVICE}/sante", expect: 200}
`,
  );
  const central = await demarrerServeurs(suffixer("kantama_console5"));
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const texte = () => cdp.eval("document.body.innerText");

  etape("Espace par passkey, puis agent enrôlé, approuvé et connecté (sondes toutes les 2 s)");
  await aller("/inscription");
  await remplir("Adresse", "surveillance");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "surveillance@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => cdp.eval("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await jusqua(() => cdp.eval(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "parcours d'ajout de serveur ouvert");
  const code = await jusqua(() => cdp.eval("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code d'enrôlement");
  const etatAgent = join(dossier, "agent");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", central, "--code", code, "--dossier", etatAgent]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await voir(empreinte.split(" ")[0]);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  agent = lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etatAgent, "--sondes", "2s"]);
  verifier(true, "agent enrôlé, approuvé et connecté");

  etape("Vue du projet : la sonde répond");
  await jusqua(() => cdp.eval("fetch('/v1/projets').then(r => r.json()).then(l => l.some(p => p.nom === 'essai-surveillance'))"), 30000, 300, "projet annoncé par l'agent");
  await aller("/projets/essai-surveillance");
  await voir("répond · \\d+ ms", 30000);
  verifier(/127\.0\.0\.1:\d+\/sante/.test(await texte()), "la console du propriétaire montre l'adresse sondée et la latence");
  // Écrans fidèles : l'indicateur de la planche est la disponibilité tirée des sondes (la table des sondes reste dessous).
  await voir("Disponibilité · 30 j\\s*100\\s*%", 30000);
  verifier(/Disponibilité · 30 j\s*100\s*%/.test(await texte()) && (await texte()).match(/répond · \d+ ms/g)?.length === 1, "indicateur « Disponibilité · 30 j » à 100 % et une sonde qui répond");
  await capturer("projet-sonde-saine");

  etape("Réglages : webhook (secret montré une fois, essai signé) et publication sur la page de statut");
  await aller("/alertes/reglages");
  await voir("Webhook de l'espace");
  await remplir("Adresse du webhook", URL_WEBHOOK);
  await cliquer("^Enregistrer$");
  const secret = await jusqua(() => cdp.eval("document.querySelector('[data-secret]')?.innerText.trim()"), 15000, 250, "secret affiché");
  verifier(/^whsec_[A-Za-z0-9_-]{40,}$/.test(secret), "secret de signature affiché (whsec_…)");
  await capturer("reglages-secret-unique");
  await cliquer("Envoyer un essai");
  await voir("Essai reçu : réponse 204");
  verifier(recusDe("webhook.essai").length === 1 && signatureValide(secret, recusDe("webhook.essai")[0]), "essai reçu par le récepteur, signature HMAC valide");
  verifier(!signatureValide("whsec_autre", recusDe("webhook.essai")[0]), "la même requête est refusée avec un autre secret");
  await cliquer("^Publier$");
  await voir("Essai de surveillance\\s*publié");
  await aller("/alertes/reglages");
  await voir("Secret en place");
  verifier(!(await texte()).includes(secret), "après rechargement, le secret n'est plus jamais affiché");
  await capturer("reglages-publie");

  etape("Le service TOMBE : alerte ouverte, visible partout, webhook signé");
  await arreterService();
  await aller("/alertes");
  await voir("essai-surveillance · api ne répond plus", 40000);
  const t1 = await texte();
  verifier(/En panne/.test(t1) && /connexion refusée/.test(t1), "page Alertes : « En panne », cause « connexion refusée »");
  verifier(/En alerte · 1/i.test(t1), "groupe « En alerte · 1 »");
  verifier(await jusqua(() => cdp.eval("[...document.querySelectorAll('.gx-n a')].some(a => /Alertes/.test(a.innerText) && a.querySelector('.gx-c.rouge')?.innerText.trim() === '1')"), 15000, 250, "badge"), "badge rouge « 1 » sur Alertes dans le cadre");
  await capturer("alerte-ouverte");
  await jusqua(() => recusDe("alerte.ouverte").length > 0, 30000, 250, "webhook alerte.ouverte");
  const ouverture = JSON.parse(recusDe("alerte.ouverte")[0].corps);
  verifier(signatureValide(secret, recusDe("alerte.ouverte")[0]) && ouverture.alerte.titre === "essai-surveillance · api ne répond plus" && ouverture.espace === "surveillance",
    "webhook « alerte.ouverte » reçu, signé, avec le titre de l'alerte");
  await aller("/");
  await voir("1 alerte\\b");
  // Planche v8 (C:accueil) : puce « 1 alerte », alerte listée dans « Alertes et incidents », projet en panne.
  verifier(/api ne répond plus/.test(await texte()) && (await cdp.eval("!!document.querySelector('.gx-tb tbody tr .d.panne')")),
    "vue d'ensemble : puce « 1 alerte », alerte listée, projet en panne dans le tableau");
  await capturer("vue-ensemble-alerte");
  await aller("/projets/essai-surveillance");
  await voir("connexion refusée · \\d+ de suite");
  await capturer("projet-sonde-en-echec");

  etape("Prise en main, puis le service REVIENT : résolution automatique");
  await aller("/alertes");
  await cliquer("Prendre en main");
  await voir("Pris en main");
  verifier(/Ibrahima D\./.test(await texte()), "« Pris en main » par Ibrahima D.");
  verifier(await jusqua(() => cdp.eval("![...document.querySelectorAll('.gx-n a')].some(a => /Alertes/.test(a.innerText) && a.querySelector('.gx-c.rouge'))"), 10000, 250, "badge retiré"), "badge retiré une fois l'alerte prise en main");
  await capturer("alerte-prise-en-main");
  await demarrerService();
  await jusqua(() => recusDe("alerte.resolue").length > 0, 40000, 250, "webhook alerte.resolue");
  const resolution = JSON.parse(recusDe("alerte.resolue")[0].corps);
  verifier(signatureValide(secret, recusDe("alerte.resolue")[0]) && resolution.alerte.etat === "resolue" && resolution.alerte.cause === "retour", "webhook « alerte.resolue » reçu, signé, cause « retour »");
  await voir("Aucune alerte ouverte", 20000);
  await aller("/alertes?f=resolues");
  await voir("le service répond de nouveau");
  verifier(/Résolue/.test(await texte()), "liste des résolues : « Résolue · le service répond de nouveau »");
  await capturer("alerte-resolue");
  verifier(recusDe("alerte.prise_en_main").length === 1, "webhook « alerte.prise_en_main » reçu aussi");

  etape("Activité : les changements d'état sont dans le journal chaîné");
  await aller("/activite?f=alertes");
  await voir("Alerte · essai-surveillance · api ne répond plus");
  const ta = await texte();
  verifier(/Prise en main · essai-surveillance/.test(ta) && /Résolue · essai-surveillance/.test(ta) && /Webhook enregistré/.test(ta) && /Projet publié sur la page de statut/.test(ta),
    "Activité (filtre Alertes) : ouverture, prise en main, résolution, webhook, publication");
  await aller("/activite");
  await voir("Chaîne intacte");
  verifier(true, "journal chaîné intact");
  await capturer("activite-alertes");

  etape("Page de statut publique, lue SANS session");
  await cdp.envoyer("Network.enable");
  await cdp.envoyer("Network.clearBrowserCookies");
  const sansSession = await cdp.eval("fetch('/v1/surveillance').then(r => r.status)");
  verifier(sansSession === 401, `plus de session : /v1/surveillance répond ${sansSession}`);
  await aller("/statut/surveillance");
  await voir("Tous les services fonctionnent");
  const ts = await texte();
  verifier(/Essai de surveillance/.test(ts) && /\bapi\b/.test(ts) && /Opérationnel/.test(ts) && /% de disponibilité/.test(ts), "service « api » opérationnel, disponibilité affichée");
  verifier(/api indisponible/.test(ts) && /résolu/.test(ts), "incident « api indisponible » résolu dans l'historique");
  verifier((await cdp.eval("document.querySelectorAll('.st-b i').length")) === 90, "90 barres de jours");
  // Ce que reçoit le navigateur (réponse publique du central) et ce qu'il affiche.
  const json = await cdp.eval("fetch('/v1/public/statut/surveillance', { credentials: 'omit' }).then(r => r.text())");
  const interdits = ["127.0.0.1", String(PORT_SERVICE), "/sante", hostname(), "connexion refusée", empreinte.replace(/ /g, ""), "agt_", "snd_", "alr_", "health/", "kantama.yaml"];
  const fuites = interdits.filter((m) => json.includes(m) || ts.includes(m));
  verifier(json.includes('"composants"') && fuites.length === 0, `aucune donnée sensible dans la réponse publique ni dans la page${fuites.length ? ` : ${fuites.join(", ")}` : ""}`);
  await capturer("statut-public");
  verifier(nav.erreursConsole.length === 0, `aucune erreur dans la console du navigateur${nav.erreursConsole.length ? ` : ${nav.erreursConsole.slice(0, 3).join(" | ")}` : ""}`);
}

main()
  .catch(async (e) => {
    verifier(false, e.message);
    if (nav) await nav.diagnostic();
    for (const p of enfants) if (/agent/.test(p.spawnargs.join(" "))) console.error(`--- ${p.spawnargs.slice(1, 3).join(" ")}\n${p.sortie.slice(-2500)}`);
  })
  .finally(async () => {
    agent?.kill();
    await arreterService();
    for (const s of serveurs) s.close();
    await attendre(200);
    terminer();
  });
