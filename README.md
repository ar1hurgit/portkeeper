# Portkeeper

Les agents IA choisissent toujours les mêmes ports (3000, 8080, 8765...), et un service éteint n'a aucun moyen de dire que le sien est pris. Portkeeper tient le registre : chaque service a un port unique, réservé même quand il ne tourne pas.

Un seul skill pour **Claude Code, Codex, OpenCode et Antigravity**. Aucune dépendance, il faut juste Node 18+.

## Installer

```sh
git clone https://github.com/ar1hurgit/portkeeper
cd portkeeper
node portkeeper.mjs install
```

Ça crée un lien vers ce dossier pour chaque agent, et la commande `portkeeper`. Garde le dossier : `git pull` suffit pour mettre à jour. Si tu le déplaces, relance `node portkeeper.mjs install`.

| Lien créé | Lu par |
|---|---|
| `~/.claude/skills/portkeeper` | Claude Code, OpenCode |
| `~/.agents/skills/portkeeper` | Codex, OpenCode |
| `~/.gemini/config/skills/portkeeper` | Antigravity |

Pour que les agents y pensent à chaque fois, ajoute cette ligne à ton `CLAUDE.md` ou `AGENTS.md` global :

```md
Avant d'utiliser un port local, lance `portkeeper get <projet>/<service>` (skill portkeeper).
```

## Commandes

```sh
portkeeper get boutique/web               # son port, toujours le même
portkeeper get boutique/web --desc "Le site de la boutique"   # dire à quoi il sert
portkeeper get boutique/web --port 5173   # réserver un port précis
portkeeper list                           # tout voir, même les services éteints
portkeeper who 8765                       # qui est sur ce port ?
portkeeper move boutique/web              # changer de port
portkeeper free boutique/web              # supprimer la réservation
portkeeper web                            # ouvrir le tableau de bord
```

Dans un script, `get` n'écrit que le numéro sur stdout :

```bat
for /f %%p in ('portkeeper get boutique/web') do set PORT=%%p
```

```sh
PORT=$(portkeeper get boutique/web) npm run dev
```

## Tableau de bord

`portkeeper web` ouvre une page locale, accessible seulement depuis ta machine :

- **Menu** : recherche, filtres par état et par projet. Windows et les applis sont rangés à part.
- **Carte** : survole un trait pour voir le programme, clique pour ouvrir sa fiche, glisse pour zoomer.
- **Liste** : tous les services, même éteints, avec un bouton pour les ouvrir ou les réserver.
- **Fiche** : à quoi sert le service, son programme et son dossier. On peut y modifier la description, changer de port ou le libérer.

## Bon à savoir

- Les ports sont tirés au hasard entre 10000 et 32767, en évitant ceux qui sont réservés, ouverts, vus depuis 30 jours ou bloqués par Windows (Hyper-V, WSL).
- Le registre est dans `~/.portkeeper/ports.json`. Rien ne sort de ta machine, et les lignes de commande complètes ne sont pas enregistrées.
- Une réservation n'est pas un verrou : un programme qui ignore Portkeeper peut toujours prendre le port. `portkeeper get` te prévient alors de qui l'occupe.

## Désinstaller

Supprime les trois liens ci-dessus et `~/.portkeeper`, puis lance `npm rm -g portkeeper`.
