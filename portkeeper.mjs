#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const SCRIPT = fileURLToPath(import.meta.url);
const SKILL_DIR = path.dirname(SCRIPT);
const HOME = process.env.PORTKEEPER_HOME ?? path.join(os.homedir(), ".portkeeper");
const REGISTRY = path.join(HOME, "ports.json");
const LOCK = path.join(HOME, "lock");
const LOCK_STALE_MS = 15_000;

const RANGE_START = 10_000;
const RANGE_END = 32_768;
const BROWSER_BLOCKED = new Set([10_080]);
const MAX_PORT = 65_535;
const MAX_DESCRIPTION = 500;

const SEEN_MIN = 1024;
const SEEN_MAX = 49_151;
const DEFAULT_SEEN_DAYS = 30;
const MAX_SEEN_DAYS = 3650;

const HELP = `portkeeper: one stable port per local service

  portkeeper get <project/service>              print its port (reserved the first time)
  portkeeper get <project/service> --port 8765  reserve this exact port
         --adopt                               the program already listening on it IS this service
         --desc "<text>"                       what the service does (replaces the old description)
         --dir <folder>                        project folder (default: current folder)
  portkeeper list [--json]                      reservations (running or not) and other known ports
  portkeeper who <port>                         what uses or reserves this port
  portkeeper move <project/service>             switch to another port
  portkeeper free <project/service>             remove the reservation
  portkeeper discover [--json]                  running services that have no name yet
  portkeeper seen-days [days]                   how long to avoid a port after it was last seen (default: 30)
  portkeeper web [--no-open]                    open the dashboard
         --background                          run it without a window
         --stop                                stop it
  portkeeper startup on|off                     start the dashboard with Windows, without a window
  portkeeper install [--startup|--no-startup]   link the skill into Claude Code, Codex, OpenCode, Antigravity
  portkeeper uninstall                          remove everything except your list of ports`;

class PortkeeperError extends Error {}

const now = () => new Date().toISOString();
const warn = (message) => console.error(message);
const run = (file, args) =>
	execFileSync(file, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });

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
		throw new PortkeeperError(`Unreadable registry, fix it or rename it: ${REGISTRY}`);
	}
}

