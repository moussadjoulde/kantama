"use client";
// Comportements du site public, repris des scripts de la maquette (docs/ecrans/site : base.SCRIPT,
// accueil.SCRIPT_PAGE, documentation.SCRIPT_DOC, tarifs, journal, statut), sur le HTML recopié par
// outils/site.py. Chaque écouteur, minuterie ou observateur est retiré en quittant la page (navigation vers
// la console sans rechargement). Couche « site vivant » : transform et opacity seulement (CSS de base.css,
// WAAPI pour une ligne de journal), en pause hors de l'écran ; avec prefers-reduced-motion, rien ne bouge.

import { useEffect } from "react";
import { useSombre } from "@/lib/theme";
import { CLE_PROGRESSION, lireTermines, prochain, reponseJuste, terminer, texteProgression } from "@/lib/apprendre";

export type PageAnimee = "accueil" | "produit" | "securite" | "tarifs" | "documentation" | "apprendre" | "journal" | "statut" | "legal";

type Nettoyage = () => void;

function ecouter(cible: EventTarget, type: string, f: EventListener, opts?: AddEventListenerOptions): Nettoyage {
  cible.addEventListener(type, f, opts);
  return () => cible.removeEventListener(type, f, opts);
}

/** Blocs des pages qui apparaissent au défilement, en plus des éléments marqués .lp-rv (base.SCRIPT). */
const REVELE = ".lp-sec > *, .lp-se > *, .lp-fi > *, .lp-pi > div, .lp-pf, .dc-et, .dc-aide, .dc-ps, .lg-s > *";
/** Zones dont les animations se mettent en pause hors de l'écran (base.SCRIPT). */
const VIVANTS = ".lp-he, .lp-pf, .lp-se, .lp-cl, .lp-sec, .lp-ph3, .lp-pi, .lp-an, .lp-fi, .dc-a, .dc-n, .st-he";

/** Un chiffre du texte compte jusqu'à sa valeur ; s'arrête si quelqu'un d'autre change le texte (tarifs). */
function compter(el: Element) {
  const t = el.textContent ?? "", m = /\d+/.exec(t);
  if (!m || Number(m[0]) < 2) return;
  const v = Number(m[0]), a = t.slice(0, m.index), b = t.slice(m.index + m[0].length), t0 = performance.now();
  let ecrit = `${a}0${b}`;
  el.textContent = ecrit;
  const pas = (n: number) => {
    if (el.textContent !== ecrit) return;
    const k = Math.max(0, Math.min(1, (n - t0) / 1200)); // l'image peut dater d'avant l'appel
    ecrit = a + Math.round(v * (1 - Math.pow(1 - k, 3))) + b;
    el.textContent = ecrit;
    if (k < 1) requestAnimationFrame(pas);
  };
  requestAnimationFrame(pas);
}

/** base.SCRIPT : menu collant et progression de lecture, menu téléphone, écrans mis à l'échelle, onglets,
 *  ancres en défilement doux, logos qui défilent, apparitions décalées, chiffres, pause hors de l'écran. */
