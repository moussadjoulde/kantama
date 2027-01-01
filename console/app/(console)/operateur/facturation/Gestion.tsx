"use client";
// Facturation · gestes de l'exploitant : prix publics des formules, codes promo, virement reçu et avoir sur une
// facture, exports CSV. Chaque geste est confirmé par la passkey de l'opérateur et inscrit au journal.

import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Etat, Panneau } from "@/components/planche";
import { api } from "@/lib/api";
import { type CodePromo, date, gesteConfirme, lireOperateur, peutFinance, type PrixPlateforme, type RoleOperateur, somme, versMineures, versSecondes } from "@/lib/operateur";
import { Messages } from "../communs";

const LIBELLES_PRIX: Record<string, [string, string]> = {
  prix_eur_membre_mois: ["Équipe · par membre · mois", "EUR"],
  prix_eur_membre_an: ["Équipe · par membre · an", "EUR"],
  prix_gnf_membre_mois: ["Équipe · par membre · mois", "GNF"],
  prix_gnf_membre_an: ["Équipe · par membre · an", "GNF"],
};

export function PrixPanneau({ role }: { role: RoleOperateur | null }) {
  const [v, setV] = useState<PrixPlateforme | null>(null);
  const [saisie, setSaisie] = useState<Record<string, string>>({});
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);
  const charger = useCallback(() => lireOperateur<PrixPlateforme>("/v1/operateur/prix").then(setV, (e) => setErreur(e instanceof Error ? e.message : String(e))), []);
  useEffect(() => void charger(), [charger]);

  async function envoyer(corps: Record<string, unknown>, fait: string) {
    setOccupe(true);
    setErreur(null);
    setInfo(null);
    const err = await gesteConfirme("prix", "plateforme", (confirmation) => api.put("/v1/operateur/prix", { ...corps, confirmation }));
    setOccupe(false);
    if (err) setErreur(err);
    else {
      setInfo(fait);
      setSaisie({});
      charger();
    }
  }

  const changes = Object.fromEntries(
    Object.entries(saisie)
      .map(([k, x]) => [k, versMineures(x, LIBELLES_PRIX[k][1])] as const)
      .filter(([, x]) => x !== null),
  );
  return (
    <Panneau titre="Prix publics des formules" droite="valent pour tout nouveau passage et chaque échéance">
      <Messages erreur={erreur} info={info} />
      {!v ? (
        <p className="op-vide">Chargement…</p>
      ) : (
        <form className="op-formulaire" onSubmit={(e) => (e.preventDefault(), envoyer(changes, "Prix enregistrés."))}>
          <div className="op-defile">
            <table className="tb">
              <thead>
                <tr>
                  <th>Prix</th>
                  <th>Effectif</th>
                  <th>Configuration du serveur</th>
                  {peutFinance(role) ? <th>Nouveau prix</th> : null}
                </tr>
              </thead>
              <tbody>
                {Object.entries(v.prix).map(([k, p]) => (
                  <tr key={k}>
                    <td>
                      {LIBELLES_PRIX[k]?.[0] ?? k} <span className="t3">({LIBELLES_PRIX[k]?.[1]})</span>
                    </td>
                    <td>
                      {p.effectif ? somme(p.effectif, LIBELLES_PRIX[k][1]) : "non proposé"}
                      {p.pose !== null ? (
                        <>
                          {" "}
                          <Etat ton="alerte">réglé ici</Etat>
                        </>
                      ) : null}
                    </td>
                    <td className="t3">{p.configuration ? somme(p.configuration, LIBELLES_PRIX[k][1]) : "0 (non proposé)"}</td>
                    {peutFinance(role) ? (
                      <td>
                        <div className="op-ligne" style={{ gap: 6 }}>
                          <div className="in-f" style={{ width: 120 }}>
                            <input aria-label={`Nouveau prix : ${LIBELLES_PRIX[k]?.[0]} (${LIBELLES_PRIX[k]?.[1]})`} inputMode="decimal" value={saisie[k] ?? ""} onChange={(e) => setSaisie({ ...saisie, [k]: e.target.value })} />
                          </div>
                          {p.pose !== null ? (
                            <button type="button" className="op-lien" disabled={occupe} onClick={() => envoyer({ retablir: [k] }, "Prix rendu à la configuration du serveur.")}>
                              rétablir
                            </button>
                          ) : null}
                        </div>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {peutFinance(role) ? (
            <div className="op-actions">
              <button type="submit" className="bt bleu" disabled={occupe || Object.keys(changes).length === 0}>
                <Icone nom="key-round" />
                Confirmer les prix
              </button>
            </div>
          ) : null}
        </form>
      )}
    </Panneau>
  );
}

export function CodesPromoPanneau({ role }: { role: RoleOperateur | null }) {
  const [codes, setCodes] = useState<CodePromo[] | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);
  const [code, setCode] = useState("");
  const [genre, setGenre] = useState<"pourcentage" | "montant">("pourcentage");
  const [valeur, setValeur] = useState("");
  const [devise, setDevise] = useState("EUR");
  const [fin, setFin] = useState("");
  const [usages, setUsages] = useState("");
  const charger = useCallback(
    () => lireOperateur<{ codes: CodePromo[] }>("/v1/operateur/codes-promo").then((r) => setCodes(r?.codes ?? []), (e) => setErreur(e instanceof Error ? e.message : String(e))),
    [],
  );
  useEffect(() => void charger(), [charger]);

  async function geste(cible: string, appel: Parameters<typeof gesteConfirme>[2], fait: string) {
    setOccupe(true);
    setErreur(null);
    setInfo(null);
    const err = await gesteConfirme("promo", cible, appel);
    setOccupe(false);
    if (err) setErreur(err);
    else {
      setInfo(fait);
      charger();
    }
  }
  const montant = genre === "pourcentage" ? Number(valeur) : versMineures(valeur, devise);
  const valide = /^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(code) && montant !== null && montant > 0 && (genre === "montant" || montant <= 100);

  return (
    <Panneau titre="Codes promo" droite="appliqués au passage à Équipe · comptés au paiement validé">
      <Messages erreur={erreur} info={info} />
      {!codes ? (
        <p className="op-vide">Chargement…</p>
      ) : codes.length === 0 ? (
        <p className="op-vide">Aucun code promo.</p>
      ) : (
        <div className="op-defile">
          <table className="tb">
            <thead>
              <tr>
                <th>Code</th>
                <th>Réduction</th>
                <th>Validité</th>
                <th>Usages</th>
                <th>État</th>
                {peutFinance(role) ? <th /> : null}
              </tr>
            </thead>
            <tbody>
              {codes.map((k) => (
                <tr key={k.code}>
                  <td className="mono">{k.code}</td>
                  <td>{k.genre === "pourcentage" ? `${k.valeur} %` : somme(k.valeur, k.devise ?? "EUR")}</td>
                  <td className="t3">{k.fin ? `jusqu'au ${date(k.fin)}` : "sans fin"}</td>
                  <td>
                    {k.usages}
                    {k.usages_max !== null ? ` / ${k.usages_max}` : ""}
                  </td>
                  <td>{k.archive_le ? <Etat ton="">archivé</Etat> : <Etat ton="ok">actif</Etat>}</td>
                  {peutFinance(role) ? (
                    <td>
                      {!k.archive_le ? (
                        <button type="button" className="op-lien" disabled={occupe} onClick={() => geste(k.code, (confirmation) => api.post(`/v1/operateur/codes-promo/${encodeURIComponent(k.code)}/archive`, { confirmation }), `Code ${k.code} archivé.`)}>
                          archiver
                        </button>
                      ) : null}
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {peutFinance(role) ? (
        <form
          className="op-ligne"
          style={{ marginTop: 12 }}
          onSubmit={(e) => {
            e.preventDefault();
            geste(
              code,
              (confirmation) =>
                api.post("/v1/operateur/codes-promo", {
                  code, genre, valeur: montant, devise: genre === "montant" ? devise : null, fin: versSecondes(fin), usages_max: usages ? Number(usages) : null, formules: ["equipe"], confirmation,
                }),
              `Code ${code} créé.`,
            );
          }}
        >
          <div className="op-champ">
            <label htmlFor="cp-code">Nouveau code</label>
            <div className="in-f">
              <input id="cp-code" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="BIENVENUE20" maxLength={32} />
            </div>
          </div>
          <div className="op-champ">
            <label htmlFor="cp-genre">Réduction</label>
            <select id="cp-genre" value={genre} onChange={(e) => setGenre(e.target.value as "pourcentage" | "montant")}>
              <option value="pourcentage">pourcentage</option>
              <option value="montant">montant</option>
            </select>
          </div>
          <div className="op-champ">
            <label htmlFor="cp-valeur">{genre === "pourcentage" ? "Pourcentage" : `Montant (${devise})`}</label>
            <div className="in-f" style={{ width: 110 }}>
              <input id="cp-valeur" inputMode="decimal" value={valeur} onChange={(e) => setValeur(e.target.value)} />
            </div>
          </div>
          {genre === "montant" ? (
            <div className="op-champ">
              <label htmlFor="cp-devise">Devise</label>
              <select id="cp-devise" value={devise} onChange={(e) => setDevise(e.target.value)}>
                <option>EUR</option>
                <option>GNF</option>
              </select>
            </div>
          ) : null}
          <div className="op-champ">
            <label htmlFor="cp-fin">Valable jusqu&apos;au</label>
            <div className="in-f">
              <input id="cp-fin" type="date" value={fin} onChange={(e) => setFin(e.target.value)} />
            </div>
          </div>
          <div className="op-champ">
            <label htmlFor="cp-usages">Usages au plus</label>
            <div className="in-f" style={{ width: 90 }}>
              <input id="cp-usages" type="number" min={1} value={usages} onChange={(e) => setUsages(e.target.value)} />
            </div>
          </div>
          <button type="submit" className="bt bleu" disabled={occupe || !valide}>
            <Icone nom="key-round" />
            Créer
          </button>
        </form>
      ) : null}
    </Panneau>
  );
}

/** Gestes sur une facture émise : virement reçu (si à régler), avoir (si positive). */
export function ActionsFacture({ f, onFait }: { f: { id: string; espace_id: string; genre: string; numero: string | null; etat: string; total: number; devise: string }; onFait: (message: string | null, erreur: string | null) => void }) {
  const [mode, setMode] = useState<"" | "virement" | "avoir">("");
  const [texte, setTexte] = useState("");
  const [montant, setMontant] = useState("");
  const [occupe, setOccupe] = useState(false);
  async function envoyer() {
    setOccupe(true);
    const err = await gesteConfirme("facture", f.espace_id, (confirmation) =>
      mode === "virement"
        ? api.post(`/v1/operateur/factures/${f.id}/virement`, { reference: texte, confirmation })
        : api.post(`/v1/operateur/factures/${f.id}/avoir`, { motif: texte, montant: montant ? versMineures(montant, f.devise) : null, confirmation }),
    );
    setOccupe(false);
    onFait(err ? null : mode === "virement" ? `Virement constaté : ${f.numero} réglée.` : `Avoir émis sur ${f.numero}.`, err);
    if (!err) setMode("");
  }
  if (!f.numero || f.genre === "avoir") return null;
  if (!mode) {
    return (
      <span className="op-ligne" style={{ gap: 8 }}>
        {f.etat === "a_regler" ? (
          <button type="button" className="op-lien" onClick={() => (setMode("virement"), setTexte(""))}>
            virement reçu
          </button>
        ) : null}
        {f.total > 0 && f.etat !== "annulee" ? (
          <button type="button" className="op-lien" onClick={() => (setMode("avoir"), setTexte(""), setMontant(""))}>
            avoir
          </button>
        ) : null}
      </span>
    );
  }
  return (
    <form className="op-ligne" style={{ gap: 6 }} onSubmit={(e) => (e.preventDefault(), envoyer())}>
      <div className="in-f" style={{ width: 170 }}>
        <input aria-label={mode === "virement" ? "Référence du virement" : "Motif de l'avoir"} value={texte} onChange={(e) => setTexte(e.target.value)} placeholder={mode === "virement" ? "Référence du virement" : "Motif de l'avoir"} />
      </div>
      {mode === "avoir" ? (
        <div className="in-f" style={{ width: 110 }}>
          <input aria-label={`Montant de l'avoir (${f.devise}), vide : tout`} inputMode="decimal" value={montant} onChange={(e) => setMontant(e.target.value)} placeholder="tout" />
        </div>
      ) : null}
      <button type="submit" className="bt bleu" disabled={occupe || texte.trim().length < (mode === "virement" ? 2 : 3)}>
        <Icone nom="key-round" />
        Confirmer
      </button>
      <button type="button" className="op-lien" onClick={() => setMode("")}>
        annuler
      </button>
    </form>
  );
}

export function Exports({ role }: { role: RoleOperateur | null }) {
  const liens = [
    { nom: "espaces", texte: "Espaces", finance: false },
    { nom: "factures", texte: "Factures", finance: true },
    { nom: "paiements", texte: "Paiements", finance: true },
    { nom: "journal", texte: "Journal des opérateurs", finance: false },
  ].filter((l) => !l.finance || peutFinance(role));
  return (
    <Panneau titre="Exports CSV" droite="UTF-8, séparateur « ; » (Excel)">
      <div className="op-actions">
        {liens.map((l) => (
          <a key={l.nom} className="bt sec" href={`/v1/operateur/exports/${l.nom}.csv`} download>
            <Icone nom="download" />
            {l.texte}
          </a>
        ))}
      </div>
    </Panneau>
  );
}
