// Cadre plein écran des écrans de la planche (kantama.css : .ech ; console.css : .plein). Posé par les
// mises en page de l'application ; le site public (app/(site), /statut) s'en passe, comme sa maquette.
export function Plein({ children }: { children: React.ReactNode }) {
  return <div className="ech plein">{children}</div>;
}
