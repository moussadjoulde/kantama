// Essai du lot N9 (sécurité de l'hôte), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + VRAI agent lancé avec --hote-racine sur une racine d'essai (les fichiers
//   d'un Ubuntu : update-notifier, reboot-required, auth.log, sshd_config, ufw), relevé toutes les 3 s.
//
//   pnpm build && node outils/securite_navigateur.mjs AGENT DOSSIER_CAPTURES
//
// Parcours : espace par passkey, agent enrôlé ; page Serveur, section Sécurité : 7 mises à jour de sécurité, redémarrage requis
// depuis 9 jours, root par mot de passe, ufw ; adresses tronquées par l'agent (jamais l'adresse complète ni un nom tenté) ;
// trois alertes « securite » ouvertes ; le serveur est corrigé (fichiers changés) : les alertes se résolvent au relevé suivant.

import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { AIDES, PY, SUFFIXE, attendre, demarrerServeurs, etape, jusqua, lancer, ouvrirNavigateur, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/securite_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const ESSAI = SUFFIXE || "nav";
const BASE = suffixer("kantama_securite");
const PROJET = "essai-securite";
const dossier = mkdtempSync(join(tmpdir(), "kantama-securite-nav-"));
const hote = join(dossier, "hote");
const ecrire = (p, c) => {
  const f = join(hote, ...p.split("/").filter(Boolean));
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, c);
  return f;
};

function nettoyer() {
  spawnSync(PY, ["-c", `import asyncio, asyncpg
async def m():
    a = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/kantama")
    await a.execute("DROP DATABASE IF EXISTS ${BASE} WITH (FORCE)")
    await a.close()
asyncio.run(m())`]);
}

let nav;
async function main() {
  etape("Racine d'hôte d'essai (fichiers d'un Ubuntu), central, console, navigateur");
  const iso = (d) => new Date(Date.now() - d * 1000).toISOString().replace("Z", "+00:00");
  ecrire("/var/lib/update-notifier/updates-available", "\n14 updates can be applied immediately.\n7 of these updates are standard security updates.\n");
  ecrire("/var/lib/apt/periodic/update-success-stamp", "");
  const reboot = ecrire("/run/reboot-required", "*** System restart required ***\n");
  const neufJours = (Date.now() - 9 * 86400 * 1000) / 1000;
  utimesSync(reboot, neufJours, neufJours);
  ecrire("/run/reboot-required.pkgs", "linux-image-6.8.0-49-generic\n");
  ecrire("/var/log/auth.log", [
    `${iso(7200)} cas sshd[1201]: Accepted publickey for deploy from 203.0.113.45 port 51234 ssh2: ED25519 SHA256:abc`,
    `${iso(3600)} cas sshd[1300]: Invalid user robotnom from 198.51.100.7 port 40000`,
    `${iso(3500)} cas sshd[1301]: Failed password for root from 198.51.100.8 port 40001 ssh2`,
    `${iso(600)} cas sshd[1400]: Accepted password for root from 2001:db8:abcd:12::1 port 2222 ssh2`, ""].join("\n"));
  const sshd = ecrire("/etc/ssh/sshd_config", "PermitRootLogin yes\nPasswordAuthentication yes\n");
  ecrire("/etc/ufw/ufw.conf", "ENABLED=yes\n");
  ecrire("/etc/ufw/user.rules", "### tuple ### allow tcp 22 0.0.0.0/0 any 203.0.113.0/24 in\n### tuple ### allow tcp 443 0.0.0.0/0 any 0.0.0.0/0 in\n");
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(manifeste, `version: 1\nproject: {name: ${PROJET}, label: Essai sécurité}\nenvironments: [production]\n`);
  const central = await demarrerServeurs(BASE, { journal: process.env.KANTAMA_DEBUG ? "info" : "warning" });
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const ev = (js) => cdp.eval(js);
  const api = (chemin) => ev(`fetch(${JSON.stringify(chemin)}).then(async (r) => ({ statut: r.status, corps: await r.json().catch(() => null) }))`);

  etape("Espace par passkey, agent enrôlé et connecté (--hote-racine sur la racine d'essai, --securite 3s)");
  await aller("/inscription");
  await remplir("Adresse", "securite");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "securite@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => ev("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await jusqua(() => ev(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "parcours d'ajout de serveur ouvert");
  const code = await jusqua(() => ev("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code d'enrôlement");
  const etat = join(dossier, "agent");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", central, "--code", code, "--dossier", etat]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await voir(empreinte.split(" ")[0]);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etat, "--mesures", "0", "--sondes", "0", "--sauvegardes", "0",
    "--connecteurs", "0", "--derive", "0", "--port-http", "0", "--port-https", "0", "--hote-racine", hote, "--securite", "3s"], { env: { ...process.env, KANTAMA_ESSAI: ESSAI } });
  const v = await jusqua(async () => (await api(`/v1/projets/${PROJET}/securite`)).corps?.releve ?? null, 60000, 1000, "relevé de sécurité reçu");
  verifier(v.updates.security === 7 && v.reboot.required && v.ssh.permit_root_login === "yes" && v.firewall.enabled, "relevé : 7 mises à jour de sécurité, redémarrage requis, root permis, ufw actif");
  const brut = JSON.stringify(v);
  verifier(!brut.includes("203.0.113.45") && !brut.includes("2001:db8:abcd:12::1") && !brut.includes("robotnom") && !brut.includes("SHA256"), "adresses tronquées par l'agent ; ni nom tenté ni ligne brute");

  etape("Page Serveur, section Sécurité");
  await aller(`/projets/${PROJET}/serveur`);
  await voir("14 en attente, dont 7 de sécurité");
  await voir("requis depuis 9 j");
  await voir("root : permise · mots de passe permis");
  await voir("203.0.113.0/24");
  await voir("2001:db8:abcd::/48");
  verifier(!(await ev("document.body.innerText.includes('203.0.113.45')")), "la page ne montre que l'adresse tronquée");
  await ev("document.querySelector('[data-securite]').scrollIntoView()");
  await capturer("securite-serveur");

  etape("Trois alertes « securite », puis résolues quand le serveur est corrigé");
  const actives = async () => ((await api("/v1/alertes")).corps?.alertes ?? []).filter((a) => a.regle === "securite" && a.etat !== "resolue");
  await jusqua(async () => (await actives()).length === 3, 30000, 1000, "trois alertes securite");
  verifier(true, "3 alertes : mises à jour de sécurité, redémarrage requis, root par mot de passe");
  await aller("/alertes");
  await voir("mise\\(s\\) à jour de sécurité en attente");
  await capturer("securite-alertes");
  ecrire("/var/lib/update-notifier/updates-available", "\n0 updates can be applied immediately.\n");
  rmSync(reboot);
  writeFileSync(sshd, "PermitRootLogin prohibit-password\nPasswordAuthentication no\n");
  await jusqua(async () => (await actives()).length === 0, 30000, 1000, "alertes résolues");
  verifier(true, "alertes résolues au relevé suivant (cause : le relevé ne les montre plus)");
  await aller(`/projets/${PROJET}/serveur`);
  await voir("aucune en attente");
  await voir("non requis");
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
