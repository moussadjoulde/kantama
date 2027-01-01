// Essai de la facturation (lot C) DANS UN VRAI NAVIGATEUR, contre de FAUX prestataires locaux
// (serveur/outils/faux_prestataires.py) : jamais de vrai compte, de vraie clé ni d'appel aux vrais services.
//
//   pnpm build && node outils/facturation_navigateur.mjs DOSSIER_CAPTURES
//
// Ports des faux prestataires : KANTAMA_PORT_STRIPE (18431) et KANTAMA_PORT_DJOMY (18432).
// Parcours : espace Solo → écran Formule (« Passer à Équipe », aucune facture) → fenêtre (rythme, carte) →
// page du faux Stripe : « Carte refusée » → retour, refus dit, rien n'a changé → de nouveau, « Payer » → retour :
// revérifié auprès du prestataire, Équipe payée, facture dans l'historique → facture imprimable (émetteur non
// configuré dit en clair) → échéance à une date injectée, carte refusée au prélèvement : impayé, avis dans la
// console (écran Formule et bandeau sur les autres pages), Équipe gardée 7 jours → fin de la grâce : retour à Solo,
// rien de supprimé, facture annulée → passage à Équipe par mobile money (faux Djomy, francs guinéens) → 390 px.
// Les webhooks des faux prestataires passent par le relais /v1 de la console (signatures transmises).

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { CONSOLE_URL, PY, SERVEUR, demarrerServeurs, etape, jusqua, lancer, ouvrirNavigateur, portLibre, suffixer, terminer, verifier } from "./commun.mjs";

const [CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!CAPTURES) {
  console.error("usage : node outils/facturation_navigateur.mjs DOSSIER_CAPTURES");
  process.exit(2);
}
const BASE = suffixer("kantama_facturation");
const ESPACE = "facturation";
const JOUR = 86400;
const PORT_STRIPE = Number(process.env.KANTAMA_PORT_STRIPE ?? 18431);
const PORT_DJOMY = Number(process.env.KANTAMA_PORT_DJOMY ?? 18432);
// Secrets d'ESSAI, tirés au hasard à chaque passage (jamais une vraie clé).
const SECRETS = {
  KANTAMA_STRIPE_CLE_SECRETE: `sk_test_FAUX_${randomBytes(12).toString("hex")}`,
  KANTAMA_STRIPE_SECRET_WEBHOOK: `whsec_FAUX_${randomBytes(12).toString("hex")}`,
  KANTAMA_DJOMY_CLIENT_ID: `djomy-essai-${randomBytes(4).toString("hex")}`,
  KANTAMA_DJOMY_CLIENT_SECRET: `djomy_FAUX_${randomBytes(12).toString("hex")}`,
};
const REGLAGES = {
  ...SECRETS,
  KANTAMA_STRIPE_URL: `http://127.0.0.1:${PORT_STRIPE}`,
  KANTAMA_DJOMY_URL: `http://127.0.0.1:${PORT_DJOMY}`,
  KANTAMA_PRIX_GNF_MEMBRE_MOIS: "250000",
  KANTAMA_PRIX_GNF_MEMBRE_AN: "2500000",
};

/** Commande d'administration de la facturation (serveur/outils/facturation.py), sur la base de l'essai. */
function administration(...args) {
  const r = spawnSync(PY, [join(SERVEUR, "outils", "facturation.py"), ...args], {
    cwd: SERVEUR,
    encoding: "utf-8",
    env: { ...process.env, ...REGLAGES, KANTAMA_BASE_URL: `postgresql+asyncpg://kantama:kantama@127.0.0.1:5510/${BASE}`, PYTHONIOENCODING: "utf-8", KANTAMA_PUSH_URL: "http://127.0.0.1:9/push-desactive-dans-les-essais" },
  });
  if (r.status !== 0) throw new Error(`outils/facturation.py ${args.join(" ")} : ${r.stderr}`);
  return JSON.parse(r.stdout);
}

