// Package hote relève les ressources du SERVEUR (lot N1, docs/protocole-central-agent.md §53) : processeur,
// mémoire et échange, charge, disques par point de montage (taille, libre, inodes) et débit réseau. Tout est lu
// dans /proc et par statfs, avec la seule bibliothèque standard : aucune commande lancée, aucune dépendance. Le
// relevé part dans le message « metrics » (non signé, informatif) : des nombres, des noms de points de montage et
// d'interfaces, rien de sensible.
package hote

import (
	"bufio"
	"bytes"
	"errors"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Disque : un système de fichiers monté (un par périphérique).
type Disque struct {
	Point       string  `json:"mount"`
	Type        string  `json:"fs"`
	Total       uint64  `json:"total"`
	Libre       uint64  `json:"free"`  // libre pour root
	Disponible  uint64  `json:"avail"` // libre pour un utilisateur (ce que df appelle « Avail »)
	Utilise     uint64  `json:"used"`
	Pourcent    float64 `json:"used_pct"` // utilisé / (utilisé + disponible), comme df
	Inodes      uint64  `json:"inodes"`
	InodesLibre uint64  `json:"inodes_free"`
	InodesPct   float64 `json:"inodes_pct"`
}

// Interface : débit d'une interface réseau depuis le relevé précédent (octets par seconde).
type Interface struct {
	Nom    string  `json:"iface"`
	Recu   float64 `json:"rx"`
	Envoye float64 `json:"tx"`
}

// Releve : le champ « host » du message metrics.
type Releve struct {
	Processeur   *float64    `json:"cpu"` // %, null au premier relevé (il faut deux lectures de /proc/stat)
	Coeurs       int         `json:"cores"`
	MemTotal     uint64      `json:"mem_total"`
	MemDispo     uint64      `json:"mem_available"`
	MemPct       float64     `json:"mem_pct"`
	SwapTotal    uint64      `json:"swap_total"`
	SwapLibre    uint64      `json:"swap_free"`
	SwapPct      float64     `json:"swap_pct"`
	Charge1      float64     `json:"load1"`
	Charge5      float64     `json:"load5"`
	Charge15     float64     `json:"load15"`
	Demarre      int64       `json:"uptime"` // secondes depuis le démarrage du serveur
	Disques      []Disque    `json:"disks"`
	Interfaces   []Interface `json:"net"`
	Erreurs      []string    `json:"errors,omitempty"` // ce qui n'a pas pu être lu (le reste part quand même)
	Indisponible string      `json:"unavailable,omitempty"`
}

// StatFS : taille d'un système de fichiers (statfs ; remplacé dans les essais).
type StatFS func(chemin string) (total, libre, dispo, inodes, inodesLibres uint64, err error)

// Lecteur garde les compteurs du relevé précédent (processeur, réseau) pour en tirer des taux.
type Lecteur struct {
	Racine     string // "/" sur l'hôte ; "/host" pour un agent en conteneur qui monte / en lecture seule
	Statfs     StatFS // nil : statfs du système (Linux)
	Maintenant func() time.Time

	cpuPrec  []uint64
	netPrec  map[string][2]uint64
	instPrec time.Time
}

// Systèmes de fichiers sans intérêt pour « le disque est-il plein » : virtuels, mémoire, couches de conteneurs.
var fsIgnores = map[string]bool{
	"tmpfs": true, "devtmpfs": true, "devpts": true, "proc": true, "sysfs": true, "cgroup": true, "cgroup2": true,
	"overlay": true, "aufs": true, "squashfs": true, "nsfs": true, "mqueue": true, "debugfs": true, "tracefs": true,
	"securityfs": true, "pstore": true, "bpf": true, "configfs": true, "fusectl": true, "hugetlbfs": true,
	"autofs": true, "binfmt_misc": true, "rpc_pipefs": true, "ramfs": true, "efivarfs": true, "fuse.lxcfs": true,
	"nfsd": true, "selinuxfs": true, "iso9660": true, "rootfs": true, "shm": true,
}

// Points de montage ignorés : couches et volumes internes de Docker, montages d'exécution.
var prefixesIgnores = []string{"/proc", "/sys", "/dev", "/run", "/snap", "/var/lib/docker/", "/var/lib/containerd/", "/var/lib/kubelet/"}

const (
	MaxDisques    = 16
	MaxInterfaces = 8
)

func (l *Lecteur) maintenant() time.Time {
	if l.Maintenant != nil {
		return l.Maintenant()
	}
	return time.Now()
}

func (l *Lecteur) chemin(p string) string {
	r := l.Racine
	if r == "" {
		r = "/"
	}
	return filepath.Join(r, p)
}

func (l *Lecteur) lire(p string) ([]byte, error) { return os.ReadFile(l.chemin(p)) }

func arrondi(v float64, d int) float64 {
	f := math.Pow(10, float64(d))
	return math.Round(v*f) / f
}

// Relever lit tout ce qui est lisible ; une partie illisible est nommée dans Erreurs, le reste part quand même.
func (l *Lecteur) Relever() Releve {
	r := Releve{Disques: []Disque{}, Interfaces: []Interface{}}
	t := l.maintenant()
	ecart := t.Sub(l.instPrec).Seconds()

	if b, err := l.lire("proc/stat"); err == nil {
		cpu, coeurs := AnalyserStat(b)
		r.Coeurs = coeurs
		if cpu != nil {
			if pct, ok := Pourcentage(l.cpuPrec, cpu); ok {
				r.Processeur = &pct
			}
			l.cpuPrec = cpu
		}
	} else {
		r.Erreurs = append(r.Erreurs, "proc/stat illisible")
	}
	if b, err := l.lire("proc/meminfo"); err == nil {
		m := AnalyserMeminfo(b)
		r.MemTotal, r.MemDispo, r.SwapTotal, r.SwapLibre = m["MemTotal"], m["MemAvailable"], m["SwapTotal"], m["SwapFree"]
		if r.MemDispo == 0 && m["MemAvailable"] == 0 { // noyau ancien sans MemAvailable
			r.MemDispo = m["MemFree"] + m["Buffers"] + m["Cached"]
		}
		if r.MemTotal > 0 && r.MemDispo <= r.MemTotal {
			r.MemPct = arrondi(float64(r.MemTotal-r.MemDispo)/float64(r.MemTotal)*100, 2)
		}
		if r.SwapTotal > 0 && r.SwapLibre <= r.SwapTotal {
			r.SwapPct = arrondi(float64(r.SwapTotal-r.SwapLibre)/float64(r.SwapTotal)*100, 2)
		}
	} else {
		r.Erreurs = append(r.Erreurs, "proc/meminfo illisible")
	}
	if b, err := l.lire("proc/loadavg"); err == nil {
		r.Charge1, r.Charge5, r.Charge15 = AnalyserCharge(b)
	} else {
		r.Erreurs = append(r.Erreurs, "proc/loadavg illisible")
	}
	if b, err := l.lire("proc/uptime"); err == nil {
		if f := strings.Fields(string(b)); len(f) > 0 {
			if v, err := strconv.ParseFloat(f[0], 64); err == nil {
				r.Demarre = int64(v)
			}
		}
	}
	if b, err := l.lire("proc/net/dev"); err == nil {
		cpt := AnalyserNetDev(b)
		if l.netPrec != nil && ecart > 0 {
			r.Interfaces = Debits(l.netPrec, cpt, ecart)
		}
		l.netPrec = cpt
	} else {
		r.Erreurs = append(r.Erreurs, "proc/net/dev illisible")
	}
	// Agent en conteneur : /proc/self/mounts serait celui du conteneur ; celui du processus 1 de l'hôte décrit l'hôte.
	montages := "proc/self/mounts"
	if l.Racine != "" && l.Racine != "/" {
		montages = "proc/1/mounts"
	}
	if b, err := l.lire(montages); err == nil {
		statfs := l.Statfs
		if statfs == nil {
			statfs = statfsSysteme
		}
		for _, m := range AnalyserMontages(b) {
			total, libre, dispo, inodes, inodesLibres, err := statfs(l.chemin(m.Point))
			if err != nil {
				if !errors.Is(err, errNonPrisEnCharge) {
					r.Erreurs = append(r.Erreurs, "statfs "+m.Point+" impossible")
				} else if len(r.Erreurs) == 0 || r.Erreurs[len(r.Erreurs)-1] != "statfs non pris en charge sur ce système" {
					r.Erreurs = append(r.Erreurs, "statfs non pris en charge sur ce système")
				}
				continue
			}
			if total == 0 {
				continue
			}
			r.Disques = append(r.Disques, Mesurer(m, total, libre, dispo, inodes, inodesLibres))
		}
	} else {
		r.Erreurs = append(r.Erreurs, montages+" illisible")
	}
	if r.MemTotal == 0 && len(r.Disques) == 0 && r.Coeurs == 0 {
		r.Indisponible = "ressources de l'hôte illisibles (/proc absent : agent hors de Linux ?)"
	}
	l.instPrec = t
	return r
}

// AnalyserStat : la ligne « cpu » agrégée (compteurs en jiffies) et le nombre de lignes « cpuN ».
func AnalyserStat(b []byte) ([]uint64, int) {
	var cpu []uint64
	coeurs := 0
	sc := bufio.NewScanner(bytes.NewReader(b))
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) == 0 || !strings.HasPrefix(f[0], "cpu") {
			continue
		}
		if f[0] != "cpu" {
			coeurs++
			continue
		}
		for _, x := range f[1:] {
			v, err := strconv.ParseUint(x, 10, 64)
			if err != nil {
				return nil, 0
			}
			cpu = append(cpu, v)
		}
	}
	if len(cpu) < 4 {
		return nil, coeurs
	}
	return cpu, coeurs
}

