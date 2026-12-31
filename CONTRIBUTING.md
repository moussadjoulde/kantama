# Contribuer à Kantama / Contributing

Merci ! Les contributions sont les bienvenues, en français ou en anglais. / Contributions are welcome, in French or
English.

- **Ouvrez d'abord un ticket** pour un changement important, pour en parler avant le code. / Open an issue first for
  any significant change.
- **Une règle ne bouge pas** : toute action sur un serveur part d'un ordre signé par passkey et vérifié par l'agent,
  dans une liste fermée d'actions. Une contribution qui permettrait au central d'agir seul (shell distant, commande
  libre, signature côté serveur) ne sera pas acceptée. / The central server must never be able to act on its own.
- **Tests** : `go test ./...` (agent), `pytest` (central, PostgreSQL sur 127.0.0.1:5510), `pnpm test` et
  `npx tsc --noEmit` (console). Détails : [`docs/developpement.md`](docs/developpement.md).
- **Style** : le code, les commentaires et l'interface sont en français ; `ruff` pour Python, `gofmt` pour Go.
- **Licence** : en contribuant, vous acceptez que votre code soit publié sous la licence du dossier concerné
  (AGPL-3.0, ou Apache-2.0 pour `agent/`, `spec/`, `exemples/`). / By contributing you agree to license your work
  under the licence of the folder you change.
