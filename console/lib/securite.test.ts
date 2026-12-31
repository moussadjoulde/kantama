import assert from "node:assert/strict";
import { test } from "node:test";
import { etatMisesAJour, etatParFeu, etatRedemarrage, etatSSH, type ReleveSecurite } from "./securite.ts";

const base: ReleveSecurite = {
  at: 1_000_000,
  updates: { known: true, reason: null, pending: 14, security: 7, computed_at: 1, lists_updated_at: 1 },
  reboot: { known: true, reason: null, required: true, since: 1_000_000 - 9 * 86400, packages: ["linux-image-6.8.0-49-generic"] },
  ssh: {
    log_known: true, log_reason: null, log: "/var/log/auth.log", window_from: 1, accepted: [], accepted_count: 0, failed: 3, failed_sources: 1, config_known: true,
    config_reason: null, permit_root_login: "yes", password_authentication: "yes", kbd_interactive_authentication: "no", defaults: ["passwordauthentication"],
  },
  firewall: { kind: "ufw", known: true, reason: null, enabled: true, rules: [{ action: "allow", proto: "tcp", port: "22", from: "restreint", ipv6: false, direction: "in" }, { action: "allow", proto: "tcp", port: "443", from: "partout", ipv6: false, direction: "in" }] },
};

test("phrases de la sécurité de l'hôte", () => {
  assert.deepEqual(etatMisesAJour(base), { etat: "alerte", texte: "14 en attente, dont 7 de sécurité" });
  assert.deepEqual(etatRedemarrage(base, 1_000_000, 7), { etat: "alerte", texte: "requis depuis 9 j (linux-image-6.8.0-49-generic)" });
  assert.equal(etatRedemarrage(base, 1_000_000, 10).etat, "ok");
  assert.deepEqual(etatSSH(base), { etat: "alerte", texte: "root : permise · mots de passe permis (défaut)" });
  assert.equal(etatParFeu(base).texte, "ufw actif · 2 règles, dont 1 ouverte à tous");
});

test("rien de supposé : une section non lue est « inconnue »", () => {
  const r = { ...base, updates: { ...base.updates, known: false, reason: "/var/lib/update-notifier/updates-available absent" }, firewall: { ...base.firewall, known: false, reason: "ufw absent" } };
  assert.deepEqual(etatMisesAJour(r), { etat: "inconnu", texte: "/var/lib/update-notifier/updates-available absent" });
  assert.equal(etatParFeu(r).etat, "inconnu");
});
