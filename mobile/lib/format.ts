// Formats d'affichage, à la manière de la planche et de la console (console/lib/vue.ts).

const deux = (n: number) => String(n).padStart(2, "0");
const MOIS = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
const JOURS = ["dim.", "lun.", "mar.", "mer.", "jeu.", "ven.", "sam."];

/** « 07:41 » */
export function hm(at: number | null | undefined): string {
  if (!at) return "—";
  const d = new Date(at * 1000);
  return `${deux(d.getHours())}:${deux(d.getMinutes())}`;
}

/** « 07:41:02 » */
export function hms(at: number | null | undefined): string {
  if (!at) return "—";
  const d = new Date(at * 1000);
  return `${deux(d.getHours())}:${deux(d.getMinutes())}:${deux(d.getSeconds())}`;
}

/** « 2 nov. » */
export function jour(at: number | null | undefined): string {
  if (!at) return "—";
  const d = new Date(at * 1000);
  return `${d.getDate()} ${MOIS[d.getMonth()]}`;
}

/** « 07:12 », « hier 22:14 », « lun. 22:04 », « 3 nov. » */
export function quand(at: number | null | undefined, t = Date.now() / 1000): string {
  if (!at) return "—";
  const d = new Date(at * 1000);
  const auj = new Date(t * 1000);
  auj.setHours(0, 0, 0, 0);
  const debut = new Date(at * 1000);
  debut.setHours(0, 0, 0, 0);
  const jours = Math.round((auj.getTime() - debut.getTime()) / 86400000);
  if (jours <= 0) return hm(at);
  if (jours === 1) return `hier ${hm(at)}`;
  if (jours < 7) return `${JOURS[d.getDay()]} ${hm(at)}`;
  return jour(at);
}

/** Même jour (local) que `t` ? */
export function aujourdhui(at: number, t = Date.now() / 1000): boolean {
  const a = new Date(at * 1000);
  const b = new Date(t * 1000);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** Durée écoulée courte : « 7 min », « 2 h », « 3 j ». */
export function duree(depuis: number | null | undefined, t = Date.now() / 1000): string {
  if (!depuis) return "—";
  const d = Math.max(0, t - depuis);
  if (d < 60) return `${Math.max(1, Math.round(d))} s`;
  if (d < 3600) return `${Math.round(d / 60)} min`;
  if (d < 86400) return `${Math.round(d / 3600)} h`;
  return `${Math.round(d / 86400)} j`;
}

/** « il y a 2 h » */
export function ilYA(at: number | null | undefined, t = Date.now() / 1000): string {
  if (!at) return "jamais";
  const d = Math.max(0, t - at);
  if (d < 45) return "à l'instant";
  return `il y a ${duree(at, t)}`;
}

const nombre = (x: number, decimales: number) => {
  const [e, f] = x.toFixed(decimales).split(".");
  const groupes = e.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return f ? `${groupes},${f}` : groupes;
};

/** « 99,98 % » */
export function pourcent(x: number | null | undefined): string {
  return x === null || x === undefined ? "—" : `${nombre(x * 100, 2)} %`;
}

/** « 1 240 ms » */
export function ms(x: number | null | undefined): string {
  return x === null || x === undefined ? "—" : `${nombre(x, 0)} ms`;
}

/** « 1 250 000 » */
export function entier(x: number): string {
  return nombre(x, 0);
}

/** Code d'appairage « 382914 » → « 382 914 ». */
export function codeAppairage(c: string): string {
  return c.length === 6 ? `${c.slice(0, 3)} ${c.slice(3)}` : c;
}