function socle(lp: HTMLElement, calme: boolean): Nettoyage[] {
  const n: Nettoyage[] = [];
  const nav = lp.querySelector<HTMLElement>(".lp-nav");
  const parCss = !calme && (window.CSS?.supports?.("animation-timeline: scroll()") ?? false);
  const defile = () => {
    if (!nav) return;
    nav.classList.toggle("colle", window.scrollY > 40);
    if (!parCss) {
      const h = document.documentElement.scrollHeight - innerHeight;
      nav.style.setProperty("--lp-lu", h > 0 ? Math.min(1, scrollY / h).toFixed(4) : "0");
    }
  };
  n.push(ecouter(window, "scroll", defile, { passive: true }));
  defile();

  const burger = lp.querySelector(".lp-burger");
  if (burger) n.push(ecouter(burger, "click", () => document.body.classList.toggle("lp-menu")));
  n.push(() => document.body.classList.remove("lp-menu"));

  const ech = Array.from(lp.querySelectorAll<HTMLElement>(".ech"));
  const ajuster = () =>
    ech.forEach((e) => {
      const l = Number(e.dataset.l), h = Number(e.dataset.h), parent = e.parentNode as HTMLElement, w = parent.clientWidth;
      if (!w) return;
      const k = w / l;
      e.style.width = `${l}px`;
      e.style.height = `${h}px`;
      e.style.transform = `scale(${k})`;
      parent.style.height = `${Math.round(h * k)}px`;
    });
  ajuster();
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(ajuster);
    ro.observe(document.body);
    n.push(() => ro.disconnect());
  } else n.push(ecouter(window, "resize", ajuster));

  lp.querySelectorAll("[data-onglets]").forEach((g) => {
    const bs = g.querySelectorAll("[data-o]"), ps = g.querySelectorAll("[data-p]");
    bs.forEach((b) =>
      n.push(
        ecouter(b, "click", () => {
          bs.forEach((x) => x.classList.toggle("on", x === b));
          ps.forEach((p) => p.classList.toggle("on", p.getAttribute("data-p") === b.getAttribute("data-o")));
          ajuster();
        }),
      ),
    );
  });

  // Ancres de la même page : défilement doux (instantané si l'on préfère moins de mouvement).
  n.push(
    ecouter(lp, "click", (ev) => {
      const e = ev as MouseEvent;
      const a = (e.target as Element | null)?.closest?.<HTMLAnchorElement>("a[href*='#']");
      if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey) return;
      const u = new URL(a.href, location.href);
      if (!u.hash || u.pathname !== location.pathname || u.search !== location.search) return;
      const c = document.getElementById(decodeURIComponent(u.hash.slice(1)));
      if (!c || !c.getClientRects().length) return;
      e.preventDefault();
      c.scrollIntoView({ behavior: calme ? "auto" : "smooth", block: "start" });
      history.pushState(history.state, "", u.hash);
    }),
  );

  // Logos des hébergeurs en défilement continu (piste doublée, copies cachées aux lecteurs d'écran).
  const pf = lp.querySelector<HTMLElement>(".lp-pf > div");
  if (pf && !calme) {
    const piste = document.createElement("div"), orig = Array.from(pf.children);
    piste.className = "lp-piste";
    orig.forEach((s) => piste.appendChild(s));
    pf.appendChild(piste);
    pf.classList.add("lp-defile");
    const r = Math.max(1, Math.ceil(pf.clientWidth / Math.max(1, piste.scrollWidth)));
    for (let i = 1; i < r * 2; i++)
      orig.forEach((s) => {
        const c = s.cloneNode(true) as Element;
        c.setAttribute("aria-hidden", "true");
        piste.appendChild(c);
      });
    piste.style.animationDuration = `${r * 34}s`;
    n.push(() => {
      orig.forEach((s) => pf.appendChild(s));
      piste.remove();
      pf.classList.remove("lp-defile");
    });
  }

  if (!calme && window.IntersectionObserver) {
    document.documentElement.classList.add("lp-anime");
    lp.querySelectorAll<HTMLElement>(REVELE).forEach((e) => {
      if (e.classList.contains("lp-rv") || e.querySelector(".lp-rv") || e.getBoundingClientRect().top < innerHeight) return;
      e.classList.add("lp-rv2");
    });
    const minuteries: number[] = [];
    const io = new IntersectionObserver(
      (es) => {
        let k = 0;
        es.forEach((e) => {
          if (!e.isIntersecting) return;
          const t = e.target as HTMLElement, d = Math.min(k++, 6) * 90;
          t.style.setProperty("--lp-d", `${d}ms`);
          t.classList.add("vu");
          io.unobserve(t);
          minuteries.push(
            window.setTimeout(() => {
              t.classList.add("fini");
              t.style.removeProperty("--lp-d");
            }, d + 1000),
          );
        });
      },
      { rootMargin: "0px 0px -8% 0px" },
    );
    lp.querySelectorAll(".lp-rv, .lp-rv2").forEach((e) => io.observe(e));
    const ioc = new IntersectionObserver(
      (es) =>
        es.forEach((e) => {
          if (!e.isIntersecting) return;
          ioc.unobserve(e.target);
          compter(e.target);
        }),
      { threshold: 0.6 },
    );
    lp.querySelectorAll("[data-compte]").forEach((e) => ioc.observe(e));
    n.push(() => {
      io.disconnect();
      ioc.disconnect();
      minuteries.forEach(clearTimeout);
      document.documentElement.classList.remove("lp-anime");
    });
  }

  // Hors de l'écran, les animations sont en pause.
  if (window.IntersectionObserver) {
    const iov = new IntersectionObserver((es) => es.forEach((e) => e.target.classList.toggle("lp-hors", !e.isIntersecting)));
    lp.querySelectorAll(VIVANTS).forEach((e) => iov.observe(e));
    n.push(() => iov.disconnect());
  }
  return n;
}

