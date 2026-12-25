import { url } from "@nuxt/test-utils/e2e";
import { beforeAll, describe, expect, it } from "vitest";
import { rawRequest } from "../fixtures/rawRequest";
import type { RawAnswer } from "../fixtures/rawRequest";
import { setupPlayground } from "./setupPlayground";

// The playground sets nothing for this: it gets the setting from the layer.
describe("built assets", async () => {
	await setupPlayground();

	let asset: string;
	let plain: RawAnswer;

	beforeAll(async () => {
		const page = await rawRequest(url("/"));
		const script = /<script type="module" src="([^"]+\.js)"/.exec(page.text);
		asset = url(script![1]!);
		plain = await rawRequest(asset);
	});

	it.each([
		["br", "gzip, deflate, br, zstd"],
		["gzip", "gzip, deflate"],
	])("are sent as %s to a client that accepts `%s`", async (encoding, accepted) => {
		const answer = await rawRequest(asset, { "accept-encoding": accepted });

		expect(answer.status).toBe(200);
		expect(answer.headers["content-encoding"]).toBe(encoding);
		expect(answer.headers.vary).toMatch(/accept-encoding/i);
		expect(answer.headers["content-type"]).toBe(plain.headers["content-type"]);
		// A strong ETag of its own: this is a file from the build, and not an answer that
		// a plugin compressed. That would have the ETag of the plain file, made weak.
		expect(answer.headers.etag).toMatch(/^"/);
		expect(answer.headers.etag).not.toBe(plain.headers.etag);
		expect(answer.bytes.length).toBeLessThan(plain.bytes.length / 2);
		expect(answer.text).toBe(plain.text);
	});

	it.each([undefined, "identity", "deflate"])(
		"are sent as they are to a client that accepts `%s`",
		async (accepted) => {
			const answer = await rawRequest(asset, accepted ? { "accept-encoding": accepted } : {});

			expect(answer.status).toBe(200);
			expect(answer.headers["content-encoding"]).toBeUndefined();
			expect(answer.bytes.length).toBe(Number(answer.headers["content-length"]));
			expect(answer.text).toBe(plain.text);
		},
	);
});
