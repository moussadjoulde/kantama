package securite

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var maintenant = time.Date(2026, 11, 18, 15, 0, 0, 0, time.UTC)

// racine : un faux système de fichiers d'hôte (comme --hote-racine /host).
func racine(t *testing.T, fichiers map[string]string) *Lecteur {
	t.Helper()
	r := t.TempDir()
	for p, c := range fichiers {
		f := filepath.Join(r, filepath.FromSlash(p))
		if err := os.MkdirAll(filepath.Dir(f), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(f, []byte(c), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return &Lecteur{Racine: r, Maintenant: func() time.Time { return maintenant }, Fuseau: time.UTC}
}

const authLogISO = `2026-11-18T09:12:01.123456+00:00 cas sshd[1201]: Accepted publickey for deploy from 203.0.113.45 port 51234 ssh2: ED25519 SHA256:abc
2026-11-18T10:00:00.000000+00:00 cas sshd[1300]: Invalid user admin from 198.51.100.7 port 40000
2026-11-18T10:00:01.000000+00:00 cas sshd[1300]: Failed password for invalid user admin from 198.51.100.7 port 40000 ssh2
2026-11-18T10:00:05.000000+00:00 cas sshd[1301]: Failed password for root from 198.51.100.8 port 40001 ssh2
2026-11-18T11:30:00.000000+00:00 cas sshd[1400]: Accepted password for root from 2001:db8:abcd:12::1 port 2222 ssh2
2026-11-18T11:31:00.000000+00:00 cas CRON[1500]: pam_unix(cron:session): session opened for user root
`

const authLogSyslog = `Nov 18 08:00:00 cas sshd[900]: Accepted publickey for ubuntu from 192.0.2.10 port 50000 ssh2
Nov  8 08:00:00 cas sshd[901]: Failed publickey for ubuntu from 192.0.2.99 port 50001 ssh2
`

func TestUbuntuComplet(t *testing.T) {
	l := racine(t, map[string]string{
		"/var/lib/update-notifier/updates-available": "\n14 updates can be applied immediately.\n7 of these updates are standard security updates.\nTo see these additional updates run: apt list --upgradable\n",
		"/var/lib/apt/periodic/update-success-stamp": "",
		"/run/reboot-required":                       "*** System restart required ***\n",
		"/run/reboot-required.pkgs":                  "linux-image-6.8.0-49-generic\nlinux-base\nlinux-base\n../../etc/passwd\n",
		"/var/log/auth.log":                          authLogISO,
		"/etc/ssh/sshd_config":                       "Include /etc/ssh/sshd_config.d/*.conf\nPermitRootLogin yes\n# PasswordAuthentication no\nMatch User sauvegarde\n  PasswordAuthentication yes\n",
		"/etc/ssh/sshd_config.d/50-cloud-init.conf":  "PasswordAuthentication no\n",
		"/etc/ufw/ufw.conf":                          "# /etc/ufw/ufw.conf\nENABLED=yes\nLOGLEVEL=low\n",
		"/etc/ufw/user.rules":                        "### tuple ### allow tcp 22 0.0.0.0/0 any 203.0.113.0/24 in\n-A ufw-user-input -p tcp --dport 22 -s 203.0.113.0/24 -j ACCEPT\n### tuple ### allow tcp 443 0.0.0.0/0 any 0.0.0.0/0 in\n",
		"/etc/ufw/user6.rules":                       "### tuple ### allow tcp 443 ::/0 any ::/0 in\n",
	})
	r := l.Lire()
	if !r.Updates.Known || r.Updates.Pending != 14 || r.Updates.Security != 7 || r.Updates.ListsUpdatedAt == 0 {
		t.Fatalf("mises à jour : %+v", r.Updates)
	}
	if !r.Reboot.Known || !r.Reboot.Required || strings.Join(r.Reboot.Packages, ",") != "linux-image-6.8.0-49-generic,linux-base" {
		t.Fatalf("redémarrage : %+v", r.Reboot)
	}
	s := r.SSH
	if !s.LogKnown || s.AcceptedCount != 2 || s.Failed != 2 || s.FailedSources != 1 || s.WindowFrom != time.Date(2026, 11, 18, 9, 12, 1, 0, time.UTC).Unix() {
		t.Fatalf("journal : %+v", s)
	}
	if a := s.Accepted[0]; a.User != "root" || a.Method != "password" || a.From != "2001:db8:abcd::/48" {
		t.Fatalf("plus récente d'abord, adresse IPv6 tronquée : %+v", a)
	}
	if a := s.Accepted[1]; a.User != "deploy" || a.From != "203.0.113.0/24" || a.At != time.Date(2026, 11, 18, 9, 12, 1, 0, time.UTC).Unix() {
		t.Fatalf("adresse IPv4 tronquée : %+v", a)
	}
	// Include d'abord (première valeur gagne), Match non lu.
	if !s.ConfigKnown || s.PermitRootLogin != "yes" || s.PasswordAuth != "no" || s.KbdInteractive != "yes" {
		t.Fatalf("sshd_config : %+v", s)
	}
	if !r.Firewall.Known || !r.Firewall.Enabled || len(r.Firewall.Rules) != 3 || r.Firewall.Rules[0].From != "restreint" || r.Firewall.Rules[1].From != "partout" || !r.Firewall.Rules[2].IPv6 {
		t.Fatalf("ufw : %+v", r.Firewall)
	}
	brut, _ := json.Marshal(r)
	for _, interdit := range []string{"203.0.113.45", "198.51.100", "2001:db8:abcd:12::1", "SHA256:abc", "admin"} {
		if strings.Contains(string(brut), interdit) {
			t.Fatalf("%q ne doit jamais partir : %s", interdit, brut)
		}
	}
}

func TestDebianSansUpdateNotifier(t *testing.T) {
	l := racine(t, map[string]string{
		"/run/.vide":           "",
		"/var/log/auth.log":    authLogSyslog,
		"/etc/ssh/sshd_config": "PasswordAuthentication no\n",
		"/etc/ufw/ufw.conf":    "ENABLED=no\n",
	})
	r := l.Lire()
	if r.Updates.Known || !strings.Contains(r.Updates.Reason, "absent") {
		t.Fatalf("sans update-notifier, rien n'est supposé : %+v", r.Updates)
	}
	if !r.Reboot.Known || r.Reboot.Required {
		t.Fatalf("pas de redémarrage requis : %+v", r.Reboot)
	}
	s := r.SSH
	if s.AcceptedCount != 1 || s.Failed != 1 || s.Accepted[0].At != time.Date(2026, 11, 18, 8, 0, 0, 0, time.UTC).Unix() || s.WindowFrom != s.Accepted[0].At {
		t.Fatalf("journal syslog : %+v", s)
	}
	if s.PermitRootLogin != "prohibit-password" || strings.Join(s.Defaults, ",") != "permitrootlogin,kbdinteractiveauthentication" {
		t.Fatalf("valeurs par défaut d'OpenSSH : %+v", s)
	}
	if !r.Firewall.Known || r.Firewall.Enabled {
		t.Fatalf("ufw inactif : %+v", r.Firewall)
	}
}

func TestRienDeLisible(t *testing.T) {
	l := racine(t, map[string]string{"/rien": ""})
	r := l.Lire()
	if r.Updates.Known || r.Reboot.Known || r.SSH.LogKnown || r.SSH.ConfigKnown || r.Firewall.Known {
		t.Fatalf("tout doit être « inconnu » : %+v", r)
	}
	if r.SSH.LogReason == "" || r.Firewall.Reason == "" || r.Reboot.Reason == "" {
		t.Fatalf("chaque section inconnue dit pourquoi : %+v", r)
	}
}

func TestJournalDeLAnPasse(t *testing.T) {
	l := racine(t, map[string]string{"/var/log/auth.log": "Dec 31 23:59:00 cas sshd[1]: Accepted publickey for ubuntu from 192.0.2.1 port 1 ssh2\n"})
	l.Maintenant = func() time.Time { return time.Date(2027, 1, 1, 0, 5, 0, 0, time.UTC) }
	if a := l.Lire().SSH.Accepted; len(a) != 1 || a[0].At != time.Date(2026, 12, 31, 23, 59, 0, 0, time.UTC).Unix() {
		t.Fatalf("31 décembre lu le 1er janvier : %+v", a)
	}
}

func TestTronquer(t *testing.T) {
	for e, a := range map[string]string{"203.0.113.45": "203.0.113.0/24", "2001:db8:1:2::3": "2001:db8:1::/48", "[::ffff:192.0.2.1]": "192.0.2.0/24", "bastion.exemple.com": "nom d'hôte"} {
		if g := Tronquer(e); g != a {
			t.Fatalf("%s : %s, attendu %s", e, g, a)
		}
	}
}

// Relevé réel (Linux seulement) : il ne doit jamais échouer, quoi que l'hôte ait.
func TestReleveReel(t *testing.T) {
	r := (&Lecteur{}).Lire()
	if r.At == 0 {
		t.Fatal("relevé vide")
	}
	b, _ := json.Marshal(r)
	t.Logf("relevé de cet hôte : %s", b)
}