/** accueil.SCRIPT_PAGE : démonstration de signature qui se joue seule quand elle est visible (rien n'est envoyé),
 *  ligne de journal qui arrive, onglets qui défilent seuls. */
function accueil(lp: HTMLElement, calme: boolean): Nettoyage[] {
  const n: Nettoyage[] = [];
  const oc = lp.querySelector<HTMLElement>(".lp-oc");
  const b = oc?.querySelector(".lp-oce b"), s = oc?.querySelector(".lp-ocs span"), signer = oc?.querySelector(".lp-ocs");
  if (oc && b && s && signer) {
    const t = oc.querySelector(".en-t");
    const tb = b.textContent, ts = s.textContent, tt = t?.textContent ?? "";
    const ETAPES: [string, number][] = [["prepa", 1700], ["sceau", 1300], ["un", 1800], ["signe", 2000], ["execute", 2600]];
    let auto = !calme, visible = false, i = 0, minuterie = 0, apres = 0;
    const poser = (e: string) => {
      oc.dataset.etat = e;
      if (e === "signe" || e === "execute") {
        b.textContent = e === "signe" ? "2 sur 2 · transmis à l'agent" : "exécuté · reçu signé par l'agent";
        s.textContent = "Signé";
        if (t) t.textContent = "";
      } else {
        b.textContent = tb;
        s.textContent = ts;
        if (t) t.textContent = tt;
      }
    };
    const suivant = () => {
      minuterie = 0;
      if (!auto || !visible) return;
      const [e, d] = ETAPES[i];
      poser(e);
      i = (i + 1) % ETAPES.length;
      minuterie = window.setTimeout(suivant, d);
    };
    n.push(
      ecouter(signer, "click", () => {
        auto = false;
        clearTimeout(minuterie);
        if (oc.dataset.etat === "execute") return;
        poser("signe");
        if (!calme) apres = window.setTimeout(() => poser("execute"), 1600);
      }),
    );
    if (auto && window.IntersectionObserver) {
      const io = new IntersectionObserver(
        (es) => {
          visible = es[0].isIntersecting;
          if (visible && !minuterie) minuterie = window.setTimeout(suivant, i ? 400 : 2200);
        },
        { threshold: 0.4 },
      );
      io.observe(oc);
      n.push(() => io.disconnect());
    }
    n.push(() => {
      clearTimeout(minuterie);
      clearTimeout(apres);
    });
  }

  const jx = lp.querySelector<HTMLElement>(".lp-jx");
  if (jx && !calme && window.IntersectionObserver) {
    let vu = false;
    const io = new IntersectionObserver((es) => void (vu = es[0].isIntersecting));
    io.observe(jx);
    const m = setInterval(() => {
      if (!vu || document.hidden || !jx.lastElementChild || !jx.firstElementChild) return;
      const l = jx.lastElementChild;
      jx.insertBefore(l, jx.firstElementChild);
      l.animate?.([{ opacity: 0, transform: "translateY(-8px)" }, { opacity: 1, transform: "none" }], { duration: 520, easing: "cubic-bezier(.2,.7,.2,1)" });
    }, 2600);
    n.push(() => {
      io.disconnect();
      clearInterval(m);
    });
  }

  const tb = Array.from(lp.querySelectorAll<HTMLButtonElement>(".lp-tb button"));
  let k = 0, rot = !calme;
  tb.forEach((x) => n.push(ecouter(x, "click", (e) => void (e.isTrusted && (rot = false)))));
  if (!calme && tb.length) {
    const minuterie = setInterval(() => {
      if (!rot) return;
      k = (k + 1) % tb.length;
      tb[k].click();
    }, 6000);
    n.push(() => clearInterval(minuterie));
  }
  return n;
}

/** documentation.SCRIPT_DOC : sélecteur de pages (téléphone), recherche dans les titres, Ctrl K, copier,
 *  « Cette page vous a-t-elle aidé ? », sommaire « Sur cette page » qui suit la lecture. */