// Pourcentage du temps occupé entre deux lectures (inactif = idle + iowait ; guest est déjà compté dans user).
func Pourcentage(avant, apres []uint64) (float64, bool) {
	if len(avant) < 4 || len(apres) < 4 || len(avant) != len(apres) {
		return 0, false
	}
	somme := func(v []uint64) (total, inactif uint64) {
		for i, x := range v {
			if i >= 8 { // guest, guest_nice : déjà dans user et nice
				break
			}
			total += x
		}
		inactif = v[3]
		if len(v) > 4 {
			inactif += v[4]
		}
		return
	}
	t0, i0 := somme(avant)
	t1, i1 := somme(apres)
	if t1 <= t0 || i1 < i0 {
		return 0, false
	}
	dt, di := float64(t1-t0), float64(i1-i0)
	pct := (dt - di) / dt * 100
	if pct < 0 {
		pct = 0
	}
	return arrondi(pct, 2), true
}

// AnalyserMeminfo : valeurs en octets (le fichier les donne en kB = Kio).
func AnalyserMeminfo(b []byte) map[string]uint64 {
	m := map[string]uint64{}
	sc := bufio.NewScanner(bytes.NewReader(b))
	for sc.Scan() {
		cle, reste, ok := strings.Cut(sc.Text(), ":")
		if !ok {
			continue
		}
		f := strings.Fields(reste)
		if len(f) == 0 {
			continue
		}
		v, err := strconv.ParseUint(f[0], 10, 64)
		if err != nil {
			continue
		}
		if len(f) > 1 && strings.EqualFold(f[1], "kB") {
			v *= 1024
		}
		m[strings.TrimSpace(cle)] = v
	}
	return m
}

