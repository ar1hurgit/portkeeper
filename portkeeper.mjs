#!/usr/bin/env node
// Portkeeper : registre des ports locaux, partagé par tous les agents IA de la machine.
// Le registre (ports.json) garde les réservations même quand les services sont éteints.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.PORTKEEPER_HOME ?? path.join(os.homedir(), ".portkeeper");
const REGISTRY = path.join(HOME, "ports.json");
const LOCK = path.join(HOME, "lock");
const LOCK_STALE_MS = 15_000;

// Au-dessus des ports par défaut (3000, 8080...), sous les ports éphémères de Linux (32768+).
const RANGE_START = 10_000;
const RANGE_END = 32_768;
const BROWSER_BLOCKED = new Set([10_080]); // refusé par Chrome et Firefox
const MAX_PORT = 65_535;
const MAX_DESCRIPTION = 500;

// On ne mémorise les ports non réservés que dans la zone où tournent des services lancés à la main.
const SEEN_MIN = 1024;
const SEEN_MAX = 49_151;
const SEEN_DAYS = 30;

const HELP = `portkeeper : un port unique et stable par service

  portkeeper get <projet/service>              donne son port (le réserve la première fois)
  portkeeper get <projet/service> --port 8765  réserve ce port précis
         --adopt                              le programme qui écoute déjà dessus EST ce service
         --desc "<texte>"                     ce que fait le service (remplace l'ancienne description)
         --dir <dossier>                      dossier du projet (défaut : dossier courant)
  portkeeper list [--json]                     réservations (en ligne ou non) et autres ports vus
  portkeeper who <port>                        qui utilise ou réserve ce port
  portkeeper move <projet/service>             change de port
  portkeeper free <projet/service>             supprime la réservation
  portkeeper web [--no-open]                   ouvre le tableau de bord
  portkeeper install                           branche le skill dans Claude Code, Codex, OpenCode, Antigravity`;

class PortkeeperError extends Error {}

const now = () => new Date().toISOString();
const warn = (message) => console.error(message);
const run = (file, args) =>
	execFileSync(file, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });

// --- Registre ---------------------------------------------------------------