function documentation(lp: HTMLElement): Nettoyage[] {
  const n: Nettoyage[] = [];
  const sel = lp.querySelector<HTMLSelectElement>(".dc-sel select");
  if (sel) n.push(ecouter(sel, "change", () => void (location.href = sel.value)));

  const r = lp.querySelector<HTMLInputElement>(".dc-r input"), rien = lp.querySelector<HTMLElement>(".dc-rv");
  const norm = (t: string) => t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  if (r) {
    n.push(
      ecouter(r, "input", () => {
        const q = norm(r.value.trim());
        let total = 0;
        lp.querySelectorAll<HTMLElement>(".dc-g").forEach((g) => {
          let vus = 0;
          g.querySelectorAll<HTMLElement>("a").forEach((a) => {
            const ok = !q || norm(a.textContent ?? "").includes(q);
            a.hidden = !ok;
            if (ok) vus++;
          });
          g.hidden = !vus;
          total += vus;
        });
        if (rien) rien.hidden = total > 0;
      }),
    );
    n.push(
      ecouter(r, "keydown", (e) => {
        if ((e as KeyboardEvent).key !== "Enter") return;
        const a = lp.querySelector<HTMLAnchorElement>(".dc-g a:not([hidden])");
        if (a) location.href = a.href;
      }),
    );
    n.push(
      ecouter(window, "keydown", (ev) => {
        const e = ev as KeyboardEvent;
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
          e.preventDefault();
          r.focus();
        }
      }),
    );
  }

  const minuteries: number[] = [];
  lp.querySelectorAll(".dc-code").forEach((c) => {
    const b = c.querySelector(".dc-ct button:not([data-o])");
    if (!b) return;
    n.push(
      ecouter(b, "click", () => {
        const pre = c.querySelector<HTMLElement>("pre[data-p].on") ?? c.querySelector<HTMLElement>("pre");
        if (!pre || !navigator.clipboard) return;
        void navigator.clipboard.writeText(pre.innerText).then(() => {
          b.classList.add("copie");
          minuteries.push(window.setTimeout(() => b.classList.remove("copie"), 1600));
        });
      }),
    );
  });
  n.push(() => minuteries.forEach(clearTimeout));

  // Documentation : « Cette page vous a-t-elle aidé ? » (un vote par page et par navigateur, retenu en local) et
  // « Signaler une erreur » — envoyés au central (sans session, sans donnée personnelle ; voir documentation_avis.py).
  const aide = lp.querySelector<HTMLElement>(".dc-aide");
  if (aide) {
    const page = aide.dataset.page ?? "";
    const avis = Array.from(aide.querySelectorAll<HTMLButtonElement>("[data-avis]"));
    const merci = aide.querySelector<HTMLElement>(".dc-merci");
    const lire = (k: string) => {
      try {
        return localStorage.getItem(k);
      } catch {
        return null;
      }
    };
    const ecrire = (k: string, v: string) => {
      try {
        localStorage.setItem(k, v);
      } catch {
        /* stockage refusé : le vote part quand même */
      }
    };
    const cle = `kantama-doc-avis:${page}`;
    const figer = (choix: string) =>
      avis.forEach((x) => {
        x.setAttribute("aria-pressed", String(x.dataset.avis === choix));
        x.disabled = true;
      });
    const deja = lire(cle);
    if (deja === "oui" || deja === "non") {
      figer(deja);
      if (merci) merci.textContent = "Merci pour votre avis.";
    }
    let empreinte = lire("kantama-doc-empreinte");
    if (!empreinte || !/^[A-Za-z0-9_-]{16,64}$/.test(empreinte)) {
      const o = new Uint8Array(18);
      crypto.getRandomValues(o);
      empreinte = btoa(String.fromCharCode(...o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      ecrire("kantama-doc-empreinte", empreinte);
    }
    avis.forEach((b) =>
      n.push(
        ecouter(b, "click", async () => {
          const choix = b.dataset.avis ?? "oui";
          figer(choix);
          if (merci) merci.textContent = "Envoi…";
          try {
            const r = await fetch("/v1/public/documentation/avis", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ page, utile: choix === "oui", empreinte }),
            });
            if (!r.ok) throw new Error(String(r.status));
            ecrire(cle, choix);
            if (merci) merci.textContent = "Merci pour votre avis.";
          } catch {
            avis.forEach((x) => {
              x.disabled = false;
              x.setAttribute("aria-pressed", "false");
            });
            if (merci) merci.textContent = "Envoi impossible pour le moment : réessayez.";
          }
        }),
      ),
    );

    const sig = aide.querySelector<HTMLButtonElement>(".dc-sig");
    const form = lp.querySelector<HTMLFormElement>("#dc-sig");
    const ok = lp.querySelector<HTMLElement>(".dc-ok");
    if (sig && form) {
      const message = form.querySelector<HTMLTextAreaElement>("textarea")!;
      const contact = form.querySelector<HTMLInputElement>("input[type=email]")!;
      const erreur = form.querySelector<HTMLElement>(".dc-err")!;
      const envoyer = form.querySelector<HTMLButtonElement>(".dc-env")!;
      const ouvrir = (o: boolean) => {
        form.hidden = !o;
        sig.setAttribute("aria-expanded", String(o));
        if (o) message.focus();
        else sig.focus();
      };
      const signaler = (texte: string, champ?: HTMLElement) => {
        erreur.textContent = texte;
        [message, contact].forEach((c) => c.removeAttribute("aria-invalid"));
        if (champ) {
          champ.setAttribute("aria-invalid", "true");
          champ.focus();
        }
      };
      n.push(ecouter(sig, "click", () => ouvrir(form.hidden)));
      n.push(ecouter(form.querySelector("[data-annuler]")!, "click", () => ouvrir(false)));
      n.push(
        ecouter(form, "submit", async (e) => {
          e.preventDefault();
          const m = message.value.trim();
          const c = contact.value.trim();
          if (m.length < 10) return signaler("Décrivez le problème en 10 caractères au moins.", message);
          if (c && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c)) return signaler("Adresse e-mail invalide (ou laissez le champ vide).", contact);
          signaler("");
          envoyer.disabled = true;
          envoyer.textContent = "Envoi…";
          try {
            const r = await fetch("/v1/public/documentation/signalement", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ page, message: m, contact: c || null }),
            });
            if (r.status === 429) throw new Error("Trop d'envois depuis votre réseau : réessayez dans une heure.");
            if (!r.ok) throw new Error("Envoi impossible pour le moment : réessayez.");
            form.hidden = true;
            sig.hidden = true;
            if (ok) ok.hidden = false;
          } catch (err) {
            signaler(err instanceof Error && err.message.startsWith("Trop") ? err.message : "Envoi impossible pour le moment : réessayez.");
          } finally {
            envoyer.disabled = false;
            envoyer.textContent = "Envoyer";
          }
        }),
      );
    }
  }

  const toc = Array.from(lp.querySelectorAll<HTMLAnchorElement>(".dc-d > a[href^='#']"));
  const cibles = toc.map((a) => document.getElementById(decodeURIComponent((a.getAttribute("href") ?? "#").slice(1))));
  if (toc.length) {
    let image = 0;
    const espion = () => {
      image = 0;
      let k = 0;
      cibles.forEach((c, j) => {
        if (c && c.getBoundingClientRect().top < 140) k = j;
      });
      if (innerHeight + scrollY >= document.documentElement.scrollHeight - 4) k = toc.length - 1;
      toc.forEach((a, j) => a.classList.toggle("on", j === k));
    };
    n.push(ecouter(window, "scroll", () => void (image ||= requestAnimationFrame(espion)), { passive: true }));
    n.push(() => cancelAnimationFrame(image));
    espion();
  }
  return n;
}

