#!/bin/sh
# Installe l'agent Kantama depuis @ORIGINE@ (source : console/lib/installer.sh, embarqué par console/outils/installer.mjs).
#
#   curl -fsSL @ORIGINE@/installer.sh | sh                                  # binaire seul (installe ou met à jour)
#   curl -fsSL @ORIGINE@/installer.sh | sudo sh -s -- --code K7Q-4M2-XP9    # TOUT : agent, enrôlement, service
#   curl -fsSL @ORIGINE@/installer.sh | sudo sh -s -- --desinstaller        # retire le service et le binaire
#
# Le binaire est toujours vérifié (empreinte SHA-256 publiée avec la version) avant d'être installé.
# Options (avec --code) :
#   --projet NOM       nom du projet dans kantama.yaml (défaut : nom de la machine)
#   --env NOM          environnement (défaut : production)
#   --central URL      adresse du central (défaut : @ORIGINE@)
#   --manifeste FICHIER  votre kantama.yaml (défaut : proposé d'après vos projets Docker Compose, sinon minimal)
#   --compose-projet NOM projet Docker Compose à décrire quand le serveur en a plusieurs
#   --utilisateur NOM  compte qui fait tourner l'agent (défaut : kantama, créé ; groupe docker)
#   --sans-service     enrôler sans créer le service systemd
#   --reenroler        refaire l'enrôlement d'un serveur déjà rattaché
#   --oui              aucune question (sans terminal) : plusieurs projets Docker Compose sans --compose-projet
#                      donnent le manifeste minimal
# Désinstallation : --desinstaller [--purger : supprime aussi l'identité, l'état et le manifeste].
#
# Windows : téléchargez @ORIGINE@/telecharger/dernier/kantama-windows-amd64.exe et comparez
# « Get-FileHash .\kantama-windows-amd64.exe -Algorithm SHA256 » à @ORIGINE@/telecharger/dernier/SHA256SUMS.
set -eu

ORIGINE="@ORIGINE@"
DEST="${KANTAMA_DEST:-/usr/local/bin/kantama}"
VERSION="${KANTAMA_VERSION:-}"
ETC="${KANTAMA_ETC:-/etc/kantama}"
ETAT="${KANTAMA_ETAT:-/var/lib/kantama-agent}"
UNITE="${KANTAMA_UNITE:-/etc/systemd/system/kantama-agent.service}"
# Essais seulement : 1 = ne jamais appeler systemctl (conteneur sans systemd).
SANS_SYSTEMCTL="${KANTAMA_ESSAI_SANS_SYSTEMCTL:-0}"

CODE=""; PROJET=""; ENVIRONNEMENT="production"; CENTRAL="$ORIGINE"; MANIFESTE_FOURNI=""; UTILISATEUR="kantama"
SANS_SERVICE=0; REENROLER=0; DESINSTALLER=0; PURGER=0; OUI=0; COMPOSE_PROJET=""; PROJET_FOURNI=0