function load() {
	let text;
	try {
		text = fs.readFileSync(REGISTRY, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return { services: {}, seen: {} };
		throw error;
	}
	try {
		return JSON.parse(text);
	} catch {
		// Surtout ne pas repartir de zéro : ça effacerait toutes les réservations.
		throw new PortkeeperError(`Registre illisible, corrige-le ou renomme-le : ${REGISTRY}`);
	}
}

/** Lit le registre, applique `change`, puis l'enregistre. Verrouillé : deux agents ne peuvent pas prendre le même port. */
async function update(change) {
	const start = Date.now();
	for (;;) {
		try {
			fs.mkdirSync(HOME, { recursive: true });
			fs.mkdirSync(LOCK);
			break;
		} catch (error) {
			const waited = Date.now() - start;
			// Windows répond aussi EPERM, un court instant, quand le verrou est en cours de suppression.
			const denied = ["EACCES", "EPERM", "EROFS"].includes(error.code);
			if (denied && (process.platform !== "win32" || waited > 2000)) {
				throw new PortkeeperError(`Pas le droit d'écrire dans ${HOME}. Agent en sandbox : relance cette commande hors du sandbox.`);
			}
			if (!denied && error.code !== "EEXIST") throw error;
			if (waited > LOCK_STALE_MS * 2) throw new PortkeeperError(`Registre verrouillé : ${LOCK}`);
			const age = Date.now() - (fs.statSync(LOCK, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
			if (age > LOCK_STALE_MS) fs.rmSync(LOCK, { recursive: true, force: true });
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}
	try {
		const registry = load();
		const result = await change(registry);
		const temporary = `${REGISTRY}.tmp`;
		fs.writeFileSync(temporary, JSON.stringify(registry, null, "\t"));
		fs.renameSync(temporary, REGISTRY);
		return result;
	} finally {
		fs.rmSync(LOCK, { recursive: true, force: true });
	}
}

// --- Ports en écoute --------------------------------------------------------

/** Nom court d'un programme. La commande complète n'est jamais gardée : elle peut contenir des tokens. */
function describe(name, command = "") {
	const base = name.replace(/\.exe$/i, "");
	if (!/^(python|pythonw|py|node|bun|deno|java|javaw|ruby|php)[\d.]*$/i.test(base)) return base;
	const args = (command.match(/"[^"]*"|\S+/g) ?? []).slice(1).map((arg) => arg.replaceAll('"', ""));
	const flag = args.findIndex((arg) => arg === "-m" || arg === "-jar");
	const target = flag >= 0 ? args[flag + 1] : args.find((arg) => /\.(m?[jt]s|cjs|py|rb|php)$/i.test(arg));
	if (!target) return base;
	return `${base} ${target.split(/[\\/]+/).filter(Boolean).slice(-2).join("/")}`;
}

function scanWindows() {
	const pids = new Map();
	for (const line of run("netstat", ["-ano"]).split(/\r?\n/)) {
		// L'adresse distante vide identifie une écoute, quelle que soit la langue de Windows.
		const match = line.match(/^\s*TCP\s+\S+:(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s+\S+\s+(\d+)/);
		if (match && !pids.has(Number(match[1]))) pids.set(Number(match[1]), Number(match[2]));
	}
	const script = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress";
	const processes = new Map(JSON.parse(run("powershell", ["-NoProfile", "-Command", script])).map((p) => [p.ProcessId, p]));
	return [...pids].map(([port, pid]) => {
		const found = processes.get(pid);
		return { port, pid, program: found ? describe(found.Name, found.CommandLine ?? "") : "inconnu" };
	});
}

function scanUnix() {
	const pids = new Map();
	if (process.platform === "linux") {
		for (const line of run("ss", ["-ltnpH"]).split("\n")) {
			const port = line.trim().split(/\s+/)[3]?.match(/:(\d+)$/)?.[1];
			if (port) pids.set(Number(port), pids.get(Number(port)) ?? Number(line.match(/pid=(\d+)/)?.[1] ?? 0));
		}
	} else {
		let output = "";
		try {
			output = run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"]);
		} catch (error) {
			if (error.status !== 1) throw error; // 1 = aucun port en écoute
			output = error.stdout ?? "";
		}
		let pid = 0;
		for (const line of output.split("\n")) {
			if (line[0] === "p") pid = Number(line.slice(1));
			if (line[0] === "n") pids.set(Number(line.split(":").pop()), pid);
		}
	}
	const commands = new Map();
	for (const line of run("ps", ["-eo", "pid=,args="]).split("\n")) {
		const match = line.match(/^\s*(\d+)\s+(.*)$/);
		if (match) commands.set(Number(match[1]), match[2]);
	}
	return [...pids].map(([port, pid]) => {
		const command = commands.get(pid) ?? "";
		const name = path.basename(command.split(" ")[0]) || "inconnu";
		return { port, pid, program: describe(name, command) };
	});
}

/** Remplace « com.docker.backend » par le nom du conteneur qui publie le port. */
function nameContainers(listeners) {
	const docker = listeners.filter((l) => /docker|wslrelay/i.test(l.program));
	if (docker.length === 0) return;
	const result = spawnSync("docker", ["ps", "--format", "{{.Names}}\t{{.Ports}}"], { encoding: "utf8", timeout: 4000, windowsHide: true });
	if (result.status !== 0) return;
	for (const line of result.stdout.split(/\r?\n/)) {
		const [name, ports = ""] = line.split("\t");
		for (const [, first, last] of ports.matchAll(/:(\d+)(?:-(\d+))?->/g)) {
			for (const l of docker) {
				if (l.port >= Number(first) && l.port <= Number(last ?? first)) l.program = `docker ${name}`;
			}
		}
	}
}

/** Map port -> { port, pid, program } de tout ce qui écoute en TCP. */
function scan() {
	let listeners;
	try {
		listeners = process.platform === "win32" ? scanWindows() : scanUnix();
	} catch (error) {
		// Sans cette liste, on donnerait des ports déjà pris : mieux vaut échouer.
		throw new PortkeeperError(`Impossible de lister les ports ouverts : ${error.message}`);
	}
	nameContainers(listeners);
	return new Map(listeners.map((l) => [l.port, l]));
}

/** Faux aussi pour les plages bloquées par Windows (Hyper-V, WSL), invisibles dans netstat. */
async function canBind(port) {
	for (const host of ["0.0.0.0", "127.0.0.1"]) {
		const ok = await new Promise((resolve) => {
			const server = net.createServer();
			server.once("error", () => resolve(false));
			server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)));
		});
		if (!ok) return false;
	}
	return true;
}

// --- Logique ----------------------------------------------------------------

const ownerOf = (registry, port) => Object.keys(registry.services).find((name) => registry.services[name].port === port);

/** Met à jour les dates de passage, et retient les services jamais réservés pour les reconnaître une fois éteints. */
function remember(registry, listeners) {
	for (const { port, program } of listeners.values()) {
		const owner = ownerOf(registry, port);
		if (owner) registry.services[owner].lastSeen = now();
		else if (port >= SEEN_MIN && port <= SEEN_MAX) registry.seen[port] = { program, lastSeen: now() };
	}
	const limit = Date.now() - SEEN_DAYS * 86_400_000;
	for (const [port, entry] of Object.entries(registry.seen)) {
		if (Date.parse(entry.lastSeen) < limit || ownerOf(registry, Number(port))) delete registry.seen[port];
	}
}

async function pickPort(registry, listeners) {
	for (let attempt = 0; attempt < 500; attempt++) {
		const port = randomInt(RANGE_START, RANGE_END);
		if (BROWSER_BLOCKED.has(port) || ownerOf(registry, port) || registry.seen[port] || listeners.has(port)) continue;
		if (await canBind(port)) return port;
	}
	throw new PortkeeperError("Aucun port libre trouvé.");
}

function parseName(value) {
	const name = value?.toLowerCase();
	if (!name || !/^[\p{L}\d._-]+(\/[\p{L}\d._-]+)?$/u.test(name)) {
		throw new PortkeeperError("Nom attendu : projet/service, par exemple traducteur/web");
	}
	return name;
}

function parsePort(value) {
	const port = Number(value);
	if (!/^\d+$/.test(value ?? "") || port < 1 || port > MAX_PORT) throw new PortkeeperError(`Port invalide : ${value}`);
	return port;
}

/** undefined = ne pas toucher à la description, "" = l'effacer. */
function parseDescription(value) {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.trim().length > MAX_DESCRIPTION) {
		throw new PortkeeperError(`Description attendue : ${MAX_DESCRIPTION} caractères maximum.`);
	}
	return value.trim();
}

function mustExist(registry, name) {
	if (!Object.hasOwn(registry.services, name)) throw new PortkeeperError(`Aucune réservation pour ${name}. Voir : portkeeper list`);
	return registry.services[name];
}

/** Réserve ou retrouve le port de `name`. `defaultDir` ne sert que si aucun dossier n'est déjà connu. */
async function get(name, options) {
	const listeners = scan();
	const description = parseDescription(options.desc);
	const wanted = options.port === undefined ? undefined : parsePort(options.port);
	return update(async (registry) => {
		remember(registry, listeners);
		const existing = Object.hasOwn(registry.services, name) ? registry.services[name] : undefined;
		if (existing && (wanted === undefined || wanted === existing.port)) {
			existing.description = description ?? existing.description;
			const user = listeners.get(existing.port);
			if (user) warn(`Déjà en écoute sur ${existing.port} : ${user.program} (pid ${user.pid}). Si ce n'est pas ${name} : portkeeper move ${name}`);
			else if (!(await canBind(existing.port))) warn(`${existing.port} est bloqué par le système. Pour en changer : portkeeper move ${name}`);
			return existing.port;
		}
		if (wanted !== undefined) {
			const owner = ownerOf(registry, wanted);
			if (owner) throw new PortkeeperError(`${wanted} est réservé par ${owner}. Sans --port, portkeeper en choisit un libre.`);
			const user = listeners.get(wanted);
			if (user && !options.adopt) {
				throw new PortkeeperError(`${wanted} est utilisé par ${user.program} (pid ${user.pid}). Si c'est bien ${name}, ajoute --adopt.`);
			}
			if (!user && !(await canBind(wanted))) throw new PortkeeperError(`${wanted} est bloqué par le système.`);
			if (!user && registry.seen[wanted]) warn(`Attention : ${registry.seen[wanted].program} a déjà utilisé ${wanted}.`);
		}
		const chosen = wanted ?? (await pickPort(registry, listeners));
		registry.services[name] = {
			port: chosen,
			dir: options.dir ? path.resolve(options.dir) : existing?.dir ?? options.defaultDir ?? null,
			description: description ?? existing?.description ?? "",
			created: existing?.created ?? now(),
			lastSeen: listeners.has(chosen) ? now() : null,
		};
		delete registry.seen[chosen];
		return chosen;
	});
}

async function describeService(name, text) {
	const description = parseDescription(text ?? "");
	return update((registry) => {
		const service = mustExist(registry, name);
		service.description = description;
		return service.port;
	});
}

async function move(name) {
	const listeners = scan();
	return update(async (registry) => {
		const service = mustExist(registry, name);
		const next = await pickPort(registry, listeners);
		warn(`${name} : ${service.port} -> ${next}. Pense à mettre à jour sa config.`);
		service.port = next;
		service.lastSeen = null;
		return next;
	});
}

async function free(name) {
	return update((registry) => {
		const service = mustExist(registry, name);
		delete registry.services[name];
		return service.port;
	});
}

/** Toutes les lignes connues. État : online | offline (réservés), unreserved | seen (non réservés). */
async function snapshot() {
	const listeners = scan();
	return update((registry) => {
		remember(registry, listeners);
		const rows = Object.entries(registry.services).map(([name, service]) => ({
			...service,
			name,
			state: listeners.has(service.port) ? "online" : "offline",
			program: listeners.get(service.port)?.program ?? null,
			pid: listeners.get(service.port)?.pid ?? null,
		}));
		for (const listener of listeners.values()) {
			if (!ownerOf(registry, listener.port)) rows.push({ ...listener, name: null, state: "unreserved", lastSeen: now() });
		}
		for (const [port, entry] of Object.entries(registry.seen)) {
			if (!listeners.has(Number(port))) rows.push({ port: Number(port), name: null, state: "seen", pid: null, ...entry });
		}
		return rows.sort((a, b) => a.port - b.port);
	});
}

const STATES = { online: "en ligne", offline: "hors ligne", unreserved: "en ligne, non réservé", seen: "éteint, non réservé" };

function print(rows) {
	for (const row of rows) {
		const detail = [row.program, row.pid && `pid ${row.pid}`, row.dir, row.description].filter(Boolean).join("  ");
		console.log(`${String(row.port).padStart(5)}  ${STATES[row.state].padEnd(21)}  ${(row.name ?? "-").padEnd(26)}  ${detail}`);
	}
}

async function who(port) {
	const rows = (await snapshot()).filter((row) => row.port === port);
	if (rows.length > 0) print(rows);
	else console.log((await canBind(port)) ? `${port} est libre` : `${port} est bloqué par le système`);
}

// --- Tableau de bord --------------------------------------------------------

const WEB_NAME = "portkeeper/web";
const WEB_HEADER = "x-portkeeper";
const MAX_BODY = 10_000;

/** Plages [début, fin] que Windows refuse (Hyper-V, WSL). Vide sur les autres systèmes. */
function blockedRanges() {
	if (process.platform !== "win32") return [];
	try {
		const output = run("netsh", ["int", "ipv4", "show", "excludedportrange", "protocol=tcp"]);
		return [...output.matchAll(/^\s*(\d+)\s+(\d+)\s*\*?\s*$/gm)].map((m) => [Number(m[1]), Number(m[2])]);
	} catch {
		return []; // décoratif : la carte marche sans
	}
}

const ACTIONS = {
	// Cliquer sur un port ouvert pour lui donner un nom, c'est dire que ce programme est bien ce service.
	reserve: ({ name, port, description }) => get(parseName(name), { port: String(port), adopt: true, desc: description }),
	describe: ({ name, description }) => describeService(parseName(name), description),
	move: ({ name }) => move(parseName(name)),
	free: ({ name }) => free(parseName(name)),
};

async function readJson(request) {
	let text = "";
	for await (const chunk of request) {
		text += chunk;
		if (text.length > MAX_BODY) throw new PortkeeperError("Requête trop longue.");
	}
	try {
		return Object(JSON.parse(text));
	} catch {
		throw new PortkeeperError("JSON invalide.");
	}
}

async function handle(request, response, port) {
	const reply = (status, body) => {
		response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
		response.end(JSON.stringify(body));
	};
	// Un site ouvert dans le navigateur ne doit pouvoir ni lire ni modifier le registre.
	const hosts = [`localhost:${port}`, `127.0.0.1:${port}`];
	const { host, origin } = request.headers;
	if (!hosts.includes(host) || (origin && !hosts.some((h) => origin === `http://${h}`))) return reply(403, { error: "Accès refusé." });

	if (request.method === "GET" && request.url === "/") {
		response.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "frame-ancestors 'none'", [WEB_HEADER]: "1" });
		return response.end(fs.readFileSync(path.join(SKILL_DIR, "web.html")));
	}
	if (request.method === "GET" && request.url === "/api/ports") {
		return reply(200, { rows: await snapshot(), blocked: blockedRanges(), range: [RANGE_START, RANGE_END - 1] });
	}
	const action = request.url.match(/^\/api\/(\w+)$/)?.[1];
	if (request.method === "POST" && Object.hasOwn(ACTIONS, action ?? "")) {
		if (!request.headers["content-type"]?.startsWith("application/json")) return reply(415, { error: "JSON attendu." });
		return reply(200, { port: await ACTIONS[action](await readJson(request)) });
	}
	return reply(404, { error: "Introuvable." });
}

