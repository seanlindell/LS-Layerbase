import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { createApp, createEventStream, defineEventHandler, sendStream, toNodeListener } from "h3";
import type { EventHandler } from "h3";
import { afterEach, describe, expect, it } from "vitest";
import {
	compressAnswer,
	isExcludedFromCompression,
	pickContentEncoding,
} from "../../server/utils/compressAnswer";
import type { CompressionOptions } from "../../server/utils/compressAnswer";
import { rawRequest } from "../fixtures/rawRequest";

const TEXT = "The same words, again and again. ".repeat(200);
const LIST = Array.from({ length: 200 }, (_, id) => ({ id, title: `Note ${id}` }));
const BROWSER = { "accept-encoding": "gzip, deflate, br, zstd" };

let server: Server | undefined;

/** Serves one handler over real HTTP, as Nitro does, and gives its address. */
async function serve(handler: EventHandler, options?: CompressionOptions): Promise<string> {
	const app = createApp({ onBeforeResponse: (event, answer) => compressAnswer(event, answer, options) });
	app.use(handler);
	server = createServer(toNodeListener(app));
	await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));

	return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

/** A handler that answers with these headers, this status and this body. */
function answerWith(body: unknown, headers: Record<string, string> = {}, status = 200): EventHandler {
	return defineEventHandler((event) => {
		event.node.res.statusCode = status;
		for (const [name, value] of Object.entries(headers)) event.node.res.setHeader(name, value);

		return body;
	});
}

afterEach(() => {
	server?.closeAllConnections();
	server?.close();
	server = undefined;
});

describe("pickContentEncoding", () => {
	it.each([
		["gzip, deflate, br, zstd", "br"],
		["gzip, deflate", "gzip"],
		["GZIP", "gzip"],
		["br;q=0.5, gzip;q=0.8", "gzip"],
		["br;q=0.8, gzip;q=0.8", "br"],
		["br;q=0, gzip", "gzip"],
		["br; q=0 , gzip ; q=0", null],
		["*", "br"],
		["*;q=0.5, br;q=0", "gzip"],
		["gzip, *;q=0", "gzip"],
		["identity, gzip;q=0.5", null],
		["identity;q=0.5, gzip", "gzip"],
		["*, br;q=0.5, gzip;q=0.5", null],
		["*, br;q=0.5, gzip;q=0.5, identity;q=0", "br"],
		["br;q=high, gzip;q=2", null],
		["br;q=", null],
		["deflate, zstd", null],
		["identity", null],
		["", null],
		[undefined, null],
	])("%s gives %s", (header, expected) => {
		expect(pickContentEncoding(header)).toBe(expected);
	});
});

describe("isExcludedFromCompression", () => {
	it.each([
		["/account", true],
		["/account/", true],
		["/account/_payload.json", true],
		["/Account", true],
		["/%61ccount", true],
		["//account", true],
		["/accounts", false],
		["/", false],
		["/%zz", true],
	])("`/account` leaves out %s: %s", (path, expected) => {
		expect(isExcludedFromCompression(path, ["/account"])).toBe(expected);
	});

	it.each([/^\/search$/, /^\/Search$/, /^\/search$/i, /^\/search$/gy])(
		"ignores case for the RegExp %s, as the router does",
		(entry) => {
			for (const path of ["/search", "/Search", "/SEARCH", "/search/"]) {
				expect(isExcludedFromCompression(path, [entry])).toBe(true);
			}
			expect(isExcludedFromCompression("/research", [entry])).toBe(false);
		},
	);

	it("tests a RegExp against the path without the base path, each time from the start", () => {
		const exclude = [/^\/reports\/\d+$/g];
		for (let call = 0; call < 3; call++) {
			expect(isExcludedFromCompression("/app/reports/7", exclude, "/app/")).toBe(true);
		}
		expect(isExcludedFromCompression("/app/reports", exclude, "/app/")).toBe(false);
	});
});