echec() { printf 'kantama : %s\n' "$1" >&2; exit 1; }
info() { printf '%s\n' "$1"; }
valeur() { [ $# -ge 2 ] && [ -n "$2" ] || echec "l'option $1 attend une valeur."; }

while [ $# -gt 0 ]; do
  case "$1" in
    --code) valeur "$@"; CODE="$2"; shift 2 ;;
    --code=*) CODE="${1#*=}"; shift ;;
    --projet) valeur "$@"; PROJET="$2"; PROJET_FOURNI=1; shift 2 ;;
    --projet=*) PROJET="${1#*=}"; PROJET_FOURNI=1; shift ;;
    --compose-projet) valeur "$@"; COMPOSE_PROJET="$2"; shift 2 ;;
    --compose-projet=*) COMPOSE_PROJET="${1#*=}"; shift ;;
    --env) valeur "$@"; ENVIRONNEMENT="$2"; shift 2 ;;
    --env=*) ENVIRONNEMENT="${1#*=}"; shift ;;
    --central) valeur "$@"; CENTRAL="$2"; shift 2 ;;
    --central=*) CENTRAL="${1#*=}"; shift ;;
    --manifeste) valeur "$@"; MANIFESTE_FOURNI="$2"; shift 2 ;;
    --manifeste=*) MANIFESTE_FOURNI="${1#*=}"; shift ;;
    --utilisateur) valeur "$@"; UTILISATEUR="$2"; shift 2 ;;
    --utilisateur=*) UTILISATEUR="${1#*=}"; shift ;;
    --sans-service) SANS_SERVICE=1; shift ;;
    --reenroler) REENROLER=1; shift ;;
    --oui) OUI=1; shift ;;
    --desinstaller) DESINSTALLER=1; shift ;;
    --purger) PURGER=1; shift ;;
    -h | --help) sed -n '2,25p' "$0" 2>/dev/null || true; exit 0 ;;
    *) echec "option inconnue : $1 (voir l'en-tête du script)." ;;
  esac
done

MANIFESTE="$ETC/kantama.yaml"
SERVICE="$(basename "$UNITE" .service)"

etre_root() { [ "$(id -u)" -eq 0 ] || echec "cette opération modifie le système : relancez avec sudo (… | sudo sh -s -- $*)."; }
systemctl_ok() { [ "$SANS_SYSTEMCTL" != 1 ] && command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; }
service_installe() { [ -f "$UNITE" ]; }
enrole() { [ -f "$ETAT/confiance.json" ]; }
en_tant_que() { # commande lancée par le compte de l'agent (jamais root)
  if [ "$(id -un)" = "$UTILISATEUR" ]; then "$@"
  elif command -v runuser >/dev/null 2>&1; then runuser -u "$UTILISATEUR" -- "$@"
  elif command -v sudo >/dev/null 2>&1; then sudo -u "$UTILISATEUR" -- "$@"
  else su -s /bin/sh "$UTILISATEUR" -c "$(printf '%s ' "$@")"; fi
}

# ── Désinstallation ─────────────────────────────────────────────────────────────────────────────────────────
if [ "$DESINSTALLER" = 1 ]; then
  etre_root "--desinstaller"
  if service_installe; then
    if systemctl_ok; then systemctl disable --now "$SERVICE" >/dev/null 2>&1 || true; fi
    rm -f "$UNITE"
    if systemctl_ok; then systemctl daemon-reload; fi
    info "Service $SERVICE arrêté et retiré."
  fi
  rm -f "$DEST" && info "Binaire retiré : $DEST"
  if [ "$PURGER" = 1 ]; then
    info "ATTENTION : --purger supprime l'identité de l'agent ($ETAT) et le manifeste ($ETC). Pour rattacher à nouveau"
    info "ce serveur, il faudra un nouveau code et une nouvelle approbation dans la console."
    rm -rf "$ETAT" "$ETC"
    info "Identité, état et manifeste supprimés."
  else
    info "Conservés : identité et état ($ETAT), manifeste ($ETC). --purger les supprime aussi."
  fi
  exit 0
fi

# ── Binaire (toujours vérifié) ──────────────────────────────────────────────────────────────────────────────
telecharger() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then wget -q -O "$2" "$1"
  else echec "curl ou wget est nécessaire."; fi
}

case "$(uname -s)" in
  Linux) ;;
  *) echec "ce script installe l'agent sur Linux. Windows : voir l'en-tête de ce script (téléchargement + Get-FileHash)." ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) ARCH=amd64 ;;
  aarch64 | arm64) ARCH=arm64 ;;
  *) echec "architecture $(uname -m) non prise en charge (amd64 et arm64 seulement)." ;;
esac
FICHIER="kantama-linux-$ARCH"

