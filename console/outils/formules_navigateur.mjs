// Essai des formules DANS UN VRAI NAVIGATEUR :
//   console (next start) + central (base neuve) + Chrome headless (passkey virtuelle) ; sans agent Go ni Docker :
//   les agents sont des identités Ed25519 qui s'enrôlent comme le vrai agent (code + preuve), en attente d'approbation.
//
//   pnpm build && node outils/formules_navigateur.mjs DOSSIER_CAPTURES
//
// Parcours : espace Solo → deux agents enrôlés → « Ajouter un serveur » refusé (402, message clair, lien vers la
// formule) → écran Formule (usage, limite atteinte) → « Essayer Équipe 14 jours » (immédiat) → un 3e agent
// s'enrôle → échéance de l'essai par la commande d'administration à une date injectée (aucune attente réelle) :
// retour à Solo, avis dans la console, rien de supprimé (3 agents « au-delà de la formule ») → formule accordée
// par l'administration puis « Revenir à Solo » (immédiat, sans perte) → écran au téléphone (390 px).

import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { join, resolve } from "node:path";
import { AIDES, PY, SERVEUR, demarrerServeurs, etape, jusqua, ouvrirNavigateur, suffixer, terminer, verifier } from "./commun.mjs";

const [CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!CAPTURES) {
  console.error("usage : node outils/formules_navigateur.mjs DOSSIER_CAPTURES");
  process.exit(2);
}
const BASE = suffixer("kantama_formules");
const ESPACE = "formules";
const b64 = (b) => Buffer.from(b).toString("base64url");

/** Un agent tel que le binaire s'enrôle : clé Ed25519, empreinte = SHA-256(clé publique)[:8], preuve sur le code. */
async function enroler(central, code, hote) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const brute = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const empreinte = createHash("sha256").update(brute).digest().subarray(0, 8).toString("hex");
  const preuve = sign(null, Buffer.concat([Buffer.from("kantama/enrolement/v1"), Buffer.from([0]), Buffer.from(code), Buffer.from([0]), Buffer.from(empreinte)]), privateKey);
  const r = await fetch(`${central}/v1/agents/enrolement`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, public_key: b64(brute), fingerprint: empreinte, hostname: hote, version: "0.9.0", os: "linux/amd64", proof: b64(preuve) }),
  });
  return { statut: r.status, corps: await r.json() };
}

/** Commande d'administration du central (serveur/outils/formule.py), sur la base de l'essai. */
function administration(...args) {
  const r = spawnSync(PY, [join(SERVEUR, "outils", "formule.py"), ...args], {
    cwd: SERVEUR,
    encoding: "utf-8",
    env: { ...process.env, KANTAMA_BASE_URL: `postgresql+asyncpg://kantama:kantama@127.0.0.1:5510/${BASE}`, PYTHONIOENCODING: "utf-8", KANTAMA_PUSH_URL: "http://127.0.0.1:9/push-desactive-dans-les-essais" },
  });
  if (r.status !== 0) throw new Error(`outils/formule.py ${args.join(" ")} : ${r.stderr}`);
  return JSON.parse(r.stdout);
}

