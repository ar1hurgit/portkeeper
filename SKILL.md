---
name: portkeeper
description: Use BEFORE choosing, hardcoding or opening any local network port - starting a dev server, API, database, docker container, websocket or MCP server, writing a launch script, .env, vite or compose config - even if the user gives the port number. Also on EADDRINUSE or "port already in use". Aussi quand l'utilisateur dit "lance le serveur", "mets-le sur le port X", "port déjà utilisé", "quel port", "c'est quoi qui tourne sur".
---

# Portkeeper

Chaque service local a un port à lui, réservé même quand il est éteint. Ne choisis jamais un port de tête : 3000, 8000, 8080 ou 8765 sont ceux que tous les agents choisissent, et le port d'un service éteint a l'air libre alors qu'il ne l'est pas.

## Lancer ou créer un service

1. Demande son port, depuis le dossier du projet :
   ```sh
   portkeeper get <projet>/<service> --desc "<à quoi il sert>"
   ```
   Le port sort seul sur stdout. La même commande redonne toujours le même port. La description s'affiche dans le tableau de bord : une ou deux phrases simples, dans la langue de l'utilisateur, sur ce que le service fait pour lui. Jamais de mot de passe ni de token dedans.

   Mauvais : `--desc "Serveur FastAPI uvicorn"`
   Bon : `--desc "Enregistre les commandes de la boutique. Le site ne marche pas sans lui."`

   Un nom par port : `boutique/web`, `boutique/api`, `boutique/db`.
2. Écris ce port dans la config du projet (`.env`, script de lancement, compose) et partout où un autre service s'y connecte.
3. Donne l'URL complète à l'utilisateur.

Avant de créer un nom, regarde `portkeeper list` : le projet en a peut-être déjà un.

Si `portkeeper` est introuvable, utilise `node <dossier de ce skill>/portkeeper.mjs` à la place. Si elle n'a pas le droit d'écrire ou de lister les ports, demande à la lancer hors du sandbox : n'invente pas un port pour contourner.

## L'utilisateur impose un port, ou il est déjà dans le code

```sh
portkeeper get boutique/web --port 5173
```

- **Réservé par un autre service** : dis à l'utilisateur lequel, et propose le port que donne la commande sans `--port`.
- **Utilisé par un programme** : si c'est bien ce service qui tourne déjà, ajoute `--adopt`. Sinon, même réponse que ci-dessus.

## Port déjà utilisé

`portkeeper who <port>` dit qui l'occupe. Ensuite, `portkeeper move <projet>/<service>` donne un autre port à ton service : mets à jour sa config.

Mauvais : `taskkill` sur ce qui occupe 8765, ou essayer 8766, puis 8767.
Bon : « 8765 est pris par `python trend`. J'ai mis traducteur/web sur 21437 et mis à jour lancer.bat. »

## L'utilisateur veut voir ses ports

`portkeeper web` ouvre le tableau de bord. La commande ne rend pas la main : lance-la en arrière-plan et donne l'URL.

S'il demande ce que fait un port ou veut des descriptions, lis le projet (README, script de lancement) avant d'écrire, sans deviner à partir du nom. Service déjà réservé : `portkeeper get <nom> --desc "..."`. Pas encore réservé : ajoute `--port <port> --adopt --dir <dossier>`.

## Demande d'abord à l'utilisateur

- Avant d'arrêter un programme que tu n'as pas lancé toi-même.
- Avant `portkeeper free`, ou `portkeeper move` sur un service d'un autre projet.

## Exceptions

Garde le port fixe si un outil extérieur l'impose (URL de callback OAuth, plugin, port de jeu), mais réserve-le avec `--port`. Pas besoin de réserver un port choisi par le système (port 0) dans un test. Une préférence de l'utilisateur passe avant tout ce document.