# Avec --code, ou un service déjà installé (mise à jour), tout se fait en root : on le vérifie AVANT de télécharger.
if [ -n "$CODE" ] || service_installe; then etre_root "${CODE:+--code $CODE}"; fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
trap 'rm -rf "$TMP"; printf "\nkantama : interrompu. Aucun service n a été créé ; relancez la même commande pour reprendre.\n" >&2; exit 130' INT TERM

if [ -z "$VERSION" ]; then
  telecharger "$ORIGINE/telecharger/dernier.json" "$TMP/dernier.json" || echec "aucune version publiée sur $ORIGINE."
  VERSION="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([0-9][0-9.]*\)".*/\1/p' "$TMP/dernier.json" | head -n 1)"
fi
printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || echec "version invalide : « $VERSION »."

info "Agent Kantama $VERSION ($FICHIER)…"
telecharger "$ORIGINE/telecharger/$VERSION/$FICHIER" "$TMP/kantama" || echec "téléchargement impossible de la version $VERSION."
telecharger "$ORIGINE/telecharger/$VERSION/SHA256SUMS" "$TMP/SHA256SUMS" || echec "empreintes introuvables pour la version $VERSION."

ATTENDU="$(awk -v f="$FICHIER" '$2 == f || $2 == "*" f { print $1 }' "$TMP/SHA256SUMS")"
[ -n "$ATTENDU" ] || echec "aucune empreinte pour $FICHIER dans SHA256SUMS."
if command -v sha256sum >/dev/null 2>&1; then OBTENU="$(sha256sum "$TMP/kantama" | cut -d ' ' -f 1)"
elif command -v shasum >/dev/null 2>&1; then OBTENU="$(shasum -a 256 "$TMP/kantama" | cut -d ' ' -f 1)"
else echec "sha256sum ou shasum est nécessaire pour vérifier l'empreinte."; fi
[ "$OBTENU" = "$ATTENDU" ] || echec "empreinte différente (attendue $ATTENDU, obtenue $OBTENU) : installation annulée."
info "Empreinte vérifiée : $OBTENU"

chmod 755 "$TMP/kantama"
DOSSIER="$(dirname "$DEST")"
if [ -w "$DOSSIER" ]; then mv "$TMP/kantama" "$DEST"
elif command -v sudo >/dev/null 2>&1; then sudo install -m 755 "$TMP/kantama" "$DEST"
else echec "écriture impossible dans $DOSSIER (relancez en root)."; fi
info "Installé : $DEST ($("$DEST" agent version))"

# ── Sans --code : binaire seul, ou mise à jour d'un serveur déjà rattaché ──────────────────────────────────────
if [ -z "$CODE" ]; then
  if service_installe; then
    if systemctl_ok; then systemctl restart "$SERVICE" && info "Service $SERVICE redémarré avec la version $VERSION."; fi
    info "Identité, état et manifeste conservés."
  else
    info ""
    info "Ensuite, rattachez ce serveur en une commande, avec le code affiché dans la console (Agents › Ajouter un serveur) :"
    info "  curl -fsSL $ORIGINE/installer.sh | sudo sh -s -- --code <CODE>"
  fi
  exit 0
fi