/** tarifs : mensuel ou annuel. */
/** Parcours « Apprendre Kantama » (apprendre.SCRIPT_APPRENDRE) : chapitres terminés gardés dans le navigateur (cochés dans
 *  la barre et sur l'accueil, jauge, « Reprendre »), bouton « Marquer comme terminé », questions à réponse immédiate. */
function apprendre(lp: HTMLElement): Nettoyage[] {
  const n: Nettoyage[] = [];
  const connus = [...new Set([...lp.querySelectorAll<HTMLElement>(".ap-g [data-chap]")].map((a) => a.dataset.chap ?? ""))].filter(Boolean);
  const stockage = (() => {
    try {
      return window.localStorage;
    } catch {
      return null;
    }
  })();
  const lire = () => lireTermines(stockage, connus);
  const ecrire = (v: string[]) => {
    try {
      stockage?.setItem(CLE_PROGRESSION, JSON.stringify(v));
    } catch {
      /* stockage bloqué (navigation privée) : la progression ne sera simplement pas gardée */
    }
  };
  const peindre = () => {
    const t = lire();
    lp.querySelectorAll<HTMLElement>("[data-chap]").forEach((a) => a.classList.toggle("fait", t.includes(a.dataset.chap ?? "")));
    lp.querySelectorAll<HTMLElement>("[data-progression] span").forEach((s) => (s.textContent = texteProgression(t.length, connus.length)));
    const txt = lp.querySelector<HTMLElement>("[data-progression-texte]");
    if (txt) txt.textContent = texteProgression(t.length, connus.length);
    const jauge = lp.querySelector<HTMLElement>(".ap-jauge");
    if (jauge) {
      jauge.setAttribute("aria-valuenow", String(t.length));
      const i = jauge.querySelector<HTMLElement>("i");
      if (i) i.style.width = `${connus.length ? (100 * t.length) / connus.length : 0}%`;
    }
    const go = lp.querySelector<HTMLAnchorElement>("[data-reprendre]");
    if (go) {
      const suivant = prochain(connus, t);
      const lien = lp.querySelector<HTMLAnchorElement>(`.ap-g [data-chap="${suivant ?? connus[0]}"]`);
      if (lien) go.href = lien.href;
      const libelle = go.querySelector("span");
      if (libelle) libelle.textContent = t.length === 0 ? "Commencer" : suivant ? "Reprendre" : "Revoir le parcours";
    }
  };
  const fin = lp.querySelector<HTMLElement>(".ap-fin");
  if (fin) {
    const bouton = fin.querySelector<HTMLButtonElement>(".ap-term"), bravo = fin.querySelector<HTMLElement>(".ap-bravo");
    const chapitre = fin.dataset.chapitre ?? "";
    const marquer = () => {
      bouton?.setAttribute("aria-pressed", "true");
      if (bravo) bravo.hidden = false;
    };
    if (lire().includes(chapitre)) marquer();
    if (bouton)
      n.push(
        ecouter(bouton, "click", () => {
          ecrire(terminer(lire(), chapitre, connus));
          marquer();
          peindre();
        }),
      );
  }
  lp.querySelectorAll<HTMLElement>(".ap-q").forEach((q) => {
    const choix = q.querySelectorAll<HTMLButtonElement>("[data-c]");
    const resultat = q.querySelector<HTMLElement>(".ap-qr"), explication = q.querySelector<HTMLElement>(".ap-qe");
    choix.forEach((c) =>
      n.push(
        ecouter(c, "click", () => {
          const juste = reponseJuste(q.dataset.bonne ?? null, c.dataset.c ?? null);
          c.classList.add(juste ? "juste" : "faux");
          if (resultat) resultat.textContent = juste ? "Exact." : "Pas tout à fait : réessayez.";
          if (juste) {
            if (explication) explication.hidden = false;
            choix.forEach((x) => (x.disabled = true));
          }
        }),
      ),
    );
  });
  peindre();
  return n;
}

