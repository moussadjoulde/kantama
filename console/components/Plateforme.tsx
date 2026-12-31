// Lot 6 : plateformes des connecteurs. Logos en gris (planche v8 : logo(slug, taille) en #8A8F98, ici la
// couleur --t3 du thème), noms, et adresse FIXE de l'API que l'agent appelle (affichée pour information :
// elle est compilée dans l'agent, la console ne la transmet à personne).

import type { Fournisseur } from "@/lib/api";
import { Icone } from "./Icone";

export const PLATEFORMES: Record<Fournisseur, { nom: string; api: string }> = {
  vercel: { nom: "Vercel", api: "https://api.vercel.com" },
  cloudflare: { nom: "Cloudflare", api: "https://api.cloudflare.com/client/v4" },
  supabase: { nom: "Supabase", api: "https://api.supabase.com" },
  eas: { nom: "Expo (EAS)", api: "https://api.expo.dev" },
  github: { nom: "GitHub", api: "https://api.github.com" },
  hetzner: { nom: "Hetzner Cloud", api: "https://api.hetzner.cloud/v1" },
};

/** Plateformes d'un coût saisi : les fournisseurs, plus le serveur et « autre ». */
export const NOMS_PLATEFORMES: Record<string, string> = {
  ...Object.fromEntries(Object.entries(PLATEFORMES).map(([k, v]) => [k, v.nom])),
  serveur: "Serveur",
  autre: "Autre",
};

// Tracés des logos de la planche (docs/ecrans/v2/logos, Simple Icons, 24 × 24).
const TRACES: Partial<Record<string, string>> = {
  vercel: "M24 22.525H0l12-21.05 12 21.05z",
  cloudflare:
    "M16.5088 16.8447c.1475-.5068.0908-.9707-.1553-1.3154-.2246-.3164-.6045-.499-1.0615-.5205l-8.6592-.1123a.1559.1559 0 0 1-.1333-.0713c-.0283-.042-.0351-.0986-.021-.1553.0278-.084.1123-.1484.2036-.1562l8.7359-.1123c1.0351-.0489 2.1601-.8868 2.5537-1.9136l.499-1.3013c.0215-.0561.0293-.1128.0147-.168-.5625-2.5463-2.835-4.4453-5.5499-4.4453-2.5039 0-4.6284 1.6177-5.3876 3.8614-.4927-.3658-1.1187-.5625-1.794-.499-1.2026.119-2.1665 1.083-2.2861 2.2856-.0283.31-.0069.6128.0635.894C1.5683 13.171 0 14.7754 0 16.752c0 .1748.0142.3515.0352.5273.0141.083.0844.1475.1689.1475h15.9814c.0909 0 .1758-.0645.2032-.1553l.12-.4268zm2.7568-5.5634c-.0771 0-.1611 0-.2383.0112-.0566 0-.1054.0415-.127.0976l-.3378 1.1744c-.1475.5068-.0918.9707.1543 1.3164.2256.3164.6055.498 1.0625.5195l1.8437.1133c.0557 0 .1055.0263.1329.0703.0283.043.0351.1074.0214.1562-.0283.084-.1132.1485-.204.1553l-1.921.1123c-1.041.0488-2.1582.8867-2.5527 1.914l-.1406.3585c-.0283.0713.0215.1416.0986.1416h6.5977c.0771 0 .1474-.0489.169-.126.1122-.4082.1757-.837.1757-1.2803 0-2.6025-2.125-4.727-4.7344-4.727",
  supabase:
    "M11.9 1.036c-.015-.986-1.26-1.41-1.874-.637L.764 12.05C-.33 13.427.65 15.455 2.409 15.455h9.579l.113 7.51c.014.985 1.259 1.408 1.873.636l9.262-11.653c1.093-1.375.113-3.403-1.645-3.403h-9.642z",
  github:
    "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12",
};

/** Logo gris d'une plateforme ; sans logo dans la planche (Expo, serveur), une icône Lucide grise. */
export function LogoPlateforme({ id, taille = 13 }: { id: string; taille?: number }) {
  const d = TRACES[id];
  if (!d) {
    return (
      <span className="pf-lg pf-ic" style={{ width: taille, height: taille }} aria-hidden="true">
        <Icone nom={id === "eas" ? "smartphone" : id === "serveur" || id === "hetzner" ? "server" : "box"} />
      </span>
    );
  }
  return (
    <svg className="logo pf-lg" viewBox="0 0 24 24" width={taille} height={taille} fill="currentColor" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}