# ── Avec --code : utilisateur, dossiers, enrôlement, service ─────────────────────────────────────────────────
# Découverte (lecture seule, par le compte de l'agent) : kantama.yaml proposé d'après les projets Docker Compose,
# validé par l'agent avant d'être écrit. Plusieurs projets : --compose-projet, ou la question posée au terminal.
DECOUVERT=0
decouvrir() {
  command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 || return 0
  set -- "$DEST" agent decouvrir --env "$ENVIRONNEMENT"
  [ "$PROJET_FOURNI" != 1 ] || set -- "$@" --projet "$PROJET"
  [ -z "$COMPOSE_PROJET" ] || set -- "$@" --compose-projet "$COMPOSE_PROJET"
  info ""
  info "Découverte : lecture de vos projets Docker Compose (rien n'est modifié)."
  if [ "$OUI" != 1 ] && [ -z "$COMPOSE_PROJET" ] && (: </dev/tty) 2>/dev/null; then
    en_tant_que "$@" </dev/tty >"$TMP/decouvert.yaml" || { DECOUVERTE_ECHEC=1; }
  else
    en_tant_que "$@" </dev/null >"$TMP/decouvert.yaml" || { DECOUVERTE_ECHEC=1; }
  fi
  if [ "${DECOUVERTE_ECHEC:-0}" = 1 ] || [ ! -s "$TMP/decouvert.yaml" ]; then
    info "Pas de manifeste proposé (raison ci-dessus) : manifeste minimal à la place. Plus tard, sur ce serveur :"
    info "  sudo kantama agent decouvrir --compose-projet NOM --ecrire $MANIFESTE"
    return 0
  fi
  install -m 0640 -o root -g "$GROUPE" "$TMP/decouvert.yaml" "$MANIFESTE"
  DECOUVERT=1
  PROJET="$(sed -n 's/^  name: //p' "$MANIFESTE" | head -n 1)"
  info "Manifeste proposé écrit : $MANIFESTE (relisez-le ; la console montre aussi ce que l'agent voit)."
}

if [ "$SANS_SERVICE" != 1 ] && ! systemctl_ok; then
  echec "systemd est introuvable : ajoutez --sans-service, puis lancez « kantama agent connecter » avec votre propre superviseur."
fi
command -v docker >/dev/null 2>&1 || info "Attention : Docker est introuvable. L'agent pilote les services Docker Compose ; installez Docker avant d'en déclarer."

if [ -z "$PROJET" ]; then
  PROJET="$(hostname 2>/dev/null | tr 'A-Z' 'a-z' | tr -c 'a-z0-9-\n' '-' | sed 's/^-*//; s/-*$//' | cut -c1-63)"
  [ "${#PROJET}" -ge 2 ] || PROJET="serveur"
fi
printf '%s' "$PROJET" | grep -Eq '^[a-z0-9][a-z0-9-]{1,62}$' || echec "--projet « $PROJET » : minuscules, chiffres et tirets (2 à 63)."
printf '%s' "$ENVIRONNEMENT" | grep -Eq '^[a-z][a-z0-9-]{0,31}$' || echec "--env « $ENVIRONNEMENT » : minuscules, chiffres et tirets."

if ! id "$UTILISATEUR" >/dev/null 2>&1; then
  [ "$UTILISATEUR" = kantama ] || echec "l'utilisateur « $UTILISATEUR » n'existe pas."
  if command -v useradd >/dev/null 2>&1; then useradd --system --home-dir "$ETAT" --no-create-home --shell /usr/sbin/nologin kantama
  else adduser -S -D -H -h "$ETAT" -s /sbin/nologin kantama; fi
  info "Utilisateur système créé : kantama (sans shell)."
fi
if getent group docker >/dev/null 2>&1 && ! id -nG "$UTILISATEUR" | tr ' ' '\n' | grep -qx docker; then
  if command -v usermod >/dev/null 2>&1; then usermod -aG docker "$UTILISATEUR"; else addgroup "$UTILISATEUR" docker; fi
  info "« $UTILISATEUR » ajouté au groupe docker (pilotage des services Docker Compose)."
fi
GROUPE="$(id -gn "$UTILISATEUR")"

install -d -m 0750 -o root -g "$GROUPE" "$ETC"
install -d -m 0700 -o "$UTILISATEUR" -g "$GROUPE" "$ETAT"
if [ -n "$MANIFESTE_FOURNI" ]; then
  [ -f "$MANIFESTE_FOURNI" ] || echec "--manifeste : fichier introuvable ($MANIFESTE_FOURNI)."
  install -m 0640 -o root -g "$GROUPE" "$MANIFESTE_FOURNI" "$MANIFESTE"
  info "Manifeste installé : $MANIFESTE"
