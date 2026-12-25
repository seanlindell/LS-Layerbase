import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { url } from "@nuxt/test-utils/e2e";
import { describe, expect, it } from "vitest";
import { rawRequest } from "../fixtures/rawRequest";
import { setupPlayground } from "./setupPlayground";

const BROWSER = { "accept-encoding": "gzip, deflate, br, zstd" };

describe("defineCompressionPlugin in a built app", async () => {
	await setupPlayground();

	it.each(["br", "gzip"])("sends a page and a JSON answer as %s", async (encoding) => {
		for (const path of ["/", "/api/compression/list"]) {
			const plain = await rawRequest(url(path));
			const answer = await rawRequest(url(path), { "accept-encoding": encoding });

			expect(plain.headers["content-encoding"]).toBeUndefined();
			expect(plain.headers.vary).toMatch(/accept-encoding/i);
			expect(answer.headers["content-encoding"]).toBe(encoding);
			expect(answer.headers["content-type"]).toBe(plain.headers["content-type"]);
			expect(answer.bytes.length).toBeLessThan(plain.bytes.length);
			expect(answer.text.length).toBe(plain.text.length);
		}
	});

	it("leaves out the paths in `exclude`", async () => {
		const answer = await rawRequest(url("/notes"), BROWSER);

		expect(answer.status).toBe(200);
		expect(answer.bytes.length).toBeGreaterThan(1024);
		expect(answer.headers["content-encoding"]).toBeUndefined();
	});

	it("keeps an answer readable for a `$fetch` inside the server", async () => {
		const answer = await rawRequest(url("/api/compression/internal"), BROWSER);

		expect(JSON.parse(answer.text)).toEqual({ count: 500 });
	});

	it("sends each message of an event stream at once", async () => {
		const abort = new AbortController();
		const response = await fetch(url("/api/compression/stream"), {
			headers: BROWSER,
			signal: abort.signal,
		});
		const first = await response.body!.getReader().read();
		abort.abort();

		expect(response.headers.get("content-encoding")).toBeNull();
		expect(new TextDecoder().decode(first.value)).toContain("first");
	});
});

describe("an app that does not call it", () => {
	it("gets no server code that runs by itself from the layer", () => {
		// Nitro runs what it finds in `plugins`, `middleware`, `routes` and `api` of a
		// layer. Functions in `utils` do nothing until an app calls them.
		const server = fileURLToPath(new URL("../../server", import.meta.url));
		expect(readdirSync(server)).toEqual(["utils"]);
	});
});
