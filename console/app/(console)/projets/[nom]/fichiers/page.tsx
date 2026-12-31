"use client";
// Lot N8 : fichiers de configuration. Chaque fichier est déclaré dans kantama.yaml ; l'agent le lit à la demande (masqué) et
// donne l'empreinte de ses octets réels. Le modifier prépare core.config.apply, le contenu en pièce jointe : relu et signé
// dans le tiroir, l'agent l'écrit en place, le teste, recharge, et remet l'ancien contenu si le test ou le rechargement échoue.

import { useParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { Icone } from "@/components/Icone";
import { useSousMenu } from "@/components/projet/SousMenu";
import { TiroirOrdre } from "@/components/TiroirOrdre";
import { api, ErreurApi, type OrdreVue } from "@/lib/api";
import { differences, MASQUE, resume, taille } from "@/lib/fichiers";
import { age } from "@/lib/suivi";
import "../projet.css";

type Fichier = {
  id: string; label: string; description: string | null; path: string; env: string; editable: boolean; test: string[]; reload: string[];
  size: number | null; sha256: string | null; modified_at: number | null; in_source: boolean; error: string | null;
};
type Vue = { fichiers: Fichier[]; lu_le: number | null; pris_en_charge: boolean; annonce: boolean; droit: boolean; formule: string };
type Lecture = { id: string; path: string; content: string; sha256: string; size: number | null; modified_at: number | null; masked: boolean; editable: boolean };

function Panneau({ f, v, nom, onOrdre }: { f: Fichier; v: Vue; nom: string; onOrdre: (o: OrdreVue) => void }) {
  const [lu, setLu] = useState<Lecture | null>(null);
  const [texte, setTexte] = useState<string | null>(null);
  const [envoi, setEnvoi] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);
  const lire = async () => {
    setErreur(null);
    setEnvoi(true);
    try {
      setLu(await api.post<Lecture>(`/v1/projets/${encodeURIComponent(nom)}/fichiers/${f.id}/lecture`, {}));
      setTexte(null);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Lecture impossible.");
    } finally {
      setEnvoi(false);
    }
  };
  const diff = useMemo(() => (lu && texte !== null ? differences(lu.content, texte) : []), [lu, texte]);
  const changees = diff.filter((l) => l.genre !== "=").length;
  const preparer = async () => {
    if (!lu || texte === null) return;
    setErreur(null);
    setEnvoi(true);
    try {
      onOrdre(await api.post<OrdreVue>(`/v1/projets/${encodeURIComponent(nom)}/fichiers/${f.id}/modification`, { contenu: texte, precedent_sha256: lu.sha256 }));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Préparation impossible.");
    } finally {
      setEnvoi(false);
    }
  };
  const modifiable = f.editable && v.pris_en_charge && lu?.editable;
  return (
    <section className="pn cu-pn" id={`fichier-${f.id}`} data-fichier={f.id}>
      <header className="pn-t">
        <b>{f.label}</b>
        <span className="pn-d">
          <span className="mono">{f.path}</span> · {f.env} · {taille(f.size)}
          {f.modified_at ? ` · modifié ${age(f.modified_at)}` : ""}
        </span>
      </header>
      <div className="pn-c k-cfg">
        {f.description ? <p className="gc-p">{f.description}</p> : null}
        <p className="gc-p">
          {f.editable ? (
            <>
              Testé par <span className="mono">{f.test.join(" ")}</span>
              {f.reload.length ? (
                <>
                  , rechargé par <span className="mono">{f.reload.join(" ")}</span>
                </>
              ) : null}{" "}
              ; l&apos;ancien contenu est remis si l&apos;un des deux échoue.
            </>
          ) : (
            "Lecture seule : kantama.yaml ne déclare pas de commande de test pour ce fichier."
          )}
          {f.sha256 ? <span className="mono t4"> · {f.sha256.slice(0, 12)}…</span> : null}
        </p>
        {f.in_source ? (
          <p className="po-n ambre">
            <Icone nom="git-branch" />
            Dans le clone de déploiement : une modification faite ici rend l&apos;arbre « modifié », et un déploiement compose le refusera tant
            qu&apos;elle n&apos;est pas commitée.
          </p>
        ) : null}
        {f.error ? <p className="k-err">{f.error}</p> : null}
        <div className="gc-bts">
          <button type="button" className="bt sec" disabled={envoi} onClick={lire}>
            <Icone nom="file-code" />
            {lu ? "Relire" : "Lire"}
          </button>
          {lu && texte === null && f.editable ? (
            <button type="button" className="bt sec" disabled={!modifiable || !v.droit} onClick={() => setTexte(lu.content)}
              title={!v.droit ? `Modifier vient avec Équipe (formule actuelle : ${v.formule})` : lu.masked ? "Des valeurs ont été masquées : ce fichier se lit seulement" : undefined}>
              <Icone nom="pen-line" />
              Modifier
            </button>
          ) : null}
        </div>
        {erreur ? (
          <p className="k-err" role="alert">
            <Icone nom="alert-triangle" />
            {erreur}
          </p>
        ) : null}
        {lu && lu.masked ? (
          <p className="gc-p t4">
            L&apos;agent a masqué des valeurs ({MASQUE}) : ce contenu ne peut pas être réécrit tel quel, il se lit seulement.
          </p>
        ) : null}
        {lu && f.editable && !v.droit ? <p className="gc-p t4">Modifier un fichier vient avec Équipe (formule actuelle : {v.formule}) ; la lecture reste permise.</p> : null}
        {lu && texte === null ? <pre className="mono k-cfg-pre" data-contenu>{lu.content}</pre> : null}
        {lu && texte !== null ? (
          <>
            <textarea aria-label={`Contenu de ${f.path}`} className="mono k-cfg-ed" rows={Math.min(24, Math.max(8, texte.split("\n").length + 1))} spellCheck={false}
              value={texte} onChange={(e) => setTexte(e.target.value)} />
            <div className="k-cfg-diff" data-differences>
              {changees === 0 ? (
                <p className="gc-p t4">Aucune ligne changée.</p>
              ) : (
                resume(diff).map((l, i) =>
                  l === null ? (
                    <div key={i} className="t4">
                      …
                    </div>
                  ) : (
                    <div key={i} className={l.genre === "+" ? "aj" : l.genre === "-" ? "re" : ""}>
                      <span className="t4">{l.genre === "=" ? " " : l.genre}</span> {l.texte}
                    </div>
                  ),
                )
              )}
            </div>
            <div className="gc-bts">
              <button type="button" className="bt sec" disabled={envoi || changees === 0 || texte.includes(MASQUE)} onClick={preparer}>
                <Icone nom="pen-line" />
                Préparer la modification ({changees} ligne{changees > 1 ? "s" : ""})
              </button>
              <button type="button" className="bt sec" onClick={() => setTexte(null)}>
                Annuler
              </button>
            </div>
          </>
        ) : null}
      </div>
    </section>
  );
}