describe("compressAnswer", () => {
	it.each(["br", "gzip"])("compresses HTML with %s", async (encoding) => {
		const answer = await rawRequest(await serve(answerWith(TEXT)), { "accept-encoding": encoding });

		expect(answer.headers).toMatchObject({
			"content-encoding": encoding,
			"content-type": "text/html",
			vary: "Accept-Encoding",
			"content-length": String(answer.bytes.length),
		});
		expect(answer.bytes.length).toBeLessThan(TEXT.length / 4);
		expect(answer.text).toBe(TEXT);
	});

	it("compresses an array, an object and an instance of a class as JSON", async () => {
		class Page {
			items = LIST;
		}
		for (const body of [LIST, { items: LIST }, new Page()]) {
			const answer = await rawRequest(await serve(answerWith(body)), BROWSER);
			expect(answer.headers["content-encoding"]).toBe("br");
			expect(answer.headers["content-type"]).toBe("application/json");
			expect(answer.text).toBe(JSON.stringify(body));
			server!.close();
		}
	});

	it("compresses bytes that have a text type, which is how Nuxt sends a page", async () => {
		const type = "text/html;charset=utf-8";
		for (const body of [Buffer.from(TEXT), new TextEncoder().encode(TEXT)]) {
			const answer = await rawRequest(await serve(answerWith(body, { "content-type": type })), BROWSER);
			expect(answer.headers["content-encoding"]).toBe("br");
			expect(answer.headers["content-type"]).toBe(type);
			expect(answer.text).toBe(TEXT);
			server!.close();
		}
	});

	it("keeps the status and the content type of the handler", async () => {
		const type = "application/problem+json; charset=utf-8";
		const answer = await rawRequest(await serve(answerWith(LIST, { "content-type": type }, 422)), BROWSER);

		expect(answer.status).toBe(422);
		expect(answer.headers["content-type"]).toBe(type);
		expect(answer.headers["content-encoding"]).toBe("br");
	});

	it("sets `Vary` also for a client that gets the plain answer", async () => {
		const answer = await rawRequest(await serve(answerWith(LIST)));

		expect(answer.headers["content-encoding"]).toBeUndefined();
		expect(answer.headers.vary).toBe("Accept-Encoding");
		expect(answer.text).toBe(JSON.stringify(LIST));
	});

	it.each([
		["Cookie", "Cookie, Accept-Encoding"],
		["accept-encoding, Cookie", "accept-encoding, Cookie"],
		["*", "*"],
	])("adds to `Vary: %s` once", async (vary, expected) => {
		const answer = await rawRequest(await serve(answerWith(TEXT, { vary })), BROWSER);

		expect(answer.headers["content-encoding"]).toBe("br");
		expect(answer.headers.vary).toBe(expected);
	});

	it("replaces a `Content-Length` that counted the plain bytes", async () => {
		const handler = answerWith(TEXT, { "content-length": String(TEXT.length) });
		const answer = await rawRequest(await serve(handler), BROWSER);

		expect(answer.headers["content-length"]).toBe(String(answer.bytes.length));
		expect(answer.text).toBe(TEXT);
	});

	it.each([
		['"v1"', 'W/"v1"'],
		['W/"v1"', 'W/"v1"'],
	])(
		"sends the ETag %s as %s with other bytes, and unchanged with the plain ones",
		async (etag, expected) => {
			const url = await serve(answerWith(TEXT, { etag }));

			expect((await rawRequest(url, BROWSER)).headers.etag).toBe(expected);
			expect((await rawRequest(url)).headers.etag).toBe(etag);
		},
	);

	it("does not stop the thread that answers requests while it compresses", async () => {
		const big = Array.from({ length: 60_000 }, (_, id) => `Row ${id * 7919}`).join("\n");
		let turns = 0;
		const app = createApp({
			onBeforeResponse: async (event, answer) => {
				let done = false;
				const count = () => {
					turns++;
					if (!done) setImmediate(count);
				};
				setImmediate(count);
				await compressAnswer(event, answer);
				done = true;
				// With a synchronous compressor nothing else runs before this line.
				event.node.res.setHeader("x-turns", String(turns));
			},
		});
		app.use(answerWith(big));
		server = createServer(toNodeListener(app));
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as AddressInfo).port;

		const answer = await rawRequest(`http://127.0.0.1:${port}/`, BROWSER);
		expect(answer.text).toBe(big);
		expect(Number(answer.headers["x-turns"])).toBeGreaterThan(0);
	});
});