function tarifs(lp: HTMLElement): Nettoyage[] {
  const bs = lp.querySelectorAll(".tf-bs button");
  return Array.from(bs).map((b) =>
    ecouter(b, "click", () => {
      bs.forEach((x) => x.classList.toggle("on", x === b));
      const p = b.getAttribute("data-per") === "a" ? "data-a" : "data-m";
      lp.querySelectorAll(".tf-p [data-m]").forEach((e) => (e.textContent = e.getAttribute(p)));
    }),
  );
}

/** journal : filtre des entrées. */
function journal(lp: HTMLElement): Nettoyage[] {
  const bs = lp.querySelectorAll(".jr-f button"), es = lp.querySelectorAll<HTMLElement>(".jr-e");
  return Array.from(bs).map((b) =>
    ecouter(b, "click", () => {
      bs.forEach((x) => x.classList.toggle("on", x === b));
      const k = b.getAttribute("data-o");
      es.forEach((e) => (e.hidden = k !== "tout" && e.getAttribute("data-et") !== k));
    }),
  );
}

export function ComportementSite({ page }: { page: PageAnimee }) {
  useSombre(); // le site n'a qu'un thème : le choix « de jour » de la console revient en partant
  useEffect(() => {
    const lp = document.querySelector<HTMLElement>(".lp");
    const calme = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const n: Nettoyage[] = lp ? socle(lp, calme) : [];
    if (lp && page === "accueil") n.push(...accueil(lp, calme));
    if (lp && page === "documentation") n.push(...documentation(lp));
    if (lp && page === "apprendre") n.push(...documentation(lp), ...apprendre(lp));
    if (lp && page === "tarifs") n.push(...tarifs(lp));
    if (lp && page === "journal") n.push(...journal(lp));
    return () => {
      n.forEach((f) => f());
    };
  }, [page]);
  return null;
}