function openBrowser(url) {
	const [file, args] = { win32: ["cmd", ["/c", "start", "", url]], darwin: ["open", [url]] }[process.platform] ?? ["xdg-open", [url]];
	spawn(file, args, { stdio: "ignore", detached: true, windowsHide: true }).on("error", () => {}).unref();
}

/** Sert le tableau de bord sur son propre port réservé, accessible depuis cette machine seulement. */
async function web(open) {
	const port = await get(WEB_NAME, { defaultDir: SKILL_DIR });
	const url = `http://localhost:${port}`;
	const server = http.createServer((request, response) => {
		handle(request, response, port).catch((error) => {
			if (!(error instanceof PortkeeperError)) console.error(error);
			response.writeHead(error instanceof PortkeeperError ? 400 : 500, { "content-type": "application/json; charset=utf-8" });
			response.end(JSON.stringify({ error: error instanceof PortkeeperError ? error.message : "Erreur interne, voir le terminal." }));
		});
	});
	try {
		await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
		console.log(`Tableau de bord : ${url}  (Ctrl+C pour arrêter)`);
	} catch (error) {
		const running = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.headers.has(WEB_HEADER), () => false);
		if (!running) throw new PortkeeperError(`Impossible d'ouvrir ${port} (${error.code}). Change de port : portkeeper move ${WEB_NAME}`);
		console.log(`Tableau de bord déjà lancé : ${url}`);
	}
	if (open) openBrowser(url);
}

