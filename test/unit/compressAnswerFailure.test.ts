import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp, defineEventHandler, toNodeListener } from "h3";
import { expect, it, vi } from "vitest";
import { compressAnswer } from "../../server/utils/compressAnswer";
import { rawRequest } from "../fixtures/rawRequest";

// In a file of its own, because the mock is for the whole file.
vi.mock("node:zlib", async (importOriginal) => {
	const fail = (...args: unknown[]) => (args.at(-1) as (error: Error) => void)(new Error("no memory"));

	return { ...(await importOriginal<typeof import("node:zlib")>()), brotliCompress: fail, gzip: fail };
});

it.each(["br", "gzip"])(
	"sends the plain answer when %s fails, and lets later hooks run",
	async (encoding) => {
		const text = "The same words, again and again. ".repeat(200);
		const app = createApp({
			onBeforeResponse: async (event, answer) => {
				// A rejection here would be reported as an error and would stop the next line.
				await compressAnswer(event, answer);
				event.node.res.setHeader("x-later-hook", "ran");
			},
		});
		app.use(
			defineEventHandler((event) => {
				event.node.res.setHeader("ETag", '"v1"');

				return text;
			}),
		);
		const server = createServer(toNodeListener(app));
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

		try {
			const { port } = server.address() as AddressInfo;
			const answer = await rawRequest(`http://127.0.0.1:${port}/`, { "accept-encoding": encoding });

			expect(answer.status).toBe(200);
			expect(answer.headers["x-later-hook"]).toBe("ran");
			expect(answer.headers["content-encoding"]).toBeUndefined();
			expect(answer.headers.etag).toBe('"v1"');
			expect(answer.text).toBe(text);
		} finally {
			server.closeAllConnections();
			server.close();
		}
	},
);