let nav;
async function main() {
  for (const p of [PORT_STRIPE, PORT_DJOMY]) if (!(await portLibre(p))) throw new Error(`le port ${p} est occupé (KANTAMA_PORT_STRIPE / KANTAMA_PORT_DJOMY)`);
  lancer(PY, [join(SERVEUR, "outils", "faux_prestataires.py"), "--port-stripe", String(PORT_STRIPE), "--port-djomy", String(PORT_DJOMY),
    "--webhook-stripe", `${CONSOLE_URL}/v1/facturation/webhooks/stripe`, "--webhook-djomy", `${CONSOLE_URL}/v1/facturation/webhooks/djomy`], { env: { ...process.env, ...SECRETS } });
  await jusqua(async () => !(await portLibre(PORT_STRIPE)) && !(await portLibre(PORT_DJOMY)), 15000, 200, "faux prestataires");
  await demarrerServeurs(BASE, { envCentral: REGLAGES });
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const ev = (js) => cdp.eval(js);
  const texte = () => ev("document.body.innerText");
  const api = (chemin, methode = "GET") => ev(`fetch(${JSON.stringify(chemin)}, { method: ${JSON.stringify(methode)} }).then(async (r) => ({ statut: r.status, corps: await r.json().catch(() => null) }))`);
  const formule = async () => (await api("/v1/formule")).corps;
  const facturation = async () => (await api("/v1/facturation")).corps;
  const cliquerDans = (sel, re) =>
    jusqua(() => ev(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.getClientRects().length && !x.disabled && new RegExp(${JSON.stringify(re)}, 'i').test(x.innerText.trim())); if (!b) return false; b.click(); return true; })()`), 15000, 250, `bouton /${re}/`);
  const surLePrestataire = (port) => jusqua(() => ev(`location.port === '${port}' && document.readyState === 'complete'`), 20000, 250, `page du prestataire (${port})`);
  const deRetour = () => jusqua(() => ev(`location.origin === ${JSON.stringify(CONSOLE_URL)} && location.pathname === '/formule' && document.readyState === 'complete'`), 20000, 250, "retour sur /formule");

  etape("Espace Solo ; écran Formule : « Passer à Équipe », aucune facture");
  await aller("/inscription");
  await remplir("Adresse", ESPACE);
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "facturation@exemple.com");
  await remplir("Nom de cet appareil", "PC HP · Windows Hello");
  await cliquer("Créer ma passkey");
  await jusqua(() => ev("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await aller("/formule");
  await voir("Formule Solo");
  await voir("Facturation");
  const t0 = await texte();
  verifier(/Passer à Équipe/.test(t0) && /Essayer Équipe 14 jours/.test(t0), "Solo : « Passer à Équipe » à côté de l'essai");
  verifier(/Aucune facture pour l.instant/.test(t0) && /aucun numéro de carte ne passe par Kantama/.test(t0), "aucune facture ; la carte se saisit chez le prestataire");
  await capturer("formule-solo-facturation");

  etape("Passer à Équipe : rythme, carte ; page du faux Stripe ; « Carte refusée »");
  await cliquerDans(".gx-m button", "^Passer à Équipe$");
  await voir("Moyen de paiement");
  await voir("1 membre actif × 19,00");
  verifier(/Annuel · 2 mois offerts/.test(await texte()) && /Mobile money · GNF/.test(await texte()), "rythme mensuel ou annuel ; carte ou mobile money");
  await capturer("fenetre-passage");
  await cliquerDans(".mo button", "^Continuer vers le paiement$");
  await surLePrestataire(PORT_STRIPE);
  verifier(/Payer 19,00 €/.test(await texte()) && /FACTICE/.test(await texte()), "page hébergée du faux Stripe, 19,00 €");
  await capturer("faux-stripe");
  await ev("[...document.querySelectorAll('button')].find((b) => b.innerText === 'Carte refusée').click()");
  await deRetour();
  await voir("Paiement refusé");
  let f = await formule();
  verifier(f.formule === "solo", "carte refusée : l'espace reste en Solo, rien n'a été débité");
  await capturer("carte-refusee");

  etape("De nouveau, « Payer » : revérifié auprès du prestataire, Équipe payée tout de suite, facture");
  await aller("/formule");
  await cliquerDans(".gx-m button", "^Passer à Équipe$");
  await voir("Moyen de paiement");
  await cliquerDans(".mo button", "^Continuer vers le paiement$");
  await surLePrestataire(PORT_STRIPE);
  await ev("[...document.querySelectorAll('button')].find((b) => b.innerText === 'Payer').click()");
  await deRetour();
  await voir("Paiement confirmé par le prestataire");
  await voir("Formule Équipe");
  f = await formule();
  let fa = await facturation();
  verifier(f.formule === "equipe" && f.origine === "paiement" && f.periode_payee_jusqua > Date.now() / 1000 + 27 * JOUR, "Équipe payée, période payée d'un mois");
  verifier(fa.abonnement.etat === "actif" && fa.factures.length === 1 && fa.factures[0].etat === "payee" && fa.factures[0].total === 1900, "abonnement actif ; facture payée de 19,00 €");
  const numero = fa.factures[0].numero;
  await voir(numero);
  verifier(/abonnement actif/.test(await texte()) && /Prochaine échéance/.test(await texte()), "panneau : abonnement, période payée, prochaine échéance");
  const journal = (await api("/v1/journal?derniers=100")).corps.map((e) => e.type);
  verifier(journal.includes("facturation.paiement_valide") && journal.includes("facturation.paiement_echoue") && journal.includes("formule.changee"), "paiements inscrits au journal chaîné");
  await jusqua(async () => (await (await fetch(`http://127.0.0.1:${PORT_STRIPE}/controle/etat`)).json()).webhooks.some((w) => w.type === "checkout.session.completed" && w.statut === 200), 10000, 250, "webhook reçu par le central (relais de la console)");
  verifier(true, "webhook signé reçu à travers le relais de la console (200)");
  verifier((await api("/v1/journal?derniers=100")).corps.filter((e) => e.type === "facturation.paiement_valide").length === 1, "webhook et retour du navigateur : un seul paiement validé");
  await capturer("equipe-payee");

  etape("Facture imprimable : numéro, lignes réelles, émetteur non configuré dit en clair");
  await aller(`/v1/facturation/factures/${fa.factures[0].id}/document`);
  const doc = await texte();
  verifier(doc.includes(numero) && /Émetteur non configuré/.test(doc) && /19,00/.test(doc) && /1 membre actif/.test(doc) && /Payée le/.test(doc), "facture : numéro, ligne « 1 membre actif », 19,00 €, payée, émetteur non configuré");
  await capturer("facture");

  etape("Échéance à une date injectée, carte refusée au prélèvement : impayé, avis, Équipe gardée 7 jours");
  await fetch(`http://127.0.0.1:${PORT_STRIPE}/controle/prelevement?issue=refus`, { method: "POST" });
  const fin = fa.abonnement.periode_fin;
  const r1 = administration("echeances", "--a", String(fin));
  const imp = r1.faits.find((x) => x.espace === ESPACE && x.evenement === "impaye");
  verifier(!!imp && imp.grace_jusqua === fin + 7 * JOUR, "facture de l'échéance émise, prélèvement refusé, 7 jours de grâce");
  await aller("/agents");
  await voir(`Facture ${imp.facture} à régler`, 15000);
  verifier(await ev("!!document.querySelector('.k-toast.k-avis')"), "bandeau d'avis sur les autres pages");
  await capturer("bandeau-impaye");
  await aller("/formule");
  await voir("garde Équipe jusqu.au");
  const t3 = await texte();
  verifier(/Formule Équipe/.test(t3) && /Régler la facture/.test(t3) && /aucun ordre n.est bloqué/.test(t3), "Équipe gardée ; « Régler la facture » ; aucun ordre bloqué");
  verifier(!/Annuler le retour à Solo/.test(t3), "le retour programmé par l'impayé ne s'annule pas à la main");
  await capturer("formule-impaye");
  await cliquerDans(".gx-m button", "^Régler la facture$");
  await voir(`Régler la facture ${imp.facture}`);
  verifier(!/Mobile money · GNF/.test(await ev("document.querySelector('.mo').innerText")), "facture en euros : seulement la carte");
  await capturer("fenetre-reglement");
  await cliquerDans(".mo button", "^Annuler$");

  etape("Fin de la grâce : retour à Solo, rien de supprimé, facture annulée");
  administration("echeances", "--a", String(fin + 7 * JOUR));
  await aller("/formule");
  await voir("Facture non réglée : l.espace est revenu à Solo", 15000);
  f = await formule();
  fa = await facturation();
  verifier(f.formule === "solo" && fa.abonnement.etat === "termine" && fa.factures.find((x) => x.numero === imp.facture).etat === "annulee", "Solo ; abonnement terminé ; facture annulée");
  verifier(/annulée/.test(await texte()) && /Passer à Équipe/.test(await texte()), "historique : facture annulée ; on peut repasser à Équipe");
  await capturer("retour-solo-impaye");
  await cliquerDans(".gx-m button", "^J.ai lu$");

  etape("Passer à Équipe par mobile money (faux Djomy, francs guinéens)");
  await aller("/formule");
  await cliquerDans(".gx-m button", "^Passer à Équipe$");
  await voir("Moyen de paiement");
  await cliquerDans(".mo button", "^Mobile money · GNF$");
  await voir("250\\s000\\sGNF");
  await capturer("fenetre-mobile-money");
  await cliquerDans(".mo button", "^Continuer vers le paiement$");
  await surLePrestataire(PORT_DJOMY);
  await capturer("faux-djomy");
  await ev("[...document.querySelectorAll('button')].find((b) => b.innerText === 'Payer (Orange Money)').click()");
  await deRetour();
  await voir("Paiement confirmé par le prestataire");
  f = await formule();
  fa = await facturation();
  verifier(f.formule === "equipe" && fa.abonnement.devise === "GNF" && fa.abonnement.moyen === "mobile_money", "Équipe payée en francs guinéens");
  verifier(fa.factures.filter((x) => x.etat === "payee").length === 2 && fa.factures.some((x) => x.etat === "payee" && x.devise === "GNF" && x.total === 250000), "deux factures payées (euros puis GNF), l'annulée gardée");
  await capturer("equipe-mobile-money");

  etape("Au téléphone (390 px) : l'écran Formule et la facturation tiennent sans défilement horizontal");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await aller("/formule");
  await voir("Facturation");
  verifier(await ev("document.documentElement.scrollWidth <= window.innerWidth + 1"), "aucun défilement horizontal à 390 px");
  await capturer("T_formule-facturation");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  verifier(nav.erreursConsole.filter((e) => !/Failed to load resource/.test(e)).length === 0, "aucune erreur dans la console du navigateur");
}

main()
  .catch(async (e) => {
    verifier(false, e.message);
    await nav?.diagnostic();
  })
  .finally(() => terminer());
