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

const urlIn = (output) => output.match(/http:\S+/)[0].replace("localhost", "127.0.0.1");

async function listen(t) {
	const server = net.createServer();
	const listening = () => new Promise((resolve) => {
		server.once("listening", () => resolve(true)).once("error", () => resolve(false));
		server.listen(33_000 + Math.floor(Math.random() * 10_000), "127.0.0.1");
	});
	while (!(await listening()));
	t.after(() => server.close());
	return server.address().port;
}

test("a service keeps its port, even when it is off", async () => {
	const first = await portkeeper("get", "app/web");
	assert.match(first.out, /^\d+$/);
	assert.equal((await portkeeper("get", "app/web")).out, first.out);
	const row = JSON.parse((await portkeeper("list", "--json")).out).find((r) => r.name === "app/web");
	assert.equal(row.state, "offline");
	await portkeeper("get", "app/web", "--dir", root);
	assert.equal(JSON.parse((await portkeeper("list", "--json")).out).find((r) => r.name === "app/web").dir, root);
});

test("agents running in parallel all get a different port", async () => {
	const results = await Promise.all(Array.from({ length: 8 }, (_, i) => portkeeper("get", `app/s${i}`)));
	assert.deepEqual(results.map((r) => r.code), Array(8).fill(0));
	assert.equal(new Set(results.map((r) => r.out)).size, 8);
	assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(home, "ports.json"), "utf8")).services).length, 8);
});

test("a port reserved by a service that is off is refused to others", async () => {
	const { out } = await portkeeper("get", "app/web");
	const other = await portkeeper("get", "other/web", "--port", out);
	assert.equal(other.code, 1);
	assert.match(other.err, /reserved by app\/web/);
});

test("a busy port needs --adopt", async (t) => {
	const port = String(await listen(t));
	assert.equal((await portkeeper("get", "app/web", "--port", port)).code, 1);
	assert.equal((await portkeeper("get", "app/web", "--port", port, "--adopt")).out, port);
	assert.match((await portkeeper("who", port)).out, /online\s+app\/web\s+node/);
});

test("a damaged registry is never overwritten", async () => {
	fs.mkdirSync(home, { recursive: true });
	fs.writeFileSync(path.join(home, "ports.json"), "{oops");
	assert.equal((await portkeeper("get", "app/web")).code, 1);
	assert.equal(fs.readFileSync(path.join(home, "ports.json"), "utf8"), "{oops");
});

test("the dashboard reserves and frees, but refuses other websites", async (t) => {
	const occupied = await listen(t);
	const child = spawn(process.execPath, [CLI, "web", "--no-open"], { env: { ...process.env, PORTKEEPER_HOME: home } });
	t.after(() => child.kill());
	const url = await new Promise((resolve) => child.stdout.on("data", (data) => resolve(urlIn(String(data)))));
	const post = (action, body, headers = {}) =>
		fetch(`${url}/api/${action}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
	const find = async () => (await (await fetch(`${url}/api/ports`)).json()).rows.find((r) => r.port === occupied);

	assert.equal((await post("reserve", { name: "app/web", port: occupied }, { origin: "http://evil.test" })).status, 403);
	assert.equal((await post("reserve", { name: "app/web", port: occupied }, { "content-type": "text/plain" })).status, 415);
	assert.equal((await find()).state, "unreserved");
	assert.equal((await post("reserve", { name: "app/web", port: occupied })).status, 200);
	assert.equal((await find()).name, "app/web");
	assert.equal((await post("free", { name: "app/web" })).status, 200);
	assert.equal((await find()).state, "unreserved");
	assert.equal((await post("free", { name: "app/web" })).status, 400);
});

test("the description stays until it is replaced", async () => {
	const description = async () => JSON.parse((await portkeeper("list", "--json")).out).find((r) => r.name === "app/web").description;
	await portkeeper("get", "app/web", "--desc", "The site");
	await portkeeper("get", "app/web");
	await portkeeper("move", "app/web");
	assert.equal(await description(), "The site");
	await portkeeper("get", "app/web", "--desc", "The shop");
	assert.equal(await description(), "The shop");
});

test("discover lists unnamed services, and the first get offers it only once", async (t) => {
	const port = await listen(t);
	const first = await portkeeper("get", "app/web");
	assert.match(first.err, /portkeeper discover/);
	assert.match(first.out, /^\d+$/);
	assert.doesNotMatch((await portkeeper("get", "app/web")).err, /portkeeper discover/);
	const { out } = await portkeeper("discover");
	assert.ok(out.includes(String(port)));
	await portkeeper("get", "app/api", "--port", String(port), "--adopt");
	assert.ok(!(await portkeeper("discover")).out.includes(String(port)));
});

test("the dashboard runs in the background and stops", async () => {
	const url = urlIn((await portkeeper("web", "--background", "--no-open")).out);
	assert.equal((await fetch(url)).status, 200);
	assert.match((await portkeeper("web", "--stop")).out, /stopped/);
	await assert.rejects(fetch(url));
});

test("seen-days decides how long an unreserved port is remembered", async () => {
	const lastSeen = new Date(Date.now() - 40 * 86_400_000).toISOString();
	fs.mkdirSync(home, { recursive: true });
	fs.writeFileSync(path.join(home, "ports.json"), JSON.stringify({ services: {}, seen: { 12345: { program: "old", lastSeen } } }));
	const isKnown = async () => JSON.parse((await portkeeper("list", "--json")).out).some((r) => r.program === "old");
	assert.equal((await portkeeper("seen-days")).out, "30");
	assert.equal((await portkeeper("seen-days", "60")).out, "60");
	assert.equal(await isKnown(), true);
	await portkeeper("seen-days", "30");
	assert.equal(await isKnown(), false);
	assert.equal((await portkeeper("seen-days", "soon")).code, 1);
});