describe("answers that compressAnswer leaves alone", () => {
	/** Sends the same request to a server with and to one without the plugin's hook. */
	async function expectUntouched(
		handler: EventHandler,
		request: { headers?: Record<string, string>; method?: string } = {},
		options?: CompressionOptions,
	) {
		const headers = { ...BROWSER, ...request.headers };
		const withHook = await rawRequest(await serve(handler, options), headers, request.method);
		server!.close();

		const app = createApp();
		app.use(handler);
		server = createServer(toNodeListener(app));
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as AddressInfo).port;
		const without = await rawRequest(`http://127.0.0.1:${port}/`, headers, request.method);

		delete withHook.headers.date;
		delete without.headers.date;
		expect(withHook.status).toBe(without.status);
		expect(withHook.headers).toEqual(without.headers);
		expect(withHook.bytes.equals(without.bytes)).toBe(true);

		return withHook;
	}

	it("a HEAD answer", async () => {
		await expectUntouched(answerWith(TEXT), { method: "HEAD" });
	});

	it("an answer to a Range request, and a 206", async () => {
		await expectUntouched(answerWith(TEXT), { headers: { range: "bytes=0-10" } });
		await expectUntouched(answerWith(TEXT, {}, 206));
		await expectUntouched(answerWith(TEXT, { "content-range": `bytes 0-${TEXT.length - 1}/*` }));
	});

	it.each([204, 304])("a %i", async (status) => {
		const answer = await expectUntouched(answerWith(TEXT, {}, status));
		expect(answer.bytes.length).toBe(0);
	});

	it("an answer without a body", async () => {
		await expectUntouched(answerWith(null));
	});

	it("an answer that has a `Content-Encoding`", async () => {
		const answer = await expectUntouched(answerWith(TEXT, { "content-encoding": "identity" }));
		expect(answer.headers["content-encoding"]).toBe("identity");
	});

	it("`Cache-Control: no-transform`", async () => {
		await expectUntouched(answerWith(LIST, { "cache-control": "private, No-Transform" }));
	});

	it.each(["image/png", "font/woff2", "application/zip", "video/mp4", "application/octet-stream"])(
		"a body of the type %s",
		async (type) => {
			await expectUntouched(answerWith(TEXT, { "content-type": type }));
		},
	);

	it("a small body, by its bytes and not by its characters", async () => {
		await expectUntouched(answerWith("x".repeat(1023)));
		await expectUntouched(answerWith({ ok: true }));
		await expectUntouched(answerWith(TEXT), {}, { minBytes: TEXT.length + 1 });

		const answer = await rawRequest(await serve(answerWith("本".repeat(400))), BROWSER);
		expect(answer.headers["content-encoding"]).toBe("br");
	});

	it("bytes of an unknown or a binary type, a Blob and a web Response", async () => {
		const html = { "content-type": "text/html" };
		await expectUntouched(answerWith(Buffer.from(TEXT)));
		await expectUntouched(answerWith(Buffer.from(TEXT), { "content-type": "image/png" }));
		await expectUntouched(answerWith(new Blob([TEXT], { type: "text/html" })));
		await expectUntouched(defineEventHandler(() => new Response(TEXT, { headers: html })));
	});

	it("a path that the app left out", async () => {
		await expectUntouched(answerWith(TEXT), {}, { exclude: [/^\/$/] });
	});

	it.each<[string, () => EventHandler]>([
		["a Node stream", () => answerWith(Readable.from([TEXT, TEXT]), { "content-type": "text/html" })],
		["a web stream", () => defineEventHandler(() => new Blob([TEXT]).stream())],
		["`sendStream`", () => defineEventHandler((event) => sendStream(event, Readable.from([TEXT])))],
	])("%s", async (_name, handler) => {
		// Each call makes a new stream, because a stream can be read once.
		const answer = await rawRequest(await serve(defineEventHandler((event) => handler()(event))), BROWSER);
		expect(answer.headers["content-encoding"]).toBeUndefined();
		expect(answer.headers.vary).toBeUndefined();
		expect(answer.text).toContain(TEXT);
	});

	it("an event stream: each message arrives before the next one is sent", async () => {
		let sendNext = () => {};
		const url = await serve(
			defineEventHandler((event) => {
				const stream = createEventStream(event);
				void stream.push("first");
				sendNext = () => void stream.push("second").then(() => stream.close());

				return stream.send();
			}),
		);

		const response = await fetch(url, { headers: BROWSER });
		expect(response.headers.get("content-encoding")).toBeNull();
		const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
		// This would wait for ever if the answer were held back until its end.
		expect((await reader.read()).value).toContain("first");
		sendNext();
		expect((await reader.read()).value).toContain("second");
		await reader.cancel();
	});
});