// AnalyserCharge : les trois moyennes de charge.
func AnalyserCharge(b []byte) (float64, float64, float64) {
	f := strings.Fields(string(b))
	if len(f) < 3 {
		return 0, 0, 0
	}
	v := [3]float64{}
	for i := 0; i < 3; i++ {
		v[i], _ = strconv.ParseFloat(f[i], 64)
	}
	return v[0], v[1], v[2]
}

// InterfaceIgnoree : boucle locale et interfaces virtuelles des conteneurs.
func InterfaceIgnoree(nom string) bool {
	if nom == "lo" {
		return true
	}
	for _, p := range []string{"veth", "br-", "docker", "virbr", "cni", "flannel", "cali", "vxlan", "tunl", "kube"} {
		if strings.HasPrefix(nom, p) {
			return true
		}
	}
	return false
}

// AnalyserNetDev : octets reçus et envoyés par interface (compteurs cumulés).
func AnalyserNetDev(b []byte) map[string][2]uint64 {
	m := map[string][2]uint64{}
	sc := bufio.NewScanner(bytes.NewReader(b))
	for sc.Scan() {
		nom, reste, ok := strings.Cut(sc.Text(), ":")
		if !ok {
			continue
		}
		nom = strings.TrimSpace(nom)
		f := strings.Fields(reste)
		if len(f) < 9 || InterfaceIgnoree(nom) {
			continue
		}
		rx, e1 := strconv.ParseUint(f[0], 10, 64)
		tx, e2 := strconv.ParseUint(f[8], 10, 64)
		if e1 != nil || e2 != nil {
			continue
		}
		m[nom] = [2]uint64{rx, tx}
	}
	return m
}

