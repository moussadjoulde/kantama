"use client";
// Création d'un espace pour un client : l'espace naît avec sa formule (ou un forfait sur mesure) et une invitation
// NOMINATIVE de son propriétaire. Le client ouvre le lien, crée SA passkey et entre propriétaire : l'exploitant ne
// voit jamais sa passkey et ne peut pas se connecter à sa place.

import { useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Panneau } from "@/components/planche";
import { api } from "@/lib/api";
import { date, type Forfait, gesteConfirme, lireOperateur } from "@/lib/operateur";
import { Messages } from "../communs";

const FORMULES = [
  { nom: "solo", libelle: "Solo" },
  { nom: "equipe", libelle: "Équipe" },
  { nom: "entreprise", libelle: "Entreprise" },
];

export function NouvelEspace({ onCree }: { onCree: () => void }) {
  const [ouvert, setOuvert] = useState(false);
  const [forfaits, setForfaits] = useState<Forfait[]>([]);
  const [slug, setSlug] = useState("");
  const [nom, setNom] = useState("");
  const [formule, setFormule] = useState("solo");
  const [forfaitId, setForfaitId] = useState("");
  const [email, setEmail] = useState("");
  const [nomProprio, setNomProprio] = useState("");
  const [occupe, setOccupe] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);
  const [cree, setCree] = useState<{ espace: { slug: string }; code: string; lien: string; expire_le: number } | null>(null);

  useEffect(() => {
    if (ouvert) lireOperateur<{ forfaits: Forfait[] }>("/v1/operateur/forfaits").then((r) => setForfaits((r?.forfaits ?? []).filter((f) => !f.archive_le)), () => setForfaits([]));
  }, [ouvert]);

  const valide = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/.test(slug) && nom.trim().length > 0 && /.+@.+\..+/.test(email);

  if (!ouvert) {
    return (
      <div className="op-actions">
        <button type="button" className="bt sec" onClick={() => (setOuvert(true), setCree(null))}>
          <Icone nom="plus" />
          Créer un espace pour un client
        </button>
      </div>
    );
  }
  return (
    <Panneau titre="Nouvel espace client" droite="le propriétaire crée lui-même sa passkey">
      <Messages erreur={erreur} info={null} />
      {cree ? (
        <div className="op-formulaire">
          <p className="op-ok" role="status">
            <Icone nom="circle-check" />
            Espace « {cree.espace.slug} » créé. Transmettez ce lien au client (valable jusqu&apos;au {date(cree.expire_le)}, montré cette fois seulement) :
          </p>
          <p className="op-code mono">{cree.lien}</p>
          <p className="t3" style={{ margin: 0 }}>
            Code d&apos;invitation : <span className="mono">{cree.code}</span> · il ne sert qu&apos;avec l&apos;adresse e-mail prévue.
          </p>
          <div className="op-actions">
            <button
              type="button"
              className="bt sec"
              onClick={() => {
                navigator.clipboard?.writeText(cree.lien).catch(() => undefined);
              }}
            >
              <Icone nom="copy" />
              Copier le lien
            </button>
            <button type="button" className="bt sec" onClick={() => (setOuvert(false), setCree(null), setSlug(""), setNom(""), setEmail(""), setNomProprio(""), setForfaitId(""))}>
              Fermer
            </button>
          </div>
        </div>
      ) : (
        <form
          className="op-formulaire"
          onSubmit={async (e) => {
            e.preventDefault();
            setOccupe(true);
            setErreur(null);
            let resultat: typeof cree = null;
            const err = await gesteConfirme("creation", slug, async (confirmation) => {
              resultat = await api.post<NonNullable<typeof cree>>("/v1/operateur/espaces", {
                slug, nom: nom.trim(), formule, forfait_id: forfaitId || null, email_proprietaire: email.trim(), nom_proprietaire: nomProprio.trim() || null, confirmation,
              });
            });
            setOccupe(false);
            if (err) setErreur(err);
            else {
              setCree(resultat);
              onCree();
            }
          }}
        >
          <div className="op-ligne">
            <div className="op-champ">
              <label htmlFor="ne-slug">Adresse de l&apos;espace</label>
              <div className="in-f">
                <input id="ne-slug" value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase())} placeholder="acme" maxLength={32} required />
              </div>
            </div>
            <div className="op-champ" style={{ flex: 1 }}>
              <label htmlFor="ne-nom">Nom de l&apos;espace</label>
              <div className="in-f">
                <input id="ne-nom" value={nom} onChange={(e) => setNom(e.target.value)} placeholder="ACME Guinée" maxLength={120} required />
              </div>
            </div>
            <div className="op-champ">
              <label htmlFor="ne-formule">Formule standard</label>
              <select id="ne-formule" value={formule} onChange={(e) => setFormule(e.target.value)}>
                {FORMULES.map((f) => (
                  <option key={f.nom} value={f.nom}>
                    {f.libelle}
                  </option>
                ))}
              </select>
            </div>
            <div className="op-champ">
              <label htmlFor="ne-forfait">Forfait sur mesure (facultatif)</label>
              <select id="ne-forfait" value={forfaitId} onChange={(e) => setForfaitId(e.target.value)}>
                <option value="">aucun</option>
                {forfaits.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.libelle}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="op-ligne">
            <div className="op-champ" style={{ flex: 1 }}>
              <label htmlFor="ne-email">E-mail du propriétaire</label>
              <div className="in-f">
                <input id="ne-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="direction@client.com" required />
              </div>
            </div>
            <div className="op-champ" style={{ flex: 1 }}>
              <label htmlFor="ne-proprio">Nom du propriétaire (aide-mémoire)</label>
              <div className="in-f">
                <input id="ne-proprio" value={nomProprio} onChange={(e) => setNomProprio(e.target.value)} maxLength={120} />
              </div>
            </div>
            <button type="button" className="bt sec" onClick={() => setOuvert(false)}>
              Annuler
            </button>
            <button type="submit" className="bt bleu" disabled={occupe || !valide}>
              <Icone nom="key-round" />
              Confirmer et créer
            </button>
          </div>
        </form>
      )}
    </Panneau>
  );
}