elif [ ! -f "$MANIFESTE" ]; then
  decouvrir
fi
if [ -z "$MANIFESTE_FOURNI" ] && [ ! -f "$MANIFESTE" ]; then
  cat > "$TMP/kantama.yaml" <<EOF
# kantama.yaml de $PROJET : manifeste minimal créé par l'installation. Il ne déclare encore aucun service :
# l'agent se connecte, puis vous complétez ce fichier (services, actions, sauvegardes) — voir la documentation.
version: 1
project:
  name: $PROJET
environments: [$ENVIRONNEMENT]
EOF
  install -m 0640 -o root -g "$GROUPE" "$TMP/kantama.yaml" "$MANIFESTE"
  info "Manifeste minimal créé : $MANIFESTE (projet $PROJET, environnement $ENVIRONNEMENT)."
elif [ -z "$MANIFESTE_FOURNI" ] && [ "$DECOUVERT" != 1 ]; then
  info "Manifeste existant conservé : $MANIFESTE"
fi
"$DEST" agent manifeste "$MANIFESTE" >/dev/null || echec "le manifeste $MANIFESTE est invalide : corrigez-le puis relancez."

[ -f "$ETAT/identite.pem" ] || en_tant_que "$DEST" agent init --dossier "$ETAT" >/dev/null  # jamais écrasée
if enrole && [ "$REENROLER" != 1 ]; then
  info "Ce serveur est déjà rattaché (identité dans $ETAT) : enrôlement non refait. --reenroler pour le refaire."
else
  info ""
  info "Enrôlement : comparez l'empreinte ci-dessous avec celle de la console, puis approuvez avec votre passkey."
  en_tant_que "$DEST" agent enroler --central "$CENTRAL" --code "$CODE" --dossier "$ETAT" --manifeste "$MANIFESTE" \
    || echec "enrôlement interrompu ou refusé : aucun service n'a été créé. Relancez avec un nouveau code."
fi

if [ "$SANS_SERVICE" = 1 ]; then
  info ""
  info "Rattaché. Sans service : lancez vous-même, en tant que $UTILISATEUR :"
  info "  $DEST agent connecter --central $CENTRAL --manifeste $MANIFESTE --dossier $ETAT"
  exit 0
fi

# Durcissement : pas d'élévation de privilèges, /tmp privé, /usr /boot /etc en lecture seule. Le reste du disque
# reste écrivable par le compte de l'agent : il déploie dans les dossiers de vos projets, réécrit des fichiers de
# configuration et des interrupteurs déclarés (souvent sous /opt, /srv ou /home), d'où ni ProtectSystem=strict ni
# ProtectHome. Ses propres droits d'écriture restent ceux du compte « $UTILISATEUR ».
cat > "$TMP/unite" <<EOF
[Unit]
Description=Agent Kantama (projet $PROJET)
Documentation=$ORIGINE/documentation
After=network-online.target docker.service
Wants=network-online.target

[Service]
User=$UTILISATEUR
Group=$GROUPE
ExecStart=$DEST agent connecter --central $CENTRAL --manifeste $MANIFESTE --dossier $ETAT
Restart=always
RestartSec=10
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true

[Install]
WantedBy=multi-user.target
EOF
install -m 0644 "$TMP/unite" "$UNITE"
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null 2>&1
systemctl restart "$SERVICE"
sleep 5
if systemctl is-active --quiet "$SERVICE"; then
  info ""
  info "C'est fait : le service $SERVICE tourne ; il se connecte au central et redémarrera avec le serveur."
  info "Dans la console, l'agent passe « En ligne » dans quelques secondes."
else
  info ""
  info "Le service $SERVICE ne tourne pas encore : voir ci-dessous."
fi
info "  État :     systemctl status $SERVICE"
info "  Journaux : journalctl -u $SERVICE -f"
info "  Manifeste : $MANIFESTE (complétez-le, puis acceptez la dérive dans la console)"
