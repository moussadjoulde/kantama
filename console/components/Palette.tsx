"use client";
// Palette Ctrl K (planche v8 : C:palette, C:palette-recherche). Aller à un projet, lancer une action,
// retrouver un ordre ou une ligne du journal. Données réelles : ordres, projets, actions déclarées
// (kantama.yaml lu par l'agent) et journal de l'espace ; rien n'est signé depuis la palette.

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, type EvenementJournal, type OrdreVue, type PasskeyVue, type ProjetVue } from "@/lib/api";
import { compteARebours, ilYA, LIBELLES_STATUT } from "@/lib/ordre";
import { titreDe } from "@/lib/vue";
import { indexerActions, rendre } from "@/app/(console)/activite/libelles";
import { Icone } from "./Icone";
import { Enclos, Point } from "./marque";
import { LogoPlateforme } from "./Plateforme";
import { etatProjet, useSession } from "./session";

type Ligne = { cle: string; icone: React.ReactNode; titre: string; sous: string; droite?: React.ReactNode; aller: string; preparer?: string; texte: string };
type Groupe = { titre: string; lignes: Ligne[] };

const PAGES: { titre: string; sous: string; icone: string; href: string }[] = [
  { titre: "Vue d'ensemble", sous: "espace", icone: "layout-dashboard", href: "/" },
  { titre: "À signer", sous: "ordres en attente", icone: "pen-line", href: "/a-signer" },
  { titre: "Ordres planifiés", sous: "calendrier, compte à rebours, annulation", icone: "calendar-clock", href: "/planifies" },
  { titre: "Activité", sous: "journal chaîné", icone: "activity", href: "/activite" },
  { titre: "Alertes", sous: "règles et incidents", icone: "bell", href: "/alertes" },
  { titre: "Agents", sous: "serveurs gardés", icone: "server", href: "/agents" },
  { titre: "Appareils et passkeys", sous: "", icone: "key-round", href: "/appareils" },
  { titre: "Membres", sous: "invitations, rôles par environnement", icone: "users", href: "/membres" },
  { titre: "Politiques", sous: "gel de production, plages horaires, règles appliquées par l'agent", icone: "shield-check", href: "/politiques" },
  { titre: "Conformité", sous: "rapport pour un auditeur, vérifiable hors ligne (Entreprise)", icone: "clipboard-check", href: "/conformite" },
  { titre: "Sauvegardes", sous: "et essais de restauration", icone: "archive", href: "/sauvegardes" },
  { titre: "Coûts", sous: "plateformes et serveurs", icone: "wallet", href: "/couts" },
  { titre: "Accès des assistants (MCP)", sous: "jetons", icone: "bot", href: "/assistants" },
  { titre: "Formule", sous: "limites, essai Équipe, retour à Solo", icone: "credit-card", href: "/formule" },
  { titre: "Domaine et marque", sous: "votre adresse, votre logo, votre couleur (Entreprise)", icone: "globe", href: "/domaine" },
  { titre: "Authentification unique", sous: "connexion par le fournisseur d'identité de l'entreprise (Entreprise)", icone: "building-2", href: "/authentification-unique" },
  { titre: "Provisionnement (SCIM)", sous: "membres créés et désactivés par le fournisseur d'identité (Entreprise)", icone: "user-cog", href: "/provisionnement" },
  { titre: "Entretiens planifiés", sous: "alertes en sommeil pendant une intervention", icone: "calendar-clock", href: "/alertes/entretiens" },
  { titre: "Mes notifications", sous: "push, SMS, numéro vérifié", icone: "message-square-text", href: "/alertes/notifications" },
];
const SOUS_PAGES: { titre: string; icone: string; chemin: string }[] = [
  { titre: "Vue de", icone: "layout-dashboard", chemin: "" },
  { titre: "Actions de", icone: "zap", chemin: "/actions" },
  { titre: "Procédures de", icone: "workflow", chemin: "/procedures" },
  { titre: "Déploiements de", icone: "rocket", chemin: "/deploiements" },
  { titre: "Variables de", icone: "braces", chemin: "/variables" },
  { titre: "Dérive de", icone: "git-compare", chemin: "/derive" },
  { titre: "Erreurs de", icone: "bug", chemin: "/erreurs" },
  { titre: "Activité de", icone: "scroll-text", chemin: "/activite" },
];