function Fichiers() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const [v, setV] = useState<Vue | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [ordre, setOrdre] = useState<OrdreVue | null>(null);
  const charger = useCallback(async () => {
    try {
      setV(await api.get<Vue>(`/v1/projets/${encodeURIComponent(nom)}/fichiers`));
    } catch (e) {
      setErreur(e instanceof ErreurApi && e.statut === 404 ? "Projet inconnu." : e instanceof Error ? e.message : "Lecture impossible.");
    }
  }, [nom]);
  useEffect(() => {
    charger();
  }, [charger]);
  useSousMenu("fichiers", [
    { groupe: "Fichiers", items: (v?.fichiers ?? []).map((f) => ({ nom: f.label, href: `#fichier-${f.id}`, etat: f.error ? ("panne" as const) : ("ok" as const) })) },
  ]);
  return (
    <>
      <div className="tt">
        <div>
          <h1>Fichiers</h1>
          <p>
            <i className={`d ${v?.fichiers.length ? "ok" : ""}`} />
            {v?.fichiers.length
              ? `Lus par l'agent${v.lu_le ? ` ${age(v.lu_le)}` : ""}, valeurs sensibles masquées · une modification est un ordre signé, testé avant d'être gardée`
              : "Aucun fichier de configuration déclaré (bloc config_files de kantama.yaml)"}
          </p>
        </div>
      </div>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {v && v.fichiers.length === 0 ? (
        <p className="gc-p">
          Déclarez dans kantama.yaml chaque fichier à suivre : son chemin, et, pour pouvoir le modifier, la commande qui le teste (par exemple{" "}
          <span className="mono">nginx -t</span>) et celle qui le recharge. {v.annonce ? "" : "L'agent de ce projet doit aussi être à jour."}
        </p>
      ) : null}
      {v ? v.fichiers.map((f) => <Panneau key={f.id} f={f} v={v} nom={nom} onOrdre={setOrdre} />) : null}
      {ordre ? (
        <TiroirOrdre
          ordre={ordre}
          onChange={setOrdre}
          onFermer={() => {
            setOrdre(null);
            charger();
          }}
        />
      ) : null}
    </>
  );
}

export default function PageFichiers() {
  return (
    <Suspense>
      <Fichiers />
    </Suspense>
  );
}
