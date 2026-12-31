// Connexion et inscription : cadre du site public (components/Entree.tsx), sombre seulement comme sa
// maquette ; le script retire « .clair » avant la première peinture (le thème revient en partant).
import { SCRIPT_SOMBRE } from "@/lib/theme-script";

export default function MiseEnPage({ children }: { children: React.ReactNode }) {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: SCRIPT_SOMBRE }} />
      {children}
    </>
  );
}
