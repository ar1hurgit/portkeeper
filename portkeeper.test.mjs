// Teste la vraie commande, avec un registre temporaire et de vrais ports ouverts.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("portkeeper.mjs", import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "portkeeper-"));
let home;
let count = 0;

beforeEach(() => {
	home = path.join(root, String(count++));
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

const portkeeper = (...args) =>
	new Promise((resolve) => {
		execFile(process.execPath, [CLI, ...args], { env: { ...process.env, PORTKEEPER_HOME: home } }, (error, stdout, stderr) =>
			resolve({ code: error?.code ?? 0, out: stdout.trim(), err: stderr.trim() }));
	});

async function listen(t) {
	const server = net.createServer();
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	return server.address().port;
}

test("un service garde son port, même éteint", async () => {
	const first = await portkeeper("get", "app/web");
	assert.match(first.out, /^\d+$/);
	assert.equal((await portkeeper("get", "app/web")).out, first.out);
	const row = JSON.parse((await portkeeper("list", "--json")).out).find((r) => r.name === "app/web");
	assert.equal(row.state, "offline");
});

test("des agents en parallèle reçoivent tous un port différent", async () => {
	const results = await Promise.all(Array.from({ length: 8 }, (_, i) => portkeeper("get", `app/s${i}`)));
	assert.deepEqual(results.map((r) => r.code), Array(8).fill(0));
	assert.equal(new Set(results.map((r) => r.out)).size, 8);
	assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(home, "ports.json"), "utf8")).services).length, 8);
});

test("un port réservé par un service éteint est refusé aux autres", async () => {
	const { out } = await portkeeper("get", "app/web");
	const other = await portkeeper("get", "autre/web", "--port", out);
	assert.equal(other.code, 1);
	assert.match(other.err, /réservé par app\/web/);
});

test("un port occupé demande --adopt", async (t) => {
	const port = String(await listen(t));
	assert.equal((await portkeeper("get", "app/web", "--port", port)).code, 1);
	assert.equal((await portkeeper("get", "app/web", "--port", port, "--adopt")).out, port);
	assert.match((await portkeeper("who", port)).out, /en ligne\s+app\/web\s+node/);
});

test("un registre abîmé n'est jamais écrasé", async () => {
	fs.mkdirSync(home, { recursive: true });
	fs.writeFileSync(path.join(home, "ports.json"), "{oups");
	assert.equal((await portkeeper("get", "app/web")).code, 1);
	assert.equal(fs.readFileSync(path.join(home, "ports.json"), "utf8"), "{oups");
});

test("le site réserve et libère, mais refuse les autres sites", async (t) => {
	const occupied = await listen(t);
	const child = spawn(process.execPath, [CLI, "web", "--no-open"], { env: { ...process.env, PORTKEEPER_HOME: home } });
	t.after(() => child.kill());
	const url = await new Promise((resolve) => child.stdout.on("data", (data) => resolve(String(data).match(/http:\S+/)[0])));
	const post = (action, body, headers = {}) =>
		fetch(`${url}/api/${action}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
	const find = async () => (await (await fetch(`${url}/api/ports`)).json()).rows.find((r) => r.port === occupied);

	assert.equal((await post("reserve", { name: "app/web", port: occupied }, { origin: "http://mechant.test" })).status, 403);
	assert.equal((await post("reserve", { name: "app/web", port: occupied }, { "content-type": "text/plain" })).status, 415);
	assert.equal((await find()).state, "unreserved");
	assert.equal((await post("reserve", { name: "app/web", port: occupied })).status, 200);
	assert.equal((await find()).name, "app/web");
	assert.equal((await post("free", { name: "app/web" })).status, 200);
	assert.equal((await find()).state, "unreserved");
	assert.equal((await post("free", { name: "app/web" })).status, 400);
});

test("la description reste tant qu'on ne la remplace pas", async () => {
	const description = async () => JSON.parse((await portkeeper("list", "--json")).out).find((r) => r.name === "app/web").description;
	await portkeeper("get", "app/web", "--desc", "Le site");
	await portkeeper("get", "app/web");
	await portkeeper("move", "app/web");
	assert.equal(await description(), "Le site");
	await portkeeper("get", "app/web", "--desc", "La boutique");
	assert.equal(await description(), "La boutique");
});
