package hote

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

const stat1 = `cpu  100 0 100 700 100 0 0 0 0 0
cpu0 50 0 50 350 50 0 0 0 0 0
cpu1 50 0 50 350 50 0 0 0 0 0
intr 1 2 3
`

// +100 occupé (user+system), +100 inactif (idle), +0 iowait : 50 %.
const stat2 = `cpu  150 0 150 800 100 0 0 0 0 0
cpu0 75 0 75 400 50 0 0 0 0 0
cpu1 75 0 75 400 50 0 0 0 0 0
`

const meminfo = `MemTotal:        4000000 kB
MemFree:          500000 kB
MemAvailable:    1000000 kB
Buffers:          100000 kB
Cached:           900000 kB
SwapTotal:       2000000 kB
SwapFree:        1500000 kB
`

const netdev1 = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 99999 10 0 0 0 0 0 0 99999 10 0 0 0 0 0 0
  eth0: 1000 10 0 0 0 0 0 0 2000 10 0 0 0 0 0 0
vethab12: 5 1 0 0 0 0 0 0 5 1 0 0 0 0 0 0
br-0a1b: 5 1 0 0 0 0 0 0 5 1 0 0 0 0 0 0
docker0: 5 1 0 0 0 0 0 0 5 1 0 0 0 0 0 0
`

const netdev2 = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 199999 10 0 0 0 0 0 0 199999 10 0 0 0 0 0 0
  eth0: 31000 10 0 0 0 0 0 0 5000 10 0 0 0 0 0 0
`

const mounts = `/dev/sda1 / ext4 rw,relatime 0 0
proc /proc proc rw 0 0
tmpfs /run tmpfs rw 0 0
/dev/sda1 /var/lib/docker ext4 rw 0 0
overlay /var/lib/docker/overlay2/abc/merged overlay rw 0 0
/dev/sdb /mnt/HC_Volume_1 ext4 rw 0 0
/dev/sdb /srv/donnees\040partagees ext4 rw 0 0
/dev/sda15 /boot/efi vfat rw 0 0
/dev/loop0 /mnt/outils iso9660 ro,relatime 0 0
/dev/sdc /mnt/image ext4 ro,relatime 0 0
shm /dev/shm tmpfs rw 0 0
cgroup2 /sys/fs/cgroup cgroup2 rw 0 0
`

func TestAnalyses(t *testing.T) {
	cpu, coeurs := AnalyserStat([]byte(stat1))
	if coeurs != 2 || len(cpu) != 10 {
		t.Fatalf("stat : %v %d", cpu, coeurs)
	}
	cpu2, _ := AnalyserStat([]byte(stat2))
	if p, ok := Pourcentage(cpu, cpu2); !ok || p != 50 {
		t.Fatalf("pourcentage %v %v", p, ok)
	}
	if _, ok := Pourcentage(cpu2, cpu); ok {
		t.Fatal("compteurs revenus en arrière : pas de pourcentage")
	}
	m := AnalyserMeminfo([]byte(meminfo))
	if m["MemTotal"] != 4000000*1024 || m["MemAvailable"] != 1000000*1024 {
		t.Fatalf("meminfo %v", m)
	}
	if a, b, c := AnalyserCharge([]byte("0.52 1.10 2.00 3/412 9999\n")); a != 0.52 || b != 1.1 || c != 2 {
		t.Fatalf("charge %v %v %v", a, b, c)
	}
	n := AnalyserNetDev([]byte(netdev1))
	if len(n) != 1 || n["eth0"] != [2]uint64{1000, 2000} {
		t.Fatalf("interfaces : seules les physiques, %v", n)
	}
	d := Debits(n, AnalyserNetDev([]byte(netdev2)), 30)
	if len(d) != 1 || d[0].Recu != 1000 || d[0].Envoye != 100 {
		t.Fatalf("débits %v", d)
	}
	ms := AnalyserMontages([]byte(mounts))
	var points []string
	for _, x := range ms {
		points = append(points, x.Point)
	}
	// /dev/sda1 une seule fois (le point le plus court), /dev/sdb une fois, l'octal décodé ailleurs, rien de virtuel ni en lecture seule.
	if strings.Join(points, ",") != "/,/boot/efi,/mnt/HC_Volume_1" {
		t.Fatalf("montages %v", points)
	}
	if ds := AnalyserMontages([]byte(`/dev/sdc /srv/a\040b ext4 rw 0 0`)); len(ds) != 1 || ds[0].Point != "/srv/a b" {
		t.Fatalf("octal %v", ds)
	}
	// Comme df : 100 Go, 20 libres dont 15 disponibles → 80 utilisés, 80 / (80 + 15) = 84,21 %.
	g := uint64(1 << 30)
	x := Mesurer(Montage{Point: "/", Type: "ext4"}, 100*g, 20*g, 15*g, 1000, 100)
	if x.Utilise != 80*g || x.Pourcent != 84.21 || x.InodesPct != 90 {
		t.Fatalf("mesure %+v", x)
	}
}

