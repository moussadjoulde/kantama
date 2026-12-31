// Essai des écrans de l'espace d'un projet (planche v8, partie B), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + vrai agent + vrai projet compose (busybox) qui journalise.
//
//   pnpm build && node outils/ecrans_projet_navigateur.mjs AGENT DOSSIER_CAPTURES
//
// Parcours : espace créé par passkey → agent enrôlé (sondes et mesures toutes les 5 s) → ordres signés (action
// métier, redémarrage) → Vue du projet, Architecture (carte tirée de l'inventaire réel), Observer (séries réelles :
// processeur, mémoire, latences des sondes, ordres gravés), Journaux (lus par l'agent, secrets masqués, filtres,
// détail, histogramme), Montant vérifié (case dans les octets signés), Réglages (faits réels), mise en pause signée
// puis refus de l'agent, reprise, Retirer le projet (nom exact, puis passkey : 1 sur 2). Une capture par écran,
// nommée d'après la planche. Tout ce qui a été lancé est arrêté et retiré à la fin.

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, attendre, demarrerServeurs, etape, jusqua, lancer, ouvrirNavigateur, portAuHasard, SUFFIXE, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/ecrans_projet_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const PROJET_COMPOSE = `kantama-essai-${SUFFIXE || "nav"}-ecrans`;
const SECRET = "tok_8f2a9c1d77e04b";
const docker = (...a) => spawnSync("docker", a, { encoding: "utf-8" });
const dossier = mkdtempSync(join(tmpdir(), "kantama-ecrans-nav-"));
const compose = join(dossier, "compose.yml");

