---
name: portkeeper
description: Use BEFORE choosing, hardcoding or opening any local network port - starting a dev server, API, database, docker container, websocket or MCP server, writing a launch script, .env, vite or compose config - even if the user gives the port number. Also on EADDRINUSE or "port already in use", when the user asks which port a service uses or what is running on a port, or wants their running ports named and described.
---

# Portkeeper

Every local service has its own port, reserved even when the service is off. Never pick a port from memory: 3000, 8000, 8080 and 8765 are the ones every agent picks, and the port of a service that is off looks free when it isn't.

## Start or create a service

1. Ask for its port, from the project folder:
   ```sh
   portkeeper get <project>/<service> --desc "<what it does>"
   ```
   Only the port goes to stdout. The same command always gives the same port. The description is shown in the dashboard: one or two plain sentences, in the user's language, about what the service does for them. Never put a password or token in it.

   Bad: `--desc "FastAPI uvicorn server"`
   Good: `--desc "Saves the shop's orders. The website does not work without it."`

   One name per port: `shop/web`, `shop/api`, `shop/db`.
2. Write that port in the project's config (`.env`, launch script, compose) and everywhere another service connects to it.
3. Give the user the full URL.

Before creating a name, check `portkeeper list`: the project may already have one.

If `portkeeper` is not found, use `node <this skill's folder>/portkeeper.mjs` instead. It can't run inside Codex's Windows sandbox, so in Codex ask right away to run it outside the sandbox. Do the same anywhere it is not allowed to write or to list ports. Don't make up a port to get around it.

## Name what is already running

The first `portkeeper get` on a machine may print "First use: N running services have no name". Finish the current task, then ask the user once if you should name them all. Do it only if they agree, or if they asked for it themselves.

1. `portkeeper discover` lists the running services without a name, each with its program and a path. For docker, the path is the compose project folder.
2. Find out what each one does by reading its project (README, launch script, compose file). When the path only points to `python.exe` or similar, look up the process by its pid to find the script. Don't guess from the name.
3. Name it. This only writes to the registry: it does not stop, move or change the running program.
   ```sh
   portkeeper get <project>/<service> --port <port> --adopt --dir <folder> --desc "<what it does>"
   ```
   For installed apps such as Discord or Steam, use `apps/<name>`.
4. Show the user the result, and list the ones you could not identify instead of inventing a description.

## The user wants a specific port, or it is already in the code

```sh
portkeeper get shop/web --port 5173
```

- **Reserved by another service**: tell the user which one, and offer the port given by the command without `--port`.
- **Used by a program**: if it really is this service already running, add `--adopt`. Otherwise, same answer as above.

## Port already in use

`portkeeper who <port>` tells what is using it. Then `portkeeper move <project>/<service>` gives your service another port: update its config.

Bad: running `taskkill` on whatever uses 8765, or trying 8766, then 8767.
Good: "8765 is used by `python trend`. I moved translator/web to 21437 and updated start.bat."

## The user wants to see their ports

`portkeeper web --background` opens the dashboard without a terminal window. Give the user the URL.

To describe a service that is already reserved: `portkeeper get <name> --desc "..."`.

## Installing Portkeeper for the user

Ask if they want the dashboard to start with Windows, without a window, then run `node portkeeper.mjs install --startup` or `node portkeeper.mjs install --no-startup`.

## Ask the user first

- Before stopping a program you did not start yourself.
- Before `portkeeper free`, or `portkeeper move` on a service from another project.

## Exceptions

Keep the fixed port when an outside tool requires it (OAuth callback URL, plugin, game port), but reserve it with `--port`. No need to reserve a port chosen by the system (port 0) in a test. The user's preference overrides this whole document.