function normal(t: string) {
  return t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

/** Souligne la partie trouvée (insensible aux accents et à la casse). */
function Surligne({ t, q }: { t: string; q: string }) {
  if (!q) return <>{t}</>;
  const i = normal(t).indexOf(normal(q));
  if (i < 0) return <>{t}</>;
  return (
    <>
      {t.slice(0, i)}
      <mark>{t.slice(i, i + q.length)}</mark>
      {t.slice(i + q.length)}
    </>
  );
}

export function Palette({ onFermer }: { onFermer: () => void }) {
  const router = useRouter();
  const { projets, aSigner } = useSession();
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const [details, setDetails] = useState<ProjetVue[]>([]);
  const [ordres, setOrdres] = useState<OrdreVue[]>([]);
  const [evs, setEvs] = useState<EvenementJournal[]>([]);
  const [passkeys, setPasskeys] = useState<number | null>(null);
  const [t, setT] = useState(() => Date.now() / 1000);
  const champ = useRef<HTMLInputElement>(null);
  const liste = useRef<HTMLDivElement>(null);

  useEffect(() => {
    champ.current?.focus();
    const i = setInterval(() => setT(Date.now() / 1000), 1000);
    api.get<OrdreVue[]>("/v1/ordres").then(setOrdres, () => undefined);
    api.get<EvenementJournal[]>("/v1/journal?derniers=200").then(setEvs, () => undefined);
    api.get<PasskeyVue[]>("/v1/passkeys").then((l) => setPasskeys(l.length), () => undefined);
    return () => clearInterval(i);
  }, []);
  useEffect(() => {
    if (!projets) return;
    Promise.all(projets.map((p) => api.get<ProjetVue>(`/v1/projets/${encodeURIComponent(p.nom)}`).catch(() => null))).then((l) => setDetails(l.filter((x): x is ProjetVue => !!x)));
  }, [projets]);

  const groupes = useMemo<Groupe[]>(() => {
    const cherche = q.trim();
    const ok = (l: Ligne) => !cherche || normal(l.texte).includes(normal(cherche));
    const enAttente = aSigner.filter((o) => o.expire_le > t);
    const ligneOrdre = (o: OrdreVue): Ligne => {
      const brouillon = o.statut === "draft" && o.expire_le > t;
      return {
        cle: `o:${o.id}`,
        icone: <Enclos part={brouillon ? (o.expire_le - t) / 300 : 1} taille={16} etat={brouillon ? "attente" : o.statut === "succeeded" || o.statut === "accepted" ? "signe" : "expire"} />,
        titre: titreDe(o),
        sous: `${o.projet} · ${brouillon ? `${o.signees}/${o.requises}` : `${LIBELLES_STATUT[o.statut === "draft" ? "expired" : o.statut].toLowerCase()} ${ilYA(o.cree_le, t)}`}`,
        droite: brouillon ? <span className="mono bleu">{compteARebours(o.expire_le - t)}</span> : o.recu ? <span className="et">reçu</span> : undefined,
        aller: `${typeof window === "undefined" ? "" : window.location.pathname}?ordre=${encodeURIComponent(o.id)}`,
        texte: `${o.libelle ?? ""} ${o.action} ${o.projet} ${o.id}`,
      };
    };
    const actions: Ligne[] = details.flatMap((p) =>
      p.actions.map((d) => ({
        cle: `a:${p.nom}:${d.id}`,
        icone: <Icone nom={d.id === "core.service.restart" ? "rotate-ccw" : d.id.startsWith("core.deploy") || d.id.startsWith("core.compose.") ? "rocket" : "zap"} />,
        titre: d.label,
        sous: `${d.id} · ${p.nom}`,
        droite: <kbd>{d.level === "double" ? 2 : 1} sig.</kbd>,
        aller: `/projets/${encodeURIComponent(p.nom)}/actions?preparer=${encodeURIComponent(d.id)}`,
        preparer: `/projets/${encodeURIComponent(p.nom)}/actions?preparer=${encodeURIComponent(d.id)}`,
        texte: `${d.label} ${d.id} ${p.nom} ${d.description ?? ""}`,
      })),
    );
    const projetsL: Ligne[] = (projets ?? []).map((p) => {
      const e = etatProjet(p);
      return {
        cle: `p:${p.nom}`,
        icone: <LogoPlateforme id="serveur" taille={14} />,
        titre: p.nom,
        sous: e === "ok" ? "en ligne" : e === "alerte" ? "agent muet" : "hors ligne",
        droite: <Point etat={e} />,
        aller: `/projets/${encodeURIComponent(p.nom)}`,
        texte: `${p.nom} ${p.libelle}`,
      };
    });
    const pages: Ligne[] = [
      ...PAGES.map((x) => ({
        cle: `g:${x.href}`,
        icone: <Icone nom={x.icone} />,
        titre: x.titre,
        sous: x.href === "/appareils" && passkeys !== null ? `${passkeys} passkey${passkeys > 1 ? "s" : ""}` : x.sous,
        aller: x.href,
        texte: `${x.titre} ${x.sous}`,
      })),
      ...(projets ?? []).flatMap((p) =>
        SOUS_PAGES.map((x) => ({
          cle: `g:${p.nom}${x.chemin}`,
          icone: <Icone nom={x.icone} />,
          titre: `${x.titre} ${p.nom}`,
          sous: p.environnements[0] ?? "",
          aller: `/projets/${encodeURIComponent(p.nom)}${x.chemin}`,
          texte: `${x.titre} ${p.nom}`,
        })),
      ),
    ];
    if (!cherche) {
      return [
        { titre: "À signer", lignes: enAttente.map(ligneOrdre) },
        { titre: "Projets", lignes: projetsL.slice(0, 4) },
        { titre: "Actions", lignes: actions.slice(0, 3) },
        { titre: "Aller à", lignes: pages.filter((x) => ["g:/activite", "g:/appareils"].includes(x.cle)) },
      ].filter((g) => g.lignes.length);
    }
    const index = indexerActions(evs);
    const journal: Ligne[] = [...evs]
      .reverse()
      .map((e) => {
        const r = rendre(e, index);
        return {
          cle: `j:${e.seq}`,
          icone: <Icone nom="scroll-text" />,
          titre: r.titre,
          sous: `journal · ${[r.projet, r.detail].filter(Boolean).join(" · ")} · ${ilYA(e.at, t)}`,
          aller: `/activite?seq=${e.seq}`,
          texte: `${r.titre} ${r.projet ?? ""} ${r.detail ?? ""}`,
        };
      });
    const vus = new Set(enAttente.map((o) => o.id));
    return [
      { titre: "Ordres", lignes: [...enAttente, ...ordres.filter((o) => !vus.has(o.id))].map(ligneOrdre).filter(ok).slice(0, 4) },
      { titre: "Actions", lignes: actions.filter(ok).slice(0, 4) },
      { titre: "Projets", lignes: projetsL.filter(ok).slice(0, 4) },
      { titre: "Pages et journaux", lignes: [...pages.filter(ok).slice(0, 3), ...journal.filter(ok).slice(0, 3)] },
    ].filter((g) => g.lignes.length);
  }, [q, aSigner, t, details, projets, passkeys, evs, ordres]);

  const toutes = groupes.flatMap((g) => g.lignes);
  const total = toutes.length;
  const courant = Math.min(sel, Math.max(0, total - 1));

  useEffect(() => setSel(0), [q]);
  useEffect(() => {
    liste.current?.querySelector(".ga-pr2.on")?.scrollIntoView({ block: "nearest" });
  }, [courant]);

  function ouvrir(l: Ligne | undefined, preparer = false) {
    if (!l) return;
    onFermer();
    router.push(preparer && l.preparer ? l.preparer : l.aller);
  }

  function touche(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSel((s) => (total ? (Math.min(s, total - 1) + 1) % total : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSel((s) => (total ? (Math.min(s, total - 1) - 1 + total) % total : 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      ouvrir(toutes[courant], e.ctrlKey || e.metaKey);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onFermer();
    }
  }

  let n = -1;
  return (
    <>
      <div className="vl" onClick={onFermer} />
      <div className="mo ga-pal" role="dialog" aria-modal="true" aria-label="Palette de commandes" onKeyDown={touche}>
        <label className="ga-pi">
          <Icone nom="search" />
          <input ref={champ} className="k-pal-in" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Rechercher un projet, une action, un ordre…" aria-label="Rechercher"
            role="combobox" aria-expanded="true" aria-controls="k-pal-liste" aria-activedescendant={toutes[courant] ? `k-pal-${courant}` : undefined} spellCheck={false} autoComplete="off" />
          <kbd>Échap</kbd>
        </label>
        <div className="ga-pc2" id="k-pal-liste" role="listbox" ref={liste}>
          {groupes.map((g) => (
            <div key={g.titre} role="group" aria-label={g.titre} className="k-pal-g">
              <div className="ga-pgt">{g.titre}</div>
              {g.lignes.map((l) => {
                n += 1;
                const i = n;
                return (
                  <div key={l.cle} id={`k-pal-${i}`} role="option" aria-selected={i === courant} className={`ga-pr2${i === courant ? " on" : ""}`}
                    onMouseMove={() => i !== courant && setSel(i)} onClick={(e) => ouvrir(l, e.ctrlKey || e.metaKey)}>
                    <span className="ga-pri">{l.icone}</span>
                    <b>
                      <Surligne t={l.titre} q={q.trim()} />
                    </b>
                    <span className="t4">{l.sous}</span>
                    <span className="ga-prd">{l.droite}</span>
                  </div>
                );
              })}
            </div>
          ))}
          {total === 0 ? <div className="ga-pgt k-pal-vide">Aucun résultat pour « {q.trim()} »</div> : null}
        </div>
        <div className="ga-pf">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd>naviguer
          </span>
          <span>
            <kbd>Entrée</kbd>ouvrir
          </span>
          <span>
            <kbd>Ctrl</kbd>
            <kbd>Entrée</kbd>préparer l&apos;ordre
          </span>
          <span className="ga-pfn">
            {total} résultat{total > 1 ? "s" : ""}
          </span>
        </div>
      </div>
    </>
  );
}