let nav;
async function main() {
  const central = await demarrerServeurs(BASE);
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const texte = () => cdp.eval("document.body.innerText");
  const ev = (js) => cdp.eval(js);
  const api = (chemin, methode = "GET") => ev(`fetch(${JSON.stringify(chemin)}, { method: ${JSON.stringify(methode)} }).then(async (r) => ({ statut: r.status, corps: await r.json().catch(() => null) }))`);
  const formule = async () => (await api("/v1/formule")).corps;
  // Clic sur un bouton du panneau principal ou de la fenêtre de confirmation (jamais la barre latérale).
  const cliquerDans = (sel, re) =>
    jusqua(() => ev(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.getClientRects().length && !x.disabled && new RegExp(${JSON.stringify(re)}, 'i').test(x.innerText.trim())); if (!b) return false; b.click(); return true; })()`), 15000, 250, `bouton /${re}/`);

  etape("Espace Solo par passkey, deux agents enrôlés (en attente d'approbation : ils comptent)");
  await aller("/inscription");
  await remplir("Adresse", ESPACE);
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "formules@exemple.com");
  await remplir("Nom de cet appareil", "PC HP · Windows Hello");
  await cliquer("Créer ma passkey");
  await jusqua(() => ev("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  for (const hote of ["srv-1", "srv-2"]) {
    const c = await api("/v1/agents/codes", "POST");
    const r = await enroler(central, c.corps.code, hote);
    verifier(r.statut === 201, `agent ${hote} enrôlé (code émis tant qu'il restait une place)`);
  }
  let f = await formule();
  verifier(f.formule === "solo" && f.usage.agents === 2 && f.droits.agents === 2, "formule Solo par défaut ; 2 agents sur 2");

  etape("Limite atteinte : « Ajouter un serveur » refusé, message clair et lien vers la formule");
  await aller("/agents?ajout=1");
  await voir("La formule Solo compte 2 agents au plus");
  const t1 = await texte();
  verifier(/Rien d.existant n.est bloqué/.test(t1) && /Voir la formule/.test(t1), "refus 402 expliqué en français, rien d'existant bloqué, lien « Voir la formule »");
  const brut = await api("/v1/agents/codes", "POST");
  verifier(brut.statut === 402 && brut.corps.detail.code === "limite_formule" && brut.corps.detail.ressource === "agents", "le central répond 402 « limite_formule » (agents)");
  await capturer("limite-agents");
  await cliquerDans(".gx-m a", "^Voir la formule$");
  await jusqua(() => ev("location.pathname === '/formule'"), 15000, 250, "arrivée sur /formule");

  etape("Écran Formule : formule actuelle, usage par rapport aux limites, comparatif lu dans la table du central");
  await voir("Formule Solo");
  await voir("limite atteinte");
  const t2 = await texte();
  verifier(/Essayer Équipe 14 jours/.test(t2) && !/Revenir à Solo/.test(t2), "Solo : « Essayer Équipe 14 jours », pas de retour à Solo");
  verifier(await ev("document.querySelector('[data-ressource=agents]')?.innerText.includes('limite atteinte')"), "ligne Agents : 2 / 2, limite atteinte");
  verifier(/Ce que comprend chaque formule/.test(t2) && /à venir/.test(t2) && /illimités/.test(t2), "comparatif des trois formules ; les fonctions pas encore construites disent « à venir »");
  await capturer("formule-solo");

  etape("Essai Équipe : immédiat, sans moyen de paiement, une seule fois");
  await cliquerDans(".gx-m button", "^Essayer Équipe 14 jours$");
  await voir("L.essai ne se prend qu.une fois");
  await capturer("essai-confirmation");
  await cliquerDans(".mo button", "^Commencer l.essai$");
  await voir("14 jours restants");
  f = await formule();
  verifier(f.formule === "equipe" && f.origine === "essai" && f.essai.actif && f.essai.fin - f.essai.debut === 14 * 86400, "Équipe tout de suite ; échéance à 14 jours");
  verifier(!/Essayer Équipe/.test(await texte()) && /Revenir à Solo/.test(await texte()), "plus d'essai proposé ; « Revenir à Solo » proposé");
  await capturer("formule-essai");
  const c3 = await api("/v1/agents/codes", "POST");
  verifier(c3.statut === 201 && (await enroler(central, c3.corps.code, "srv-3")).statut === 201, "en Équipe, un 3e agent s'enrôle");
  const journal = (await api("/v1/journal?derniers=100")).corps.map((e) => e.type);
  verifier(journal.includes("formule.essai_commence") && journal.includes("formule.changee"), "changement inscrit au journal chaîné");

  etape("Échéance de l'essai (horloge injectée à la commande d'administration, aucune attente) : retour à Solo, avis");
  await aller("/agents");
  const faits = administration("echeances", "--a", String(f.essai.fin));
  verifier(faits.faits.some((x) => x.espace === ESPACE && x.evenement === "essai_termine"), "la commande applique l'échéance à la date de fin");
  await voir("L.essai Équipe est terminé : l.espace est revenu à Solo", 15000);
  verifier(await ev("!!document.querySelector('.k-toast.k-avis')"), "avis dans la console (reçu par le flux, sans recharger)");
  await capturer("avis-fin-essai");
  await aller("/formule");
  await voir("L.essai Équipe est terminé");
  await voir("au-delà de la formule");
  const t3 = await texte();
  verifier(/Formule Solo/.test(t3) && /Aucun nouvel agent ne peut être ajouté/.test(t3), "Solo ; 3 agents gardés, signalés « au-delà de la formule », plus aucun ajout");
  verifier(/L.essai Équipe a déjà été pris/.test(t3) && !/Essayer Équipe/.test(t3), "l'essai ne se reprend pas");
  await capturer("formule-apres-essai");
  await cliquerDans(".gx-m button", "^J.ai lu$");
  await jusqua(async () => !/L.essai Équipe est terminé/.test(await texte()), 10000, 250, "avis lu");
  verifier((await formule()).avis === null, "avis fermé une fois lu");
  verifier((await api("/v1/agents")).corps.length === 3, "aucun agent supprimé");

  etape("Formule accordée par l'administration, puis « Revenir à Solo » depuis la console : immédiat, sans perte");
  administration("changer", ESPACE, "equipe", "--raison", "essai du harnais");
  await aller("/formule");
  await voir("Formule Équipe");
  await voir("accordée par l.administration");
  await cliquerDans(".gx-m button", "^Revenir à Solo$");
  await voir("Le retour à Solo prend effet tout de suite");
  await capturer("retour-solo-confirmation");
  await cliquerDans(".mo button", "^Revenir à Solo$");
  await voir("Formule Solo");
  f = await formule();
  verifier(f.formule === "solo" && f.usage.agents === 3 && f.depassements.includes("agents"), "Solo tout de suite ; les 3 agents restent, signalés");
  const ajout = await api("/v1/agents/codes", "POST");
  verifier(ajout.statut === 402, "au-delà de la formule : un nouvel agent est refusé");
  await capturer("formule-retour-solo");

  etape("Au téléphone (390 px) : l'écran Formule tient sans défilement horizontal");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await aller("/formule");
  await voir("Formule Solo");
  verifier(await ev("document.documentElement.scrollWidth <= window.innerWidth + 1"), "aucun défilement horizontal à 390 px");
  await capturer("T_formule");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  verifier(nav.erreursConsole.filter((e) => !/Failed to load resource/.test(e)).length === 0, `aucune erreur dans la console du navigateur${nav.erreursConsole.length ? ` (${nav.erreursConsole.length} réponse(s) d'erreur attendue(s) : 402)` : ""}`);
}

main()
  .catch(async (e) => {
    verifier(false, e.message);
    await nav?.diagnostic();
  })
  .finally(() => terminer());
void AIDES;
