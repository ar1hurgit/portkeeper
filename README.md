# Portkeeper

I got tired of managing my ports by hand, so I built this in one afternoon.

AI agents always pick the same ports (3000, 8080, 8765...), and a service that is turned off can't tell anyone its port is taken. Portkeeper keeps the list: each service gets its own port, and keeps it even when it isn't running.

It works as a skill for **Claude Code, Codex, OpenCode and Antigravity**.

![The dashboard: a map of the ports, the list of projects and the details of one service](docs/dashboard.png)

It's a small personal project, and it only works on **Windows** for now.

## Install

You need Windows and Node 18.3 or newer. There are no other dependencies.

```bat
git clone https://github.com/ar1hurgit/portkeeper
cd portkeeper
node portkeeper.mjs install
```

This links the folder into each agent and adds the `portkeeper` command. It also asks if you want the dashboard to start with Windows, without a window. You can change your mind later with `portkeeper startup on` or `portkeeper startup off`.

Keep the folder, the links point to it. If you move it, run `node portkeeper.mjs install` again.

If you already use the npm package that is also called `portkeeper`, the installer leaves it alone and tells you so. Both use the same command, so you have to pick one.

| Link | Used by |
|---|---|
| `%USERPROFILE%\.claude\skills\portkeeper` | Claude Code, OpenCode |
| `%USERPROFILE%\.agents\skills\portkeeper` | Codex, OpenCode |
| `%USERPROFILE%\.gemini\config\skills\portkeeper` | Antigravity |

To help agents remember it, add this line to your global `CLAUDE.md` or `AGENTS.md`:

```md
Before using a local port, run `portkeeper get <project>/<service>` (portkeeper skill).
```

**Codex** asks for your permission before it runs Portkeeper, because its Windows sandbox blocks Node scripts. Accept it, otherwise Codex can't get a port.

## Name what is already running

The first time an agent uses Portkeeper, it offers to name the services already running on your machine. You can also ask for it yourself:

> Use portkeeper to name all my running ports

The agent looks at each program's folder, then gives it a name and a short description of what it does. Windows itself and ports that change at every start are skipped.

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
| `portkeeper discover` | Lists running services that have no name yet |
| `portkeeper seen-days 60` | Changes how long a port is avoided after it was last seen |
| `portkeeper web` | Opens the dashboard |
| `portkeeper web --background` | Opens it without keeping a terminal window |
| `portkeeper web --stop` | Stops it |
| `portkeeper startup on` | Starts the dashboard with Windows, without a window |
| `portkeeper uninstall` | Removes everything except your list of ports |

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

## Update

```bat
git pull
portkeeper web --stop
portkeeper web --background
```

The last two lines restart the dashboard if it runs in the background. Without them it keeps running the old version.

If you manage Node with fnm, Volta or nvm, changing Node version can break the `portkeeper` command and the start with Windows. Run `node portkeeper.mjs install` again to fix both.

## Good to know

- Ports are picked at random between 10000 and 32767. Portkeeper skips the ones that are reserved, in use, seen recently or blocked by Windows (Hyper-V, WSL).
- "Recently" means the last 30 days. You can change it: `portkeeper seen-days 60` sets it to 60 days, and `portkeeper seen-days` shows the current value.
- The list is saved in `%USERPROFILE%\.portkeeper\ports.json`. Nothing leaves your machine, and full command lines are never saved.
- A reservation is not a lock. A program that ignores Portkeeper can still take the port, and `portkeeper get` will then tell you which one did.

## Uninstall

```bat
portkeeper uninstall
```

This stops the dashboard and removes the links, the command and the start with Windows. Your list of ports stays in `%USERPROFILE%\.portkeeper`: delete that folder, and this one, if you don't need them anymore.

## License

[MIT](LICENSE)