// Debits : octets par seconde entre deux lectures ; un compteur revenu en arrière (redémarrage de l'interface) est sauté.
func Debits(avant, apres map[string][2]uint64, secondes float64) []Interface {
	liste := []Interface{}
	for nom, b := range apres {
		a, ok := avant[nom]
		if !ok || b[0] < a[0] || b[1] < a[1] {
			continue
		}
		liste = append(liste, Interface{Nom: nom, Recu: arrondi(float64(b[0]-a[0])/secondes, 1), Envoye: arrondi(float64(b[1]-a[1])/secondes, 1)})
	}
	sort.Slice(liste, func(i, j int) bool { return liste[i].Nom < liste[j].Nom })
	if len(liste) > MaxInterfaces {
		liste = liste[:MaxInterfaces]
	}
	return liste
}

// Montage : une ligne de /proc/…/mounts retenue.
type Montage struct{ Peripherique, Point, Type string }

// decoderOctal : /proc/mounts écrit l'espace « \040 », la tabulation « \011 »…
func decoderOctal(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+3 < len(s) {
			if v, err := strconv.ParseUint(s[i+1:i+4], 8, 8); err == nil {
				b.WriteByte(byte(v))
				i += 3
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

// AnalyserMontages : systèmes de fichiers réels, un par périphérique (le premier point de montage, le plus court
// à égalité), sans les couches de conteneurs ; 16 au plus, triés par point de montage.
func AnalyserMontages(b []byte) []Montage {
	parPeriph := map[string]Montage{}
	sc := bufio.NewScanner(bytes.NewReader(b))
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) < 3 {
			continue
		}
		m := Montage{Peripherique: decoderOctal(f[0]), Point: decoderOctal(f[1]), Type: f[2]}
		if fsIgnores[m.Type] || !strings.HasPrefix(m.Point, "/") || lectureSeule(f) {
			continue
		}
		// « /run » : le point et tout ce qui est dessous ; « /var/lib/docker/ » : dessous seulement (le disque de
		// Docker lui-même, souvent un volume à part, est justement celui qu'il faut surveiller).
		ignore := false
		for _, p := range prefixesIgnores {
			if strings.HasSuffix(p, "/") {
				ignore = strings.HasPrefix(m.Point, p)
			} else {
				ignore = m.Point == p || strings.HasPrefix(m.Point, p+"/")
			}
			if ignore {
				break
			}
		}
		if ignore {
			continue
		}
		cle := m.Peripherique
		if !strings.HasPrefix(cle, "/") { // « none », « rootfs » : pas un périphérique, on garde chaque point
			cle = m.Point
		}
		if prec, ok := parPeriph[cle]; !ok || len(m.Point) < len(prec.Point) {
			parPeriph[cle] = m
		}
	}
	liste := make([]Montage, 0, len(parPeriph))
	for _, m := range parPeriph {
		liste = append(liste, m)
	}
	sort.Slice(liste, func(i, j int) bool { return liste[i].Point < liste[j].Point })
	if len(liste) > MaxDisques {
		liste = liste[:MaxDisques]
	}
	return liste
}

// lectureSeule : option « ro » du montage. Un système de fichiers en lecture seule (image, pilote, CD) ne peut pas se remplir
// davantage : le relever, souvent à 100 %, ne ferait que des fausses alertes.
func lectureSeule(f []string) bool {
	if len(f) < 4 {
		return false
	}
	for _, o := range strings.Split(f[3], ",") {
		if o == "ro" {
			return true
		}
	}
	return false
}

// Mesurer : pourcentages comme df (utilisé ÷ (utilisé + disponible) : la réserve de root ne compte pas comme libre).
func Mesurer(m Montage, total, libre, dispo, inodes, inodesLibres uint64) Disque {
	d := Disque{Point: m.Point, Type: m.Type, Total: total, Libre: libre, Disponible: dispo, Inodes: inodes, InodesLibre: inodesLibres}
	if libre <= total {
		d.Utilise = total - libre
	}
	if d.Utilise+dispo > 0 {
		d.Pourcent = arrondi(float64(d.Utilise)/float64(d.Utilise+dispo)*100, 2)
	}
	if inodes > 0 && inodesLibres <= inodes {
		d.InodesPct = arrondi(float64(inodes-inodesLibres)/float64(inodes)*100, 2)
	}
	return d
}

var errNonPrisEnCharge = errors.New("statfs non pris en charge")
