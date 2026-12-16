# Portkeeper

I got tired of managing my ports by hand, so I built this in one afternoon.

AI agents always pick the same ports (3000, 8080, 8765...), and a service that is turned off can't tell anyone its port is taken. Portkeeper keeps the list: each service gets its own port, and keeps it even when it isn't running.

It works as a skill for **Claude Code, Codex, OpenCode and Antigravity**.

It's a small personal project, so keep in mind:

- **Windows only** for now.
- The dashboard, the command messages and the skill itself are in French.

## Install

You need Windows and Node 18 or newer. There are no other dependencies.

```bat
git clone https://github.com/ar1hurgit/portkeeper
cd portkeeper
node portkeeper.mjs install
```

This links the folder into each agent and adds the `portkeeper` command. Keep the folder: `git pull` is enough to update. If you move it, run `node portkeeper.mjs install` again.

| Link | Used by |
|---|---|
| `%USERPROFILE%\.claude\skills\portkeeper` | Claude Code, OpenCode |
| `%USERPROFILE%\.agents\skills\portkeeper` | Codex, OpenCode |
| `%USERPROFILE%\.gemini\config\skills\portkeeper` | Antigravity |

To help agents remember it, add this line to your global `CLAUDE.md` or `AGENTS.md`:

```md
Before using a local port, run `portkeeper get <project>/<service>` (portkeeper skill).
```

## Commands

| Command | What it does |
|---|---|
| `portkeeper get shop/web` | Gives the service its port, always the same one |
| `portkeeper get shop/web --desc "The shop website"` | Says what the service is for |
| `portkeeper get shop/web --port 5173` | Reserves a specific port |
| `portkeeper list` | Shows everything, including services that are off |
| `portkeeper who 8765` | Tells you what is on a port |
| `portkeeper move shop/web` | Switches to another port |
| `portkeeper free shop/web` | Removes the reservation |
| `portkeeper web` | Opens the dashboard |

`get` prints only the port number to standard output, so you can use it in a batch file:

```bat
for /f %%p in ('portkeeper get shop/web') do set PORT=%%p
```

## Dashboard

`portkeeper web` opens a local page that only your machine can reach:

- **Menu**: search, and filter by state or project. Windows and desktop apps have their own section.
- **Map**: hover over a port to see what uses it, click to open its details, drag to zoom in.
- **List**: your services, running or not, with a button to open or reserve them.
- **Details**: what the service does, its program and its folder. You can edit the description, change the port or free it.

## Good to know

- Ports are picked at random between 10000 and 32767. Portkeeper skips the ones that are reserved, in use, seen in the last 30 days or blocked by Windows (Hyper-V, WSL).
- The list is saved in `%USERPROFILE%\.portkeeper\ports.json`. Nothing leaves your machine, and full command lines are never saved.
- A reservation is not a lock. A program that ignores Portkeeper can still take the port, and `portkeeper get` will then tell you which one did.

## Uninstall

Delete the three links above and `%USERPROFILE%\.portkeeper`, then run `npm rm -g portkeeper`.