async function update(change) {
	const start = Date.now();
	for (;;) {
		try {
			fs.mkdirSync(HOME, { recursive: true });
			fs.mkdirSync(LOCK);
			break;
		} catch (error) {
			const waited = Date.now() - start;
			const denied = ["EACCES", "EPERM", "EROFS"].includes(error.code);
			if (denied && waited > 2000) {
				throw new PortkeeperError(`Not allowed to write to ${HOME}. Sandboxed agent: run this command again outside the sandbox.`);
			}
			if (!denied && error.code !== "EEXIST") throw error;
			if (waited > LOCK_STALE_MS * 2) throw new PortkeeperError(`Registry is locked: ${LOCK}`);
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

function describe(name, command = "") {
	const base = name.replace(/\.exe$/i, "");
	if (!/^(python|pythonw|py|node|bun|deno|java|javaw|ruby|php)[\d.]*$/i.test(base)) return base;
	const args = (command.match(/"[^"]*"|\S+/g) ?? []).slice(1).map((arg) => arg.replaceAll('"', ""));
	const flag = args.findIndex((arg) => arg === "-m" || arg === "-jar");
	const target = flag >= 0 ? args[flag + 1] : args.find((arg) => /\.(m?[jt]s|cjs|py|rb|php)$/i.test(arg));
	if (!target) return base;
	return `${base} ${target.split(/[\\/]+/).filter(Boolean).slice(-2).join("/")}`;
}

function scriptPath(command) {
	const args = (command.match(/"[^"]*"|\S+/g) ?? []).slice(1).map((arg) => arg.replaceAll('"', ""));
	return args.find((arg) => /^[a-z]:[\\/].*\.(m?[jt]s|cjs|py|rb|php|jar)$/i.test(arg));
}

function scanPorts() {
	const pids = new Map();
	for (const line of run("netstat", ["-ano"]).split(/\r?\n/)) {
		const match = line.match(/^\s*TCP\s+\S+:(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s+\S+\s+(\d+)/);
		if (match && !pids.has(Number(match[1]))) pids.set(Number(match[1]), Number(match[2]));
	}
	const script = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine,ExecutablePath | ConvertTo-Json -Compress";
	const processes = new Map(JSON.parse(run("powershell", ["-NoProfile", "-Command", script])).map((p) => [p.ProcessId, p]));
	return [...pids].map(([port, pid]) => {
		const found = processes.get(pid);
		if (!found) return { port, pid, program: "unknown", path: null };
		return { port, pid, program: describe(found.Name, found.CommandLine ?? ""), path: scriptPath(found.CommandLine ?? "") ?? found.ExecutablePath };
	});
}

function nameContainers(listeners) {
	const docker = listeners.filter((l) => /docker|wslrelay/i.test(l.program));
	if (docker.length === 0) return;
	const result = spawnSync("docker", ["ps", "--format", '{{.Names}}\t{{.Ports}}\t{{.Label "com.docker.compose.project.working_dir"}}'], { encoding: "utf8", timeout: 4000, windowsHide: true });
	if (result.status !== 0) return;
	for (const line of result.stdout.split(/\r?\n/)) {
		const [name, ports = "", folder] = line.split("\t");
		for (const [, first, last] of ports.matchAll(/:(\d+)(?:-(\d+))?->/g)) {
			for (const l of docker) {
				if (l.port >= Number(first) && l.port <= Number(last ?? first)) Object.assign(l, { program: `docker ${name}`, path: folder || null });
			}
		}
	}
}

function scan() {
	let listeners;
	try {
		listeners = scanPorts();
	} catch (error) {
		throw new PortkeeperError(`Could not list the open ports: ${error.message}`);
	}
	nameContainers(listeners);
	return new Map(listeners.map((l) => [l.port, l]));
}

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

const ownerOf = (registry, port) => Object.keys(registry.services).find((name) => registry.services[name].port === port);

function remember(registry, listeners) {
	for (const { port, program } of listeners.values()) {
		const owner = ownerOf(registry, port);
		if (owner) registry.services[owner].lastSeen = now();
		else if (port >= SEEN_MIN && port <= SEEN_MAX) registry.seen[port] = { program, lastSeen: now() };
	}
	const limit = Date.now() - (registry.seenDays ?? DEFAULT_SEEN_DAYS) * 86_400_000;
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
	throw new PortkeeperError("No free port found.");
}

function parseName(value) {
	const name = value?.toLowerCase();
	if (!name || !/^[\p{L}\d._-]+(\/[\p{L}\d._-]+)?$/u.test(name)) {
		throw new PortkeeperError("Expected a name like project/service, for example shop/web");
	}
	return name;
}

function parsePort(value) {
	const port = Number(value);
	if (!/^\d+$/.test(value ?? "") || port < 1 || port > MAX_PORT) throw new PortkeeperError(`Invalid port: ${value}`);
	return port;
}

function parseDescription(value) {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.trim().length > MAX_DESCRIPTION) {
		throw new PortkeeperError(`The description must be text, ${MAX_DESCRIPTION} characters at most.`);
	}
	return value.trim();
}

function mustExist(registry, name) {
	if (!Object.hasOwn(registry.services, name)) throw new PortkeeperError(`No reservation for ${name}. See: portkeeper list`);
	return registry.services[name];
}

async function get(name, options) {
	const listeners = scan();
	const description = parseDescription(options.desc);
	const wanted = options.port === undefined ? undefined : parsePort(options.port);
	return update(async (registry) => {
		remember(registry, listeners);
		if (options.offer && !registry.discoverOffered) {
			registry.discoverOffered = true;
			const count = unnamed(registry, listeners).found.length;
			if (count > 0) warn(`First use: ${count} running services have no name. Ask the user if you should name them all, then run: portkeeper discover`);
		}
		const existing = Object.hasOwn(registry.services, name) ? registry.services[name] : undefined;
		if (existing && (wanted === undefined || wanted === existing.port)) {
			existing.description = description ?? existing.description;
			if (options.dir) existing.dir = path.resolve(options.dir);
			const user = listeners.get(existing.port);
			if (user) warn(`Already listening on ${existing.port}: ${user.program} (pid ${user.pid}). If that is not ${name}: portkeeper move ${name}`);
			else if (!(await canBind(existing.port))) warn(`${existing.port} is blocked by Windows. To change it: portkeeper move ${name}`);
			return existing.port;
		}
		if (wanted !== undefined) {
			const owner = ownerOf(registry, wanted);
			if (owner) throw new PortkeeperError(`${wanted} is reserved by ${owner}. Without --port, portkeeper picks a free one.`);
			const user = listeners.get(wanted);
			if (user && !options.adopt) {
				throw new PortkeeperError(`${wanted} is used by ${user.program} (pid ${user.pid}). If that is ${name}, add --adopt.`);
			}
			if (!user && !(await canBind(wanted))) throw new PortkeeperError(`${wanted} is blocked by Windows.`);
			if (!user && registry.seen[wanted]) warn(`Warning: ${registry.seen[wanted].program} has used ${wanted} before.`);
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
		warn(`${name}: ${service.port} -> ${next}. Remember to update its config.`);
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

const STATES = { online: "online", offline: "offline", unreserved: "online, not reserved", seen: "offline, not reserved" };

function print(rows) {
	for (const row of rows) {
		const detail = [row.program, row.pid && `pid ${row.pid}`, row.dir, row.description].filter(Boolean).join("  ");
		console.log(`${String(row.port).padStart(5)}  ${STATES[row.state].padEnd(21)}  ${(row.name ?? "-").padEnd(26)}  ${detail}`);
	}
}

function unnamed(registry, listeners) {
	const windows = `${process.env.SystemRoot ?? "C:\\Windows"}\\`.toLowerCase();
	const found = [];
	const skipped = [];
	for (const listener of [...listeners.values()].sort((a, b) => a.port - b.port)) {
		if (ownerOf(registry, listener.port)) continue;
		const isDocker = listener.program.startsWith("docker ");
		const isWindows = !isDocker && (!listener.path || listener.path.toLowerCase().startsWith(windows));
		(isWindows || listener.port > SEEN_MAX ? skipped : found).push(listener);
	}
	return { found, skipped };
}

async function discover(json) {
	const listeners = scan();
	const { found, skipped } = await update((registry) => {
		remember(registry, listeners);
		registry.discoverOffered = true;
		return unnamed(registry, listeners);
	});
	if (json) return console.log(JSON.stringify(found, null, "\t"));
	console.log(found.length ? `${found.length} running services have no name:\n` : "Every running service has a name.");
	for (const { port, program, pid, path: where } of found) {
		console.log(`${String(port).padStart(5)}  ${program.padEnd(34)}  pid ${String(pid).padEnd(6)}  ${where ?? ""}`);
	}
	if (skipped.length) console.log(`\nSkipped (Windows, protected, or a port that changes at every start): ${skipped.map((l) => `${l.port} ${l.program}`).join(", ")}`);
	if (found.length) console.log('\nTo name one:\n  portkeeper get <project>/<service> --port <port> --adopt --dir <folder> --desc "<what it does>"');
}

async function seenDays(value) {
	if (value === undefined) return load().seenDays ?? DEFAULT_SEEN_DAYS;
	if (!/^\d+$/.test(value) || Number(value) > MAX_SEEN_DAYS) throw new PortkeeperError(`Expected a number of days between 0 and ${MAX_SEEN_DAYS}.`);
	return update((registry) => (registry.seenDays = Number(value)));
}

async function who(port) {
	const rows = (await snapshot()).filter((row) => row.port === port);
	if (rows.length > 0) print(rows);
	else console.log((await canBind(port)) ? `${port} is free` : `${port} is blocked by Windows`);
}

const WEB_NAME = "portkeeper/web";
const WEB_HEADER = "x-portkeeper";
const MAX_BODY = 10_000;

function blockedRanges() {
	try {
		const output = run("netsh", ["int", "ipv4", "show", "excludedportrange", "protocol=tcp"]);
		return [...output.matchAll(/^\s*(\d+)\s+(\d+)\s*\*?\s*$/gm)].map((m) => [Number(m[1]), Number(m[2])]);
	} catch {
		return [];
	}
}

const ACTIONS = {
	reserve: ({ name, port, description }) => get(parseName(name), { port: String(port), adopt: true, desc: description }),
	describe: ({ name, description }) => describeService(parseName(name), description),
	move: ({ name }) => move(parseName(name)),
	free: ({ name }) => free(parseName(name)),
};

async function readJson(request) {
	let text = "";
	for await (const chunk of request) {
		text += chunk;
		if (text.length > MAX_BODY) throw new PortkeeperError("Request too long.");
	}
	try {
		return Object(JSON.parse(text));
	} catch {
		throw new PortkeeperError("Invalid JSON.");
	}
}

async function handle(request, response, port) {
	const reply = (status, body) => {
		response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
		response.end(JSON.stringify(body));
	};
	const hosts = [`localhost:${port}`, `127.0.0.1:${port}`];
	const { host, origin } = request.headers;
	if (!hosts.includes(host) || (origin && !hosts.some((h) => origin === `http://${h}`))) return reply(403, { error: "Access denied." });

	if (request.method === "GET" && request.url === "/") {
		response.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "frame-ancestors 'none'", [WEB_HEADER]: "1" });
		return response.end(fs.readFileSync(path.join(SKILL_DIR, "web.html")));
	}
	if (request.method === "GET" && request.url === "/api/ports") {
		return reply(200, { rows: await snapshot(), blocked: blockedRanges(), range: [RANGE_START, RANGE_END - 1] });
	}
	const action = request.url.match(/^\/api\/(\w+)$/)?.[1];
	if (request.method === "POST" && Object.hasOwn(ACTIONS, action ?? "")) {
		if (!request.headers["content-type"]?.startsWith("application/json")) return reply(415, { error: "JSON expected." });
		return reply(200, { port: await ACTIONS[action](await readJson(request)) });
	}
	return reply(404, { error: "Not found." });
}

function openBrowser(url) {
	spawn("cmd", ["/c", "start", "", url], { stdio: "ignore", detached: true, windowsHide: true }).on("error", () => {}).unref();
}

const isDashboard = (port) => fetch(`http://127.0.0.1:${port}/`).then((r) => r.headers.has(WEB_HEADER), () => false);

async function webInBackground(open) {
	const port = await get(WEB_NAME, { dir: SKILL_DIR });
	const url = `http://localhost:${port}`;
	if (!(await isDashboard(port))) {
		spawn(process.execPath, [SCRIPT, "web", "--no-open"], { cwd: SKILL_DIR, detached: true, stdio: "ignore", windowsHide: true }).unref();
		const limit = Date.now() + 20_000;
		while (!(await isDashboard(port))) {
			if (Date.now() > limit) throw new PortkeeperError("The dashboard did not start. Run portkeeper web to see why.");
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
	}
	console.log(`Dashboard running in the background: ${url}  (to stop it: portkeeper web --stop)`);
	if (open) openBrowser(url);
}

async function stopWeb() {
	const port = load().services[WEB_NAME]?.port;
	if (!port || !(await isDashboard(port))) return console.log("The dashboard is not running.");
	process.kill(scan().get(port).pid);
	console.log("Dashboard stopped.");
}

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_NAME = "Portkeeper";
const RUN_MAX = 260;

async function startup(state) {
	if (state === "off") {
		const removed = spawnSync("reg", ["delete", RUN_KEY, "/v", RUN_NAME, "/f"], { windowsHide: true }).status === 0;
		return console.log(removed ? "The dashboard no longer starts with Windows." : "The dashboard was not set to start with Windows.");
	}
	if (state !== "on") throw new PortkeeperError("Expected: portkeeper startup on, or portkeeper startup off");
	const command = `conhost.exe --headless "${process.execPath}" "${SCRIPT}" web --no-open`;
	if (command.length > RUN_MAX) throw new PortkeeperError("The path of this folder is too long to start with Windows. Move it somewhere shorter.");
	run("reg", ["add", RUN_KEY, "/v", RUN_NAME, "/t", "REG_SZ", "/d", command, "/f"]);
	console.log("ok the dashboard starts with Windows, without a window (to undo: portkeeper startup off)");
	await webInBackground(false);
}

async function web(open) {
	const port = await get(WEB_NAME, { dir: SKILL_DIR });
	const url = `http://localhost:${port}`;
	const server = http.createServer((request, response) => {
		handle(request, response, port).catch((error) => {
			if (!(error instanceof PortkeeperError)) console.error(error);
			response.writeHead(error instanceof PortkeeperError ? 400 : 500, { "content-type": "application/json; charset=utf-8" });
			response.end(JSON.stringify({ error: error instanceof PortkeeperError ? error.message : "Internal error, see the terminal." }));
		});
	});
	try {
		await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
		console.log(`Dashboard: ${url}  (Ctrl+C to stop)`);
	} catch (error) {
		if (!(await isDashboard(port))) throw new PortkeeperError(`Could not open ${port} (${error.code}). Change its port: portkeeper move ${WEB_NAME}`);
		console.log(`Dashboard already running: ${url}`);
	}
	if (open) openBrowser(url);
}

async function askStartup() {
	const prompt = createInterface({ input: process.stdin, output: process.stdout });
	const answer = await prompt.question("\nStart the dashboard with Windows, without a window? [Y/n] ");
	prompt.close();
	return !/^n/i.test(answer.trim());
}

const SKILL_LINKS = {
	"Claude Code, OpenCode": path.join(os.homedir(), ".claude", "skills", "portkeeper"),
	"Codex, OpenCode": path.join(os.homedir(), ".agents", "skills", "portkeeper"),
	"Antigravity": path.join(os.homedir(), ".gemini", "config", "skills", "portkeeper"),
};

const npm = (command) => spawnSync(`npm ${command}`, { shell: true, cwd: SKILL_DIR, encoding: "utf8", windowsHide: true });

function npmPackage() {
	const root = npm("root -g").stdout?.trim();
	return root ? fs.lstatSync(path.join(root, "portkeeper"), { throwIfNoEntry: false }) : undefined;
}

function linkCommand() {
	const existing = npmPackage();
	if (existing && !existing.isSymbolicLink()) return "another npm package named portkeeper is installed. Run npm rm -g portkeeper, then install again";
	const result = npm("link");
	if (result.status !== 0) return `npm link failed:\n${result.stderr}`;
	fs.rmSync(path.join(npm("prefix -g").stdout.trim(), "portkeeper.ps1"), { force: true });
	return null;
}

async function uninstall() {
	await startup("off");
	await stopWeb();
	for (const link of Object.values(SKILL_LINKS)) {
		if (!fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
		fs.unlinkSync(link);
		console.log(`removed ${link}`);
	}
	if (npmPackage()?.isSymbolicLink() && npm("rm -g portkeeper").status === 0) console.log("removed the portkeeper command");
	console.log(`\nYour list of ports is still in ${HOME}. Delete that folder and ${SKILL_DIR} to remove everything.`);
}

async function install(wanted) {
	for (const [agents, link] of Object.entries(SKILL_LINKS)) {
		fs.mkdirSync(path.dirname(link), { recursive: true });
		const current = fs.lstatSync(link, { throwIfNoEntry: false });
		if (current && !current.isSymbolicLink()) {
			warn(`!  ${agents}: ${link} already exists and is not a link, left untouched`);
			process.exitCode = 1;
			continue;
		}
		if (current) fs.unlinkSync(link);
		fs.symlinkSync(SKILL_DIR, link, "junction");
		console.log(`ok ${agents}: ${link}`);
	}
	const problem = linkCommand();
	if (problem) {
		warn(`!  the portkeeper command was not installed: ${problem}`);
		process.exitCode = 1;
	} else {
		console.log("ok the portkeeper command is available in your terminal");
	}
	if (wanted ?? (process.stdin.isTTY && (await askStartup()))) await startup("on");
	else if (wanted === undefined && !process.stdin.isTTY) console.log("To start the dashboard with Windows, without a window: portkeeper startup on");
	const count = unnamed(load(), scan()).found.length;
	if (count > 0) console.log(`\n${count} running services have no name yet. Ask your agent: "use portkeeper to name all my running ports"`);
}

async function main() {
	if (process.platform !== "win32") throw new PortkeeperError("Portkeeper only runs on Windows for now.");
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			port: { type: "string" },
			dir: { type: "string" },
			desc: { type: "string" },
			adopt: { type: "boolean" },
			json: { type: "boolean" },
			"no-open": { type: "boolean" },
			background: { type: "boolean" },
			stop: { type: "boolean" },
			startup: { type: "boolean" },
			"no-startup": { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	const [command, argument] = positionals;
	if (values.help || !command) return console.log(HELP);
	switch (command) {
		case "get": return console.log(await get(parseName(argument), { ...values, defaultDir: process.cwd(), offer: true }));
		case "move": return console.log(await move(parseName(argument)));
		case "free": return console.log(`${argument} freed (${await free(parseName(argument))})`);
		case "who": return who(parsePort(argument));
		case "list": {
			const rows = await snapshot();
			return values.json ? console.log(JSON.stringify(rows, null, "\t")) : print(rows);
		}
		case "discover": return discover(values.json);
		case "seen-days": return console.log(await seenDays(argument));
		case "web": {
			if (values.stop) return stopWeb();
			return values.background ? webInBackground(!values["no-open"]) : web(!values["no-open"]);
		}
		case "startup": return startup(argument);
		case "install": return install(values["no-startup"] ? false : values.startup);
		case "uninstall": return uninstall();
		default: throw new PortkeeperError(`Unknown command: ${command}\n\n${HELP}`);
	}
}

main().catch((error) => {
	const expected = error instanceof PortkeeperError || error.code?.startsWith("ERR_PARSE_ARGS");
	console.error(expected ? error.message : error);
	process.exitCode = 1;
});