let nav;
async function main() {
  if ((docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim()) {
    throw new Error(`le projet compose « ${PROJET_COMPOSE} » existe déjà : essai annulé pour ne pas y toucher`);
  }
  etape(`Projet compose d'essai « ${PROJET_COMPOSE} » (api, worker, db), central, console, navigateur`);
  const port = await portAuHasard();
  // Journaux réalistes : texte et JSON, niveaux, durées, un jeton (masqué par l'agent) et une référence de paiement.
  writeFileSync(
    join(dossier, "api.sh"),
    `mkdir -p /www && echo ok > /www/sante && httpd -p 8080 -h /www
i=0
while true; do
  i=$((i+1))
  echo "INFO GET /v1/panier 200 $((20 + i % 37)) ms"
  echo "INFO POST /v1/paiements 201 $((180 + i % 60)) ms"
  if [ $((i % 4)) -eq 0 ]; then echo "WARNING Djomy : réponse lente $((1500 + i % 900)) ms (PAY-10$((40 + i % 20)))" >&2; fi
  if [ $((i % 7)) -eq 0 ]; then echo '{"level":"error","message":"Retrait 311 : numéro invalide","retrait":311,"token":"${SECRET}","trace":"4f1c9a0e"}'; fi
  sleep 2
done
`,
  );
  writeFileSync(join(dossier, "worker.sh"), `i=0\nwhile true; do i=$((i+1)); echo "INFO notifications.push terminée $((300 + i % 200)) ms"; sleep 3; done\n`);
  writeFileSync(
    compose,
    `name: ${PROJET_COMPOSE}
services:
  api:
    image: busybox:1.37.0
    command: [sh, /app.sh]
    ports: ["127.0.0.1:${port}:8080"]
    volumes: ["./api.sh:/app.sh:ro", "medias:/srv/medias"]
    depends_on: [db]
  worker:
    image: busybox:1.37.0
    command: [sh, /app.sh]
    volumes: ["./worker.sh:/app.sh:ro"]
    depends_on: [db, api]
  db:
    image: busybox:1.37.0
    command: [sleep, "86400"]
volumes:
  medias: {}
`,
  );
  const up = docker("compose", "-f", compose, "up", "-d", "--quiet-pull");
  if (up.status !== 0) throw new Error(up.stderr);
  docker("compose", "-f", compose, "exec", "-T", "api", "sh", "-c", "echo facture-1038 > /srv/medias/facture.txt");
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(
    manifeste,
    `version: 1
project: {name: boutique, label: Boutique}
environments: [production, preproduction]
services:
  - name: api
    kind: compose
    compose: compose.yml
    health: {http: "http://127.0.0.1:${port}/sante", expect: 200}
  - {name: worker, kind: compose, compose: compose.yml}
actions:
  - id: payments.reconcile
    label: Relancer la vérification d'un paiement
    level: single
    params:
      - {name: reference, label: Référence du paiement, type: string, required: true, pattern: "PAY-[0-9]{1,12}"}
    run: {service: api, command: [echo, verification, "{reference}"]}
  - id: escrow.release
    label: Débloquer un séquestre
    description: Libère les fonds d'une livraison vers le vendeur.
    level: single
    irreversible: true
    params:
      - {name: delivery_id, label: Livraison, type: int, required: true, min: 1}
      - {name: amount, label: Montant, type: int, required: true, min: 1, unusual: {above: 1000000, times_average: 3, unit: GNF}}
    run: {service: api, command: [echo, sequestre, "{delivery_id}", "{amount}"]}
backups:
  - {name: medias, kind: files, volume: ${PROJET_COMPOSE}_medias, every: 24h, keep: 3}
`,
  );
  const central = await demarrerServeurs(suffixer("kantama_ecrans"));
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const texte = () => cdp.eval("document.body.innerText");
  const texteTiroir = () => cdp.eval("(document.querySelector('.ti') || document.querySelector('.mo') || document.body).innerText");
  const fermer = async () => {
    await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await attendre(400);
  };

  etape("Espace par passkey, agent enrôlé, approuvé et connecté (sondes et mesures toutes les 5 s)");
  await aller("/inscription");
  await remplir("Adresse", "ecrans");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "ecrans@exemple.com");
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
  verifier(true, "agent enrôlé, approuvé et connecté");
  await aller("/projets/boutique");
  await jusqua(async () => {
    if (await cdp.eval("/Services/.test(document.body.innerText)")) return true;
    if (agent.exitCode !== null) throw new Error(`agent arrêté : ${agent.sortie.slice(-800)}`);
    await aller("/projets/boutique");
    return false;
  }, 40000, 1500, "projet annoncé par l'agent");

  const preparer = async (id) => {
    await aller("/projets/boutique/actions");
    await jusqua(
      () => cdp.eval(`(() => { const tr = [...document.querySelectorAll('tr, .ac')].find(t => t.innerText.includes(${JSON.stringify(id)})); const b = tr && [...tr.querySelectorAll('button, a')].find(b => /Préparer/.test(b.innerText) && !b.disabled); if (!b) return false; b.click(); return true; })()`),
      30000, 300, `Préparer ${id}`,
    );
    await voir("Préparer l'ordre");
  };
  const signer = async (attendu = "Exécuté · reçu de l.agent") => {
    await voir("Sceau de l.ordre");
    await cliquer("^Signer et ");
    await voir(attendu, 60000);
  };

  etape("Ordres signés : vérification d'un paiement, redémarrage du worker (historique, courbes gravées)");
  await preparer("payments.reconcile");
  await remplir("Référence du paiement", "PAY-1038");
  await cliquer("Préparer l'ordre");
  await signer();
  await fermer();

  etape("Montant vérifié : au-delà de la garde, la case fait partie de ce qui est signé");
  await preparer("escrow.release");
  await remplir("^Livraison", "42");
  await remplir("^Montant", "1250000");
  await voir("Garde « montant inhabituel »");
  await voir("il faudra cocher");
  await capturer("C_preparer");
  await cliquer("Préparer l'ordre");
  await voir("Sceau de l.ordre");
  await voir("Cochez d'abord le montant");
  verifier(await cdp.eval("[...document.querySelectorAll('.ti .ti-f button')].filter((b) => /Cochez d'abord|^Signer/.test(b.innerText.trim())).every((b) => b.disabled)"), "à la relecture, rien ne se signe tant que la case n'est pas cochée");
  const avant = await cdp.eval("document.querySelector('.ti .mm')?.innerText");
  await capturer("C_preparer-relire");
  await cdp.eval("document.querySelector('.ti input[name=verifie-amount]').click()");
  await voir("vérifié à [0-9:]{8}");
  verifier((await cdp.eval("document.querySelector('.ti .mm')?.innerText")) === avant, "case cochée : même ordre (même sceau), octets refaits avec la vérification");
  const relu = await texteTiroir();
  verifier(/J'ai vérifié ce montant/.test(relu) && /1\s?250\s?000\s?GNF/.test(relu), "relecture : montant inhabituel, case cochée lue dans l'ordre signé");
  verifier(/Signer et débloquer 1\s?250\s?000\s?GNF/.test(relu), "le bouton dit la conséquence");
  await capturer("C_relire-coche");
  await cliquer("Signer et débloquer");
  await voir("Exécuté · reçu de l.agent", 60000);
  verifier(/sequestre 42 1250000/.test(await texteTiroir()), "exécuté par l'agent, qui a vérifié la case dans les octets signés");
  await fermer();

  etape("Vue du projet");
  await attendre(12000); // quelques relevés (5 s) pour les séries
  await aller("/projets/boutique");
  await voir("Services");
  await voir("Derniers ordres");
  await capturer("C_projet-vue");

  etape("Architecture : carte tirée de l'inventaire réel");
  await aller("/projets/boutique/architecture");
  await voir("Architecture");
  await jusqua(() => cdp.eval("document.querySelectorAll('.cv .nd').length >= 3"), 20000, 250, "nœuds de la carte");
  const ta = await texte();
  verifier(/api/.test(ta) && /worker/.test(ta) && /db/.test(ta) && /vCPU/.test(ta), "serveur (vCPU, mémoire) et services du fichier compose");
  verifier(await cdp.eval("document.querySelectorAll('.cv svg.lk path').length >= 2"), "liens depends_on tracés");
  await cliquer("^worker");
  await voir("Redémarrer worker");
  await capturer("C_projet-architecture");

  etape("Observer un service : séries réelles et ordres gravés");
  await aller("/projets/boutique/observer?service=api");
  await voir("Processeur");
  await jusqua(() => cdp.eval("document.querySelectorAll('.gr-z svg path.ligne').length >= 2"), 30000, 300, "courbes");
  verifier(/Disponibilité/.test(await texte()) && /Latence/.test(await texte()), "disponibilité et latences des sondes");
  await capturer("C_projet-tableaux");

  etape("Journaux : lus par l'agent à la demande, secrets masqués, filtres, détail");
  await aller("/projets/boutique/journaux");
  await voir("Masqués par l'agent avant de quitter le serveur");
  await jusqua(() => cdp.eval("document.querySelectorAll('.lj-t tbody tr').length > 5"), 30000, 300, "lignes de journaux");
  const tj = await texte();
  verifier(!tj.includes(SECRET), "le jeton n'apparaît nulle part dans la page");
  verifier(/notifications\.push terminée/.test(tj) && /GET \/v1\/panier 200/.test(tj), "lignes de deux services, triées par date");
  verifier(await cdp.eval("document.querySelectorAll('.hs svg rect.h-v').length >= 1 && document.querySelectorAll('.hs svg rect.h-e').length >= 1"), "histogramme du volume, erreurs en rouge");
  await cdp.eval(`(() => { const tr = [...document.querySelectorAll('.lj-t tbody tr')].find(t => /Retrait 311/.test(t.innerText)); tr && tr.click(); return !!tr; })()`);
  await voir("valeurs? masquées? par l'agent");
  await capturer("C_projet-observer");
  await remplir("Filtrer par texte", "Djomy");
  await jusqua(async () => {
    const lignes = await cdp.eval("[...document.querySelectorAll('.lj-t tbody tr')].map(t => t.innerText)");
    return lignes.length > 0 && lignes.every((l) => /Djomy/.test(l));
  }, 20000, 300, "filtre texte appliqué par l'agent");
  verifier(true, "filtre texte : seules les lignes Djomy restent");
  await cdp.eval("document.documentElement.dataset.theme = 'light'; document.documentElement.classList.add('clair')");
  await capturer("clair_C_projet-observer");
  await cdp.eval("delete document.documentElement.dataset.theme; document.documentElement.classList.remove('clair')");

  etape("Réglages du projet : faits réels, zone sensible");
  await aller("/projets/boutique/reglages");
  await voir("Zone sensible");
  const tr = await texte();
  verifier(/prj_/.test(tr) && /5 min/.test(tr) && /Ibrahima D\./.test(tr) && /3 × la moyenne/.test(tr), "identifiant permanent, expiration, membre, garde du montant");
  await capturer("C_projet-reglages");

  etape("Mettre en pause : ordre signé, l'agent refuse alors tout ordre ; reprise");
  await cliquer("^Mettre en pause$");
  await signer();
  await fermer();
  const recharger = async (re) =>
    jusqua(async () => {
      await aller("/projets/boutique/reglages");
      await attendre(800);
      return cdp.eval(`/${re}/.test(document.body.innerText)`);
    }, 30000, 500, `texte /${re}/ après rechargement`);
  await recharger("Reprendre");
  await preparer("payments.reconcile");
  await remplir("Référence du paiement", "PAY-1039");
  await cliquer("Préparer l'ordre");
  await signer("Refusé par l'agent");
  verifier(/projet en pause/.test(await texteTiroir()), "en pause : l'agent refuse l'ordre dans son reçu signé");
  await fermer();
  await aller("/projets/boutique/reglages");
  await cliquer("^Reprendre$");
  await signer();
  await fermer();
  await recharger("Mettre en pause");
  verifier(true, "reprise signée : le projet accepte de nouveau les ordres");

  etape("Retirer le projet : nom exact, puis passkey (deux appareils)");
  await aller("/projets/boutique/reglages");
  await cliquer("^Retirer le projet$");
  await voir("Tapez boutique pour confirmer");
  verifier(await cdp.eval(`(${AIDES}, !window.__k.bouton("Retirer et signer"))`), "bouton inactif tant que le nom n'est pas exact");
  await remplir("Tapez", "boutique");
  await voir("nom exact");
  await capturer("C_destructive");
  await cliquer("Retirer et signer");
  await voir("Sceau de l.ordre");
  verifier(/core\.project\.remove/.test(await texteTiroir()), "ordre core.project.remove à deux signatures");
  await cliquer("Signer \\(1 sur 2\\)");
  await voir("En attente du second appareil", 20000);
  verifier(true, "signé par cet appareil, en attente du second : rien n'est retiré avant");
  await fermer();

  etape("Captures des autres écrans du projet");
  for (const [chemin, nom, attendu] of [
    ["/projets/boutique/actions", "C_projet-actions", "Actions"],
    ["/projets/boutique/deploiements", "C_projet-deploiements", "Déploiements"],
    ["/projets/boutique/sauvegardes", "C_projet-sauvegardes", "Sauvegardes"],
    ["/projets/boutique/activite", "C_projet-activite", "Activité"],
    ["/projets/boutique/variables", "C_projet-variables", "Variables"],
  ]) {
    await aller(chemin);
    await voir(attendu);
    await attendre(1500);
    await capturer(nom);
  }
  await preparer("escrow.release");
  await remplir("^Livraison", "0");
  await attendre(300);
  await capturer("C_preparer-erreur");
  await fermer();

  etape("Agent arrêté : projet hors ligne");
  agent.kill();
  // La console tient l'agent pour muet après 60 s sans battement.
  await jusqua(async () => {
    await aller("/projets/boutique");
    await attendre(1500);
    return cdp.eval("/hors ligne depuis/.test(document.body.innerText)");
  }, 120000, 5000, "projet hors ligne");
  const th = await texte();
  verifier(/Aucune action possible/.test(th) && /Que faire/.test(th) && /Ordres possibles/.test(th), "hors ligne : état daté, que faire, aucune action possible");
  await capturer("C_projet-hors-ligne");
}

try {
  await main();
} catch (e) {
  verifier(false, e.message);
  if (nav) await nav.diagnostic();
} finally {
  docker("compose", "-f", compose, "down", "-v", "--remove-orphans");
  const restes = (docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim();
  verifier(restes === "", "projet compose d'essai retiré");
  terminer();
}
