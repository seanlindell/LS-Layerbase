import { request } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

export interface RawAnswer {
	status: number;
	headers: IncomingHttpHeaders;
	/** The bytes as they were sent. */
	bytes: Buffer;
	/** The body after undoing `Content-Encoding`. */
	text: string;
}

/**
 * A request that shows what was sent. `fetch` adds an `Accept-Encoding` of its own
 * and decodes the answer, so a test of compression cannot use it.
 */
export function rawRequest(
	url: string,
	headers: Record<string, string> = {},
	method: string = "GET",
): Promise<RawAnswer> {
	return new Promise((resolve, reject) => {
		request(url, { method, headers }, (response) => {
			const chunks: Buffer[] = [];
			response.on("error", reject);
			response.on("data", (chunk: Buffer) => chunks.push(chunk));
			response.on("end", () => {
				const bytes = Buffer.concat(chunks);
				resolve({
					status: response.statusCode!,
					headers: response.headers,
					bytes,
					text: decode(bytes, response.headers["content-encoding"]).toString(),
				});
			});
		})
			.on("error", reject)
			.end();
	});
}

function decode(bytes: Buffer, encoding: string | undefined): Buffer {
	if (bytes.length === 0) return bytes;
	if (encoding === "br") return brotliDecompressSync(bytes);
	if (encoding === "gzip") return gunzipSync(bytes);

	return bytes;
}
