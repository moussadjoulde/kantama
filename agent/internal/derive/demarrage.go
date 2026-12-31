package derive

import (
	"os"
	"strconv"
	"strings"
)

// DemarrageLinux : heure de démarrage du serveur (ligne « btime » de /proc/stat) ; 0 ailleurs. Un conteneur relancé
// par Docker au démarrage du serveur n'est pas une dérive.
func DemarrageLinux() int64 {
	data, err := os.ReadFile("/proc/stat")
	if err != nil {
		return 0
	}
	for _, l := range strings.Split(string(data), "\n") {
		if v, ok := strings.CutPrefix(l, "btime "); ok {
			n, _ := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
			return n
		}
	}
	return 0
}