// --- Installation -----------------------------------------------------------

function install() {
	const home = os.homedir();
	// OpenCode lit aussi .claude/skills et .agents/skills : un lien de plus ferait doublon.
	const targets = {
		"Claude Code, OpenCode": path.join(home, ".claude", "skills"),
		"Codex, OpenCode": path.join(home, ".agents", "skills"),
		"Antigravity": path.join(home, ".gemini", "config", "skills"),
	};
	for (const [agents, directory] of Object.entries(targets)) {
		const link = path.join(directory, "portkeeper");
		fs.mkdirSync(directory, { recursive: true });
		const current = fs.lstatSync(link, { throwIfNoEntry: false });
		if (current && !current.isSymbolicLink()) {
			warn(`!  ${agents} : ${link} existe déjà et n'est pas un lien, je n'y touche pas`);
			process.exitCode = 1;
			continue;
		}
		if (current) fs.unlinkSync(link);
		fs.symlinkSync(SKILL_DIR, link, "junction"); // junction : pas besoin d'être admin sous Windows
		console.log(`ok ${agents} : ${link}`);
	}
	const npm = spawnSync("npm link", { shell: true, cwd: SKILL_DIR, encoding: "utf8" });
	if (npm.status === 0) {
		console.log("ok commande « portkeeper » disponible dans le terminal");
	} else {
		warn(`!  commande « portkeeper » non installée (npm link a échoué) :\n${npm.stderr}`);
		process.exitCode = 1;
	}
}

// --- Entrée -----------------------------------------------------------------

async function main() {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			port: { type: "string" },
			dir: { type: "string" },
			desc: { type: "string" },
			adopt: { type: "boolean" },
			json: { type: "boolean" },
			"no-open": { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	const [command, argument] = positionals;
	if (values.help || !command) return console.log(HELP);
	switch (command) {
		// Seul le port sort sur stdout, pour les scripts.
		case "get": return console.log(await get(parseName(argument), { ...values, defaultDir: process.cwd() }));
		case "move": return console.log(await move(parseName(argument)));
		case "free": return console.log(`${argument} libéré (${await free(parseName(argument))})`);
		case "who": return who(parsePort(argument));
		case "list": {
			const rows = await snapshot();
			return values.json ? console.log(JSON.stringify(rows, null, "\t")) : print(rows);
		}
		case "web": return web(!values["no-open"]);
		case "install": return install();
		default: throw new PortkeeperError(`Commande inconnue : ${command}\n\n${HELP}`);
	}
}

main().catch((error) => {
	const expected = error instanceof PortkeeperError || error.code?.startsWith("ERR_PARSE_ARGS");
	console.error(expected ? error.message : error);
	process.exitCode = 1;
});