func ecrire(t *testing.T, racine, chemin, contenu string) {
	t.Helper()
	p := filepath.Join(racine, chemin)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(contenu), 0o644); err != nil {
		t.Fatal(err)
	}
}

// Un /proc factice sous une racine injectée (agent en conteneur, --hote-racine /host) et un statfs simulé.
func TestReleveRacineInjectee(t *testing.T) {
	racine := t.TempDir()
	ecrire(t, racine, "proc/stat", stat1)
	ecrire(t, racine, "proc/meminfo", meminfo)
	ecrire(t, racine, "proc/loadavg", "0.50 0.40 0.30 1/100 42\n")
	ecrire(t, racine, "proc/uptime", "86400.12 1000.0\n")
	ecrire(t, racine, "proc/net/dev", netdev1)
	ecrire(t, racine, "proc/1/mounts", mounts)
	g := uint64(1 << 30)
	vus := []string{}
	t0 := time.Unix(1_800_000_000, 0)
	maintenant := t0
	l := &Lecteur{Racine: racine, Maintenant: func() time.Time { return maintenant },
		Statfs: func(chemin string) (uint64, uint64, uint64, uint64, uint64, error) {
			vus = append(vus, chemin)
			return 100 * g, 20 * g, 15 * g, 1000, 100, nil
		}}
	r := l.Relever()
	if r.Processeur != nil {
		t.Fatal("premier relevé : pas encore de pourcentage")
	}
	if r.Coeurs != 2 || r.MemPct != 75 || r.SwapPct != 25 || r.Charge1 != .5 || r.Demarre != 86400 || len(r.Disques) != 3 || len(r.Interfaces) != 0 || len(r.Erreurs) != 0 {
		t.Fatalf("relevé %+v", r)
	}
	if vus[0] != filepath.Join(racine, "/") {
		t.Fatalf("statfs doit viser la racine injectée : %v", vus)
	}
	ecrire(t, racine, "proc/stat", stat2)
	ecrire(t, racine, "proc/net/dev", netdev2)
	maintenant = t0.Add(30 * time.Second)
	r = l.Relever()
	if r.Processeur == nil || *r.Processeur != 50 || len(r.Interfaces) != 1 || r.Interfaces[0].Recu != 1000 {
		t.Fatalf("second relevé %+v", r)
	}
	b, _ := json.Marshal(r)
	for _, cle := range []string{`"cpu":50`, `"mem_pct":75`, `"disks":[`, `"mount":"/"`, `"used_pct":84.21`, `"net":[{"iface":"eth0"`} {
		if !strings.Contains(string(b), cle) {
			t.Fatalf("JSON sans %s : %s", cle, b)
		}
	}
}

func TestRacineVide(t *testing.T) {
	r := (&Lecteur{Racine: t.TempDir()}).Relever()
	if r.Indisponible == "" || len(r.Erreurs) < 4 || r.Disques == nil || r.Interfaces == nil {
		t.Fatalf("racine vide : %+v", r)
	}
}

// Sur Linux, le vrai /proc et le vrai statfs : au moins un disque, de la mémoire, des cœurs.
func TestReleveReel(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("relevé réel : Linux seulement")
	}
	l := &Lecteur{}
	l.Relever()
	time.Sleep(200 * time.Millisecond)
	r := l.Relever()
	if r.Coeurs == 0 || r.MemTotal == 0 || len(r.Disques) == 0 || r.Processeur == nil {
		t.Fatalf("relevé réel %+v", r)
	}
}
