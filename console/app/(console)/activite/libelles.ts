// Libellés français des événements du journal chaîné (partagés par Activité et la vue d'ensemble).
import type { Evenement } from "@/lib/api";
import { date as dateJour, idCourt, taille } from "@/lib/ordre";

export type Ton = "" | "bleu" | "rouge" | "ambre";
export type Rendu = { titre: string; icone: string | null; enclos: "attente" | "signe" | "expire" | null; ton: Ton; projet?: string; detail?: string; ordre?: string };

const s = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : String(v));
/** Raison d'un refus, coupée pour garder le titre lisible (le texte entier est dans le tiroir de l'ordre). */
const court = (t: string, n = 56) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

/** actions : ordre → action, déduit des événements « ordre.prepare » / « ordre.recu » déjà connus. */
export function rendre(e: Evenement, actions: Map<string, { action: string; projet?: string }> = new Map()): Rendu {
  const d = e.data ?? {};
  const ordre = s(d.ordre) || undefined;
  const connu = ordre ? actions.get(ordre) : undefined;
  const action = s(d.action) || connu?.action || (ordre ? idCourt(ordre) : "ordre");
  const projet = s(d.projet) || connu?.projet || undefined;
  switch (e.type) {
    case "ordre.prepare":
      return { titre: `Ordre préparé · ${action}`, icone: null, enclos: "attente", ton: "bleu", projet, detail: d.assistant ? `${s(d.env)} · par un assistant (MCP)` : s(d.env), ordre };
    case "ordre.signe": {
      const complet = Number(d.signees) >= Number(d.requises);
      // Équipe (lot B) : le nom du membre qui a signé, et les membres distincts réunis quand l'action en exige plusieurs.
      const membres = d.membres_requis ? ` · ${s(d.membres)} membre${Number(d.membres) > 1 ? "s" : ""} sur ${s(d.membres_requis)}` : "";
      return { titre: `Signé · ${action}`, icone: null, enclos: complet ? "signe" : "attente", ton: complet ? "" : "bleu", projet, ordre,
        detail: `${d.nom ? `${s(d.nom)} · ` : ""}${s(d.libelle) || "passkey"} · ${s(d.signees)} sur ${s(d.requises)}${membres}` };
    }
    case "ordre.recu":
      return { titre: `Prêt à transmettre · ${action}`, icone: null, enclos: "signe", ton: "", projet, ordre,
        detail: Array.isArray(d.noms) && d.noms.length
          ? `signé par ${[...new Set(d.noms as string[])].join(", ")}`
          : Array.isArray(d.signataires) ? `${d.signataires.length} signature${d.signataires.length > 1 ? "s" : ""}` : undefined };
    case "ordre.transmis":
      return { titre: `Transmis à l'agent · ${action}`, icone: "arrow-right", enclos: null, ton: "", projet, ordre, detail: idCourt(s(d.agent)) };
    case "ordre.recu_agent": {
      const ok = d.status === "accepted";
      // Lot G : ordre remis par fichier à un agent coupé du central ; le reçu signé remonte à sa reconnexion.
      if (d.via === "fichier") {
        const le = typeof d.applique_le === "number" ? ` le ${dateJour(d.applique_le)}` : "";
        return { titre: `${ok ? "Appliqué hors ligne" : "Refusé hors ligne"} · ${action}`, icone: "cloud-off", enclos: null, ton: ok ? "" : "rouge", projet, ordre,
          detail: ok ? `appliqué hors ligne${le} · reçu signé` : court(s(d.reason) || "refusé par fichier") };
      }
      // Lot J : ordre planifié gardé par l'agent, exécuté à son heure signée.
      if (d.status === "scheduled") {
        return { titre: `Planifié · gardé par l'agent · ${action}`, icone: "calendar-clock", enclos: null, ton: "bleu", projet, ordre, detail: "reçu signé · exécuté à son heure, même sans connexion" };
      }
      // Lot L : ordre d'urgence accepté, en rouge, avec les règles que l'agent dit avoir franchies (reçu signé).
      if (ok && d.urgence && typeof d.urgence === "object") {
        const franchi = ((d.urgence as { bypassed?: string[] }).bypassed ?? []).map((x) => ({ freeze: "gel", windows: "plages horaires", deny: "action interdite" })[x] ?? x);
        return { titre: `Accepté en urgence · ${action}`, icone: "shield-alert", enclos: null, ton: "rouge", projet, ordre,
          detail: `reçu signé · franchi : ${franchi.join(", ") || "aucune règle"} · revue obligatoire` };
      }
      return { titre: `${ok ? "Accepté" : "Refusé"} par l'agent · ${action}`, icone: ok ? "circle-check" : "circle-x", enclos: null, ton: ok ? "" : "rouge", projet, ordre,
        detail: ok ? "reçu signé" : court(s(d.reason)) || "reçu signé" };
    }
    // Lot J : heure signée d'un brouillon, annulation préparée, procédure préparée.
    case "ordre.planifie":
      return { titre: `Heure choisie · ${action}`, icone: "calendar-clock", enclos: null, ton: "", projet, ordre,
        detail: typeof d.planifie_a === "number" ? `planifié le ${dateJour(d.planifie_a)}, dans les octets signés` : "exécuté dès la signature" };
    case "ordre.annulation":
      return { titre: `Annulation préparée · ${action}`, icone: "ban", enclos: "attente", ton: "bleu", projet, ordre, detail: `ordre planifié ${idCourt(s(d.annule))} · à signer` };
    case "procedure.preparee":
      return { titre: `Procédure préparée · ${s(d.procedure)}`, icone: "workflow", enclos: "attente", ton: "bleu", projet, ordre, detail: `${s(d.env)} · ${s(d.etapes)} étapes, un seul ordre` };
    case "ordre.differe":
      return { titre: `Validité choisie · ${action}`, icone: "clock", enclos: null, ton: "", projet, ordre,
        detail: d.duree_s ? `en différé · ${Math.round(Number(d.duree_s) / 3600)} h, dans les octets signés` : "5 minutes, par la connexion" };
    case "ordre.telecharge":
      return { titre: `Ordre signé téléchargé · ${action}`, icone: "download", enclos: null, ton: "", projet, ordre, detail: "fichier .kantama-ordre, à remettre à l'agent" };
    case "espace.hors_ligne":
      return { titre: "Ordres en différé", icone: "cloud-off", enclos: null, ton: "", detail: `validité maximale ${Math.round(Number(d.max_s) / 3600)} h` };
    case "ordre.execute": {
      const ok = d.status === "succeeded";
      // Lot J : ordre planifié annulé avant son heure (résultat signé « cancelled ») ; procédure, étape par étape.
      if (d.status === "cancelled") {
        return { titre: `Annulé avant son heure · ${action}`, icone: "ban", enclos: null, ton: "", projet, ordre, detail: court(s(d.reason)) || "résultat signé" };
      }
      const etapes = Array.isArray(d.etapes) ? (d.etapes as { step: number; action: string; status: string }[]) : null;
      if (etapes) {
        const faites = etapes.filter((x) => x.status === "succeeded").length;
        const arret = etapes.find((x) => x.status === "failed" || x.status === "refused");
        const plan = typeof d.planifie_a === "number" ? `planifiée le ${dateJour(d.planifie_a)} · ` : "";
        return { titre: `${ok ? "Procédure exécutée" : "Procédure arrêtée"} · ${action}`, icone: ok ? "workflow" : "circle-x", enclos: null, ton: ok ? "" : "rouge", projet, ordre,
          detail: `${plan}${faites}/${etapes.length} étapes réussies${arret ? ` · arrêt à l'étape ${arret.step} (${arret.action})` : ""} · résultat signé` };
      }
      const commit = s(d.commit).slice(0, 12);
      const branche = s(d.branch) ? `${s(d.branch)} · ` : "";
      // Lot 5 : un lot de variables appliqué ne remonte que des noms (révision, écrites, retirées).
      const vs = d.variables as { service?: string; revision?: number; set?: string[]; unset?: string[] } | undefined;
      const variables = vs ? `${vs.service} · révision ${vs.revision} · ${(vs.set ?? []).length} écrite(s), ${(vs.unset ?? []).length} retirée(s) · ` : "";
      // Lot 6 : geste sur une plateforme : connecteur, cible et réponse du fournisseur (jamais de jeton).
      const cn = d.connecteur as { connector?: string; target?: string; http?: number; ref?: string } | undefined;
      const geste = cn ? `${cn.connector} · ${cn.target}${cn.http ? ` · HTTP ${cn.http}` : ""}${cn.ref ? ` · ${cn.ref}` : ""} · ` : "";
      const horsLigne = d.via === "fichier" ? `appliqué hors ligne${typeof d.execute_le === "number" ? ` le ${dateJour(d.execute_le)}` : ""} · ` : typeof d.planifie_a === "number" ? `planifié le ${dateJour(d.planifie_a)} · ` : "";
      return { titre: `${ok ? "Exécuté" : "Échec"} · ${action}`, icone: ok ? (vs ? "key-round" : cn ? "plug" : horsLigne ? "cloud-off" : "rocket") : "circle-x", enclos: null, ton: ok ? "" : "rouge", projet, ordre,
        detail: ok ? `${horsLigne}${variables}${geste}${branche}${commit ? `${commit} · ` : ""}résultat signé` : `${horsLigne}${s(d.reason) || "résultat signé"}` };
    }
    // Lot 6 : coûts mensuels fixes saisis dans la console (donnée non secrète).
    case "cout.saisi":
      return { titre: `Coût saisi · ${s(d.libelle)}`, icone: "wallet", enclos: null, ton: "", projet,
        detail: `${s(d.montant)} ${s(d.devise)} par mois · depuis ${s(d.depuis)}${d.jusqua ? ` jusqu'à ${s(d.jusqua)}` : ""}` };
    case "cout.termine":
      return { titre: `Coût arrêté · ${s(d.libelle)}`, icone: "wallet", enclos: null, ton: "", projet, detail: `dernier mois : ${s(d.jusqua)}` };
    case "cout.retire":
      return { titre: `Coût retiré · ${s(d.libelle)}`, icone: "trash-2", enclos: null, ton: "", projet, detail: `${s(d.montant)} ${s(d.devise)} par mois` };
    // Lot M : budgets de coûts. Un budget n'ordonne rien : ce sont des faits (seuil franchi, hausse relevée).
    case "budget.cree":
    case "budget.modifie":
      return { titre: `Budget ${e.type === "budget.cree" ? "créé" : "modifié"} · ${s(d.libelle)}`, icone: "wallet", enclos: null, ton: "", projet: s(d.projet) || undefined,
        detail: `${s(d.montant)} ${s(d.devise)} par mois · seuils ${Array.isArray(d.seuils) ? d.seuils.join(", ") : ""} %${d.panne_au_depassement ? " · panne au dépassement" : ""}` };
    case "budget.retire":
      return { titre: `Budget retiré · ${s(d.libelle)}`, icone: "trash-2", enclos: null, ton: "", projet: s(d.projet) || undefined, detail: `${s(d.montant)} ${s(d.devise)} par mois` };
    case "budget.seuil":
      return { titre: Number(d.seuil) >= 100 ? `Budget dépassé · ${s(d.libelle)}` : `Budget à ${s(d.seuil)} % · ${s(d.libelle)}`, icone: "wallet", enclos: null,
        ton: Number(d.seuil) >= 100 ? "rouge" : "ambre", detail: `${s(d.consomme)} / ${s(d.montant)} ${s(d.devise)} en ${s(d.mois)} (${s(d.pct)} %) · rien n'est bloqué` };
    case "budget.anomalie":
      return { titre: `Coût en forte hausse · ${s(d.connecteur)}`, icone: "activity", enclos: null, ton: "ambre", projet: s(d.projet) || undefined,
        detail: `le ${s(d.jour)} : +${s(d.hausse)} ${s(d.devise)} contre ${s(d.moyenne)} en moyenne (×${s(d.facteur)})` };
    case "budget.reglages":
      return { titre: "Réglages des anomalies de coûts", icone: "wallet", enclos: null, ton: "", detail: `facteur ×${s(d.anomalie_facteur)} · ${s(d.anomalie_jours)} jours comparés` };
    case "previsualisation.expiree":
      return { titre: `Prévisualisation échue retirée · ${s(d.branch)}`, icone: "hourglass", enclos: null, ton: "", projet: s(d.project) || undefined,
        detail: `${s(d.host)} · ${s(d.commit).slice(0, 12)} · avis signé de l'agent` };
    case "avis.incoherent":
      return { titre: "Avis de l'agent incohérent ignoré", icone: "alert-triangle", enclos: null, ton: "rouge", detail: idCourt(s(d.agent)) };
    case "avis.signature_invalide":
      return { titre: "Avis à la signature invalide ignoré", icone: "alert-triangle", enclos: null, ton: "rouge", detail: idCourt(s(d.agent)) };
    case "resultat.incoherent":
      return { titre: "Résultat d'exécution incohérent ignoré", icone: "alert-triangle", enclos: null, ton: "rouge", ordre, detail: idCourt(s(d.agent)) };
    case "resultat.signature_invalide":
      return { titre: "Résultat à la signature invalide ignoré", icone: "alert-triangle", enclos: null, ton: "rouge", detail: idCourt(s(d.agent)) };
    case "ordre.abandonne":
      return { titre: `Abandonné · ${action}`, icone: null, enclos: "expire", ton: "", projet, ordre };
    case "recu.incoherent":
      return { titre: "Reçu incohérent ignoré", icone: "alert-triangle", enclos: null, ton: "rouge", ordre, detail: idCourt(s(d.agent)) };
    case "recu.signature_invalide":
      return { titre: "Reçu à la signature invalide ignoré", icone: "alert-triangle", enclos: null, ton: "rouge", detail: idCourt(s(d.agent)) };
    // Équipe (lot B) : membres, invitations, rôles par environnement.
    case "membre.invite":
      return { titre: `Invitation créée${d.nom ? ` · ${s(d.nom)}` : ""}`, icone: "users", enclos: null, ton: "", detail: "code à usage unique" };
    case "membre.invitation_revoquee":
      return { titre: `Invitation révoquée${d.nom ? ` · ${s(d.nom)}` : ""}`, icone: "x", enclos: null, ton: "" };
    case "membre.rejoint":
      return { titre: `${s(d.nom)} a rejoint l'espace`, icone: "users", enclos: null, ton: "bleu", detail: "en attente d'approbation" };
    case "membre.approuve":
      return { titre: `Membre approuvé · ${s(d.nom)}`, icone: "shield-check", enclos: null, ton: "", detail: d.via ? `confirmé par ${s(d.via)}` : undefined };
    case "membre.refuse":
      return { titre: `Membre refusé · ${s(d.nom)}`, icone: "ban", enclos: null, ton: "rouge" };
    case "membre.roles": {
      const ch = (d.changes ?? {}) as Record<string, [string, string]>;
      const noms: Record<string, string> = { lecteur: "lecteur", preparateur: "préparateur", signataire: "signataire" };
      return { titre: `Rôles de ${s(d.nom)}`, icone: "users", enclos: null, ton: "",
        detail: Object.entries(ch).map(([env, [, apres]]) => `${noms[apres] ?? apres} en ${env}`).join(", ") };
    }
    case "membre.retire":
      return { titre: `Membre retiré · ${s(d.nom)}`, icone: "trash-2", enclos: null, ton: "rouge", detail: `${s(d.passkeys)} passkey(s) effacée(s) au central` };
    case "agent.code_cree":
      return { titre: "Code d'enrôlement créé", icone: "key-round", enclos: null, ton: "", detail: "valable 15 min" };
    case "agent.enrole":
      return { titre: `Agent enrôlé · ${s(d.hote) || idCourt(s(d.agent))}`, icone: "server", enclos: null, ton: "", detail: "en attente d'approbation" };
    case "agent.approuve":
      return { titre: `Agent approuvé · ${idCourt(s(d.agent))}`, icone: "shield-check", enclos: null, ton: "" };
    case "agent.refuse":
      return { titre: `Agent refusé · ${idCourt(s(d.agent))}`, icone: "ban", enclos: null, ton: "rouge" };
    case "agent.revoque":
      return { titre: `Agent révoqué · ${idCourt(s(d.agent))}`, icone: "ban", enclos: null, ton: "rouge" };
    case "agent.connecte":
      return { titre: `Agent connecté · ${idCourt(s(d.agent))}`, icone: "plug", enclos: null, ton: "", detail: d.version ? `version ${s(d.version)}` : undefined };
    case "agent.confiance_remise":
      return { titre: `Liste de confiance remise · ${idCourt(s(d.agent))}`, icone: "shield", enclos: null, ton: "" };
    case "agent.empreinte_differente":
      return { titre: "Empreinte d'agent différente refusée", icone: "alert-triangle", enclos: null, ton: "rouge", detail: idCourt(s(d.agent)) };
    case "variables.lot_prepare": {
      const ch = Array.isArray(d.changements) ? (d.changements as { name?: string }[]) : [];
      return { titre: `Lot de variables préparé · ${s(d.service)}`, icone: "key-round", enclos: "attente", ton: "bleu", projet, ordre,
        detail: `${s(d.env)} · ${ch.length} changement${ch.length > 1 ? "s" : ""} · valeurs chiffrées pour l'agent` };
    }
    case "agent.cle_chiffrement":
      return { titre: `Clé de chiffrement annoncée · ${idCourt(s(d.agent))}`, icone: "lock", enclos: null, ton: "",
        detail: `clé ${s(d.key_id)} · signée par l'agent${d.precedente ? ` · remplace ${s(d.precedente)}` : ""}` };
    case "agent.cle_signature_invalide":
      return { titre: "Clé de chiffrement à la signature invalide ignorée", icone: "alert-triangle", enclos: null, ton: "rouge", detail: idCourt(s(d.agent)) };
    case "agent.cle_incoherente":
      return { titre: "Clé de chiffrement incohérente ignorée", icone: "alert-triangle", enclos: null, ton: "rouge", detail: idCourt(s(d.agent)) };
    case "passkey.ajoutee":
      return { titre: `Appareil ajouté · ${s(d.libelle) || "passkey"}`, icone: "key-round", enclos: null, ton: "" };
    case "passkey.retrait_signe":
      return { titre: `Retrait signé · ${s(d.libelle)}`, icone: "key-round", enclos: null, ton: "", detail: `${s(d.par)} · ${s(d.signees)} sur ${s(d.requises)}` };
    case "passkey.retiree":
      return { titre: `Appareil retiré · ${s(d.libelle)}`, icone: "trash-2", enclos: null, ton: "", detail: Array.isArray(d.signataires) ? `signé par ${d.signataires.join(" + ")}` : undefined };
    case "passkey.diffusion_preparee":
      return { titre: `Ajout chez les agents préparé · ${s(d.libelle)}`, icone: "key-round", enclos: "attente", ton: "bleu", detail: `${s(d.ordres)} ordre(s) core.trust.add à signer` };
    case "codes_secours.crees":
      return { titre: "Codes de secours créés", icone: "life-buoy", enclos: null, ton: "", detail: `${s(d.nombre)} codes, montrés une fois` };
    case "codes_secours.utilise":
      return { titre: "Code de secours utilisé", icone: "life-buoy", enclos: null, ton: "ambre", detail: `code n° ${s(d.rang)} · une session ouverte sans passkey` };
    case "retour.envoye":
      return { titre: `Retour envoyé · ${s(d.nom)}`, icone: "message-square", enclos: null, ton: "", detail: s(d.texte).slice(0, 120) };
    case "espace.cree":
      return { titre: `Espace créé · ${s(d.espace)}`, icone: "sparkles", enclos: null, ton: "" };
    // Lot 5 : alertes, webhook, page de statut.
    case "alerte.ouverte":
    case "alerte.aggravee":
    case "alerte.reveillee": {
      const quoi = e.type === "alerte.ouverte" ? "Alerte" : e.type === "alerte.aggravee" ? "Alerte aggravée" : "Alerte réveillée";
      return { titre: `${quoi} · ${s(d.titre)}`, icone: d.gravite === "panne" ? "alert-triangle" : "bell", enclos: null, ton: d.gravite === "panne" ? "rouge" : "ambre", projet,
        detail: e.type === "alerte.reveillee" ? (d.raison === "aggravation" ? "aggravation" : d.raison === "echeance" ? "fin du sommeil" : "réveillée à la main") : undefined };
    }
    case "alerte.prise_en_main":
      return { titre: `Prise en main · ${s(d.titre)}`, icone: "user", enclos: null, ton: "", projet };
    case "alerte.en_sommeil":
      return { titre: `En sommeil · ${s(d.titre)}`, icone: "clock", enclos: null, ton: "", projet };
    case "alerte.resolue":
      return { titre: `Résolue · ${s(d.titre)}`, icone: "circle-check", enclos: null, ton: "", projet, detail: CAUSES[s(d.cause)] ?? s(d.cause) };
    case "webhook.configure":
      return { titre: "Webhook enregistré · nouveau secret", icone: "link", enclos: null, ton: "", detail: s(d.url) };
    case "webhook.retire":
      return { titre: "Webhook retiré", icone: "unlink", enclos: null, ton: "", detail: s(d.url) };
    case "statut.publie":
      return { titre: "Projet publié sur la page de statut", icone: "eye", enclos: null, ton: "", projet };
    case "statut.retire":
      return { titre: "Projet retiré de la page de statut", icone: "eye", enclos: null, ton: "", projet };
    // Lot 5 : sauvegardes planifiées (avis signés), tâches planifiées, erreurs.
    case "sauvegarde.faite":
      return { titre: `Sauvegarde planifiée · ${s(d.sauvegarde)}`, icone: "archive", enclos: null, ton: "", projet,
        detail: `${s(d.copie)}${typeof d.taille === "number" ? ` · ${taille(d.taille)}` : ""} · avis signé de l'agent` };
    case "sauvegarde.echouee":
      return { titre: `Sauvegarde planifiée en échec · ${s(d.sauvegarde)}`, icone: "circle-x", enclos: null, ton: "rouge", projet, detail: s(d.reason) || "avis signé de l'agent" };
    case "sauvegarde.essai_reussi":
      return { titre: `Essai de restauration réussi · ${s(d.sauvegarde)}`, icone: "flask-conical", enclos: null, ton: "", projet, detail: `${s(d.copie)} · avis signé de l'agent` };
    case "sauvegarde.essai_echoue":
      return { titre: `Essai de restauration en échec · ${s(d.sauvegarde)}`, icone: "flask-conical", enclos: null, ton: "rouge", projet, detail: s(d.reason) || "avis signé de l'agent" };
    case "tache.url_creee":
    case "tache.url_remplacee":
      return { titre: `${e.type === "tache.url_creee" ? "URL de signal créée" : "URL de signal remplacée"} · ${s(d.nom)}`, icone: "link", enclos: null, ton: "", projet };
    case "tache.en_retard":
      return { titre: `Tâche en retard · ${s(d.nom)}`, icone: "clock", enclos: null, ton: "ambre", projet };
    case "tache.echec":
      return { titre: `Tâche en échec · ${s(d.nom)}`, icone: "circle-x", enclos: null, ton: "rouge", projet, detail: d.code != null ? `code ${s(d.code)}` : "échec signalé" };
    case "erreurs.dsn_cree":
    case "erreurs.dsn_remplace":
      return { titre: e.type === "erreurs.dsn_cree" ? "Réception des erreurs ouverte (DSN)" : "Clé du DSN remplacée", icone: "bug", enclos: null, ton: "", projet };
    case "erreur.nouvelle":
      return { titre: `Nouvelle erreur · ${s(d.titre)}`, icone: "bug", enclos: null, ton: "ambre", projet };
    case "erreur.revenue":
      return { titre: `Erreur revenue · ${s(d.titre)}`, icone: "bug", enclos: null, ton: "ambre", projet };
    case "erreur.resolue":
    case "erreur.ignoree":
    case "erreur.rouverte":
      return { titre: `${e.type === "erreur.resolue" ? "Erreur résolue" : e.type === "erreur.ignoree" ? "Erreur ignorée" : "Erreur rouverte"} · ${s(d.titre)}`, icone: "bug", enclos: null, ton: "", projet };
    // Lot 6 : accès des assistants (serveur MCP). Le jeton n'apparaît jamais, seulement son nom.
    case "assistant.jeton_cree":
      return { titre: `Jeton d'assistant créé · ${s(d.nom)}`, icone: "bot", enclos: null, ton: "", detail: d.portee === "preparation" ? "lecture + préparation" : "lecture seule" };
    case "assistant.jeton_revoque":
      return { titre: `Jeton d'assistant révoqué · ${s(d.nom)}`, icone: "ban", enclos: null, ton: "" };
    case "assistant.appel":
      return { titre: `Assistant « ${s(d.nom)} » · ${s(d.outil)}`, icone: "bot", enclos: null, ton: "", projet, ordre,
        detail: d.ok === false ? `refusé · ${s(d.raison)}` : undefined };
    case "assistant.refus":
      return { titre: `Jeton d'assistant refusé · ${s(d.nom)}`, icone: "ban", enclos: null, ton: "", detail: s(d.raison) };
    // Formules : changements de formule, essai Équipe, projets en attente de place.
    case "formule.changee":
      return { titre: `Formule · ${FORMULES[s(d.de)] ?? s(d.de)} → ${FORMULES[s(d.vers)] ?? s(d.vers)}`, icone: "credit-card", enclos: null, ton: "",
        detail: d.par === "administration" ? `administration · ${s(d.raison)}` : s(d.raison) };
    case "formule.essai_commence":
      return { titre: "Essai Équipe commencé", icone: "credit-card", enclos: null, ton: "bleu", detail: typeof d.jusqua === "number" ? `jusqu'au ${dateCourte(d.jusqua)}` : undefined };
    case "formule.essai_termine":
      return { titre: "Essai Équipe terminé · retour à Solo", icone: "credit-card", enclos: null, ton: "ambre", detail: "rien n'est supprimé" };
    case "formule.retour_programme":
      return { titre: "Retour à Solo programmé", icone: "calendar-clock", enclos: null, ton: "", detail: typeof d.le === "number" ? `le ${dateCourte(d.le)}` : undefined };
    case "formule.retour_annule":
      return { titre: "Retour à Solo annulé", icone: "calendar-clock", enclos: null, ton: "" };
    // Facturation (lot C) : paiements revérifiés auprès du prestataire, factures, impayés.
    case "facturation.paiement_ouvert":
      return { titre: `Paiement ouvert · ${MOYENS[s(d.moyen)] ?? s(d.moyen)}`, icone: "credit-card", enclos: null, ton: "",
        detail: d.genre === "passage" ? `passage à Équipe · ${d.cycle === "an" ? "annuel" : "mensuel"}` : `facture ${s(d.facture)}` };
    case "facturation.paiement_valide":
      return { titre: `Paiement confirmé · facture ${s(d.facture)}`, icone: "circle-check", enclos: null, ton: "",
        detail: `${MOYENS[s(d.moyen)] ?? s(d.moyen)} · revérifié auprès du prestataire${typeof d.jusqua === "number" ? ` · payé jusqu'au ${dateCourte(d.jusqua)}` : ""}` };
    case "facturation.paiement_echoue":
      return { titre: "Paiement refusé", icone: "circle-x", enclos: null, ton: "ambre", detail: s(d.raison) };
    case "facturation.paiement_en_double":
      return { titre: `Paiement en double · facture ${s(d.facture)}`, icone: "triangle-alert", enclos: null, ton: "ambre", detail: "à rembourser par l'administration" };
    case "facturation.paiement_a_verifier":
      return { titre: "Paiement à vérifier", icone: "triangle-alert", enclos: null, ton: "ambre", detail: "montant ou référence différents de la facture" };
    case "facturation.facture_emise":
      return { titre: `Facture émise · ${s(d.facture)}`, icone: "receipt", enclos: null, ton: "",
        detail: `${s(d.membres)} membre${Number(d.membres) > 1 ? "s" : ""} actif${Number(d.membres) > 1 ? "s" : ""}${Number(d.prorata) ? ` · ${s(d.prorata)} au prorata` : ""}` };
    case "facturation.impaye":
      return { titre: `Facture impayée · ${s(d.facture)}`, icone: "receipt", enclos: null, ton: "ambre",
        detail: typeof d.grace_jusqua === "number" ? `Équipe gardée jusqu'au ${dateCourte(d.grace_jusqua)}, puis retour à Solo sans perte` : undefined };
    case "facturation.abonnement_termine":
      return { titre: "Abonnement terminé", icone: "calendar-clock", enclos: null, ton: "", detail: s(d.motif) };
    // Lot K : dérives constatées et closes par l'agent (avis signés), rapport de conformité.
    case "derive.constatee":
      return { titre: `Dérive constatée · ${s(d.sujet)}`, icone: "git-compare", enclos: null, ton: d.gravite === "outage" ? "rouge" : "ambre", projet,
        detail: `${s(d.detail) || s(d.controle)} · avis signé de l'agent` };
    case "derive.close":
      return { titre: `Dérive close · ${s(d.sujet)}`, icone: "git-compare", enclos: null, ton: "", projet,
        detail: d.resolution === "accepted" ? "acceptée comme nouvelle référence (ordre signé)" : d.resolution === "order" ? "close par un ordre signé" : "revenue à l'état signé" };
    case "derive.reprise_preparee":
      return { titre: "Reprise de l'état signé préparée", icone: "git-compare", enclos: null, ton: "", projet, ordre };
    case "derive.acceptation_preparee":
      return { titre: "Acceptation d'une dérive préparée", icone: "git-compare", enclos: null, ton: "", projet, ordre };
    // Lot L : accès d'urgence (en rouge) et revue des accès.
    case "urgence.demandee":
      return { titre: `Accès d'urgence demandé · ${action}`, icone: "shield-alert", enclos: "attente", ton: "rouge", projet, ordre,
        detail: `${s(d.nom)} : « ${court(s(d.justification))} »` };
    case "urgence.opposition":
      return { titre: "Opposition à un ordre d'urgence préparée", icone: "ban", enclos: "attente", ton: "ambre", projet, ordre: s(d.vise) || ordre };
    case "urgence.revue":
      return { titre: d.complement ? `Revue d'urgence complétée · ${action}` : `Accès d'urgence revu · ${action}`, icone: "badge-check", enclos: null, ton: "", projet, ordre,
        detail: `${s(d.nom)} : « ${court(s(d.commentaire))} »` };
    case "membre.reactive":
      return { titre: `Désactivation annulée · ${s(d.nom)}`, icone: "users", enclos: null, ton: "",
        detail: d.via === "console" ? "par la console : en attente d'approbation" : "par le fournisseur d'identité : en attente d'approbation" };
    case "urgence.recu_apres_revue":
      return { titre: d.statut === "accepted" ? "Accès d'urgence accepté après la revue" : "Reçu d'urgence arrivé après la revue", icone: "shield-alert", enclos: null,
        ton: d.statut === "accepted" ? "rouge" : "", ordre, detail: d.statut === "accepted" ? "La revue est à compléter." : `refusé par l'agent : ${court(s(d.raison))}` };
    case "revue_acces.ouverte":
      return { titre: "Revue des accès ouverte", icone: "badge-check", enclos: null, ton: "", detail: `${s(d.elements)} accès à revoir · ${s(d.nom)}` };
    case "revue_acces.decision":
      return { titre: `Accès ${d.decision === "retire" ? "retiré" : "confirmé"} · ${s(d.libelle)}`, icone: d.decision === "retire" ? "ban" : "check", enclos: null,
        ton: d.decision === "retire" ? "ambre" : "", detail: Array.isArray(d.ordres) && d.ordres.length ? `${d.ordres.length} ordre(s) signé(s) préparé(s)` : undefined };
    case "revue_acces.echeance":
      return { titre: "Revue des accès en retard", icone: "hourglass", enclos: null, ton: "ambre", detail: `${s(d.non_revus)} accès non revus : signalés, rien n'est retiré` };
    case "revue_acces.close":
      return { titre: "Revue des accès close", icone: "badge-check", enclos: null, ton: "", detail: `rapport confirmé par passkey · ${s(d.nom)} · empreinte ${s(d.sha256).slice(0, 12)}…` };
    case "conformite.rapport":
      return { titre: "Rapport de conformité généré", icone: "clipboard-check", enclos: null, ton: "", detail: `empreinte ${s(d.sha256).slice(0, 12)}… · ${s(d.nom)}` };
    case "projet.en_attente":
      return { titre: `Projet en attente de place · ${s(d.projet)}`, icone: "hourglass", enclos: null, ton: "ambre",
        detail: `formule ${FORMULES[s(d.formule)] ?? s(d.formule)} : ${s(d.limite)} projets au plus` };
    case "projet.retire":
      return { titre: `Projet retiré de la console · ${s(d.projet)}`, icone: "trash-2", enclos: null, ton: "", detail: "agent révoqué : rien n'a été fait sur le serveur" };
    case "projet.repris":
      return { titre: `Projet de retour · ${s(d.projet)}`, icone: "circle-check", enclos: null, ton: "", projet: s(d.projet), detail: "annoncé par un nouvel agent" };
    case "projet.admis":
      return { titre: `Projet admis · ${s(d.projet)}`, icone: "circle-check", enclos: null, ton: "", projet: s(d.projet) };
    default:
      return { titre: e.type, icone: "circle-dot", enclos: null, ton: "", ordre };
  }
}

const FORMULES: Record<string, string> = { solo: "Solo", equipe: "Équipe", entreprise: "Entreprise" };
const MOYENS: Record<string, string> = { carte: "carte", mobile_money: "mobile money", virement: "virement" };
const dateCourte = (t: number) => new Date(t * 1000).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" });

/** Cause de la résolution d'une alerte (lot 5). */
export const CAUSES: Record<string, string> = {
  retour: "le service répond de nouveau", manuelle: "résolue à la main", retiree: "sujet retiré du manifeste", renouvele: "certificat renouvelé",
  reussite: "exécution suivante réussie", agent_retire: "agent révoqué ou retiré",
  erreur_resolue: "erreur marquée résolue", erreur_ignoree: "erreur ignorée",
  ordre: "close par un ordre signé", acceptee: "état observé accepté (ordre signé)", revenue: "revenu à l'état signé",
  releve: "le relevé suivant de l'agent ne le montre plus", regroupee: "regroupée dans l'alerte de son déploiement",
};

export function categorie(type: string): "ordres" | "agents" | "appareils" | "alertes" | "autre" {
  if (type.startsWith("alerte.") || type.startsWith("webhook.") || type.startsWith("statut.") || type.startsWith("tache.") || type.startsWith("erreur")) return "alertes";
  if (type.startsWith("sauvegarde.") || type.startsWith("derive.") || type.startsWith("urgence.")) return "ordres";
  if (type.startsWith("ordre.") || type.startsWith("recu.") || type.startsWith("resultat.") || type.startsWith("previsualisation.") || type.startsWith("avis.") || type.startsWith("variables.")) return "ordres";
  if (type.startsWith("agent.")) return "agents";
  if (type.startsWith("passkey.") || type.startsWith("espace.") || type.startsWith("assistant.") || type.startsWith("codes_secours.") || type.startsWith("retour.") || type.startsWith("formule.") || type.startsWith("facturation.")) return "appareils";
  return "autre";
}

/** Retient l'action et le projet de chaque ordre vu dans les événements. */
export function indexerActions(evs: Evenement[], m = new Map<string, { action: string; projet?: string }>()) {
  for (const e of evs) {
    const o = s(e.data?.ordre);
    if (o && typeof e.data.action === "string") m.set(o, { action: e.data.action, projet: s(e.data.projet) || m.get(o)?.projet });
  }
  return m;
}

const JOUR = new Intl.DateTimeFormat("fr-FR", { weekday: "long", day: "numeric", month: "long" });

export function libelleJour(t: number, maintenant = new Date()): string {
  const d = new Date(t * 1000);
  const j = JOUR.format(d);
  const hier = new Date(maintenant);
  hier.setDate(hier.getDate() - 1);
  if (d.toDateString() === maintenant.toDateString()) return `Aujourd'hui · ${j}`;
  if (d.toDateString() === hier.toDateString()) return `Hier · ${j}`;
  return j.charAt(0).toUpperCase() + j.slice(1);
}

export function heureCourte(t: number): string {
  return new Date(t * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
}
