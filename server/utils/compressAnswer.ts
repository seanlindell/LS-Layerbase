import { ServerResponse } from "node:http";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import type { H3Event } from "h3";
import { isProtectedPath, normalizeAuthPath } from "./authRules";

export interface CompressionOptions {
	/**
	 * Paths that are never compressed. A string leaves out that path and everything
	 * under it. A `RegExp` is tested against the path, and must cover the
	 * `/_payload.json` under a page itself. Both ignore case, also without the `i`
	 * flag, because the router gives the same page for `/search` and `/Search`.
	 */
	exclude?: readonly (string | RegExp)[];
	/** Bodies smaller than this many bytes are sent as they are. The default is 1024. */
	minBytes?: number;
}

export const DEFAULT_COMPRESSION_MIN_BYTES = 1024;

// The asynchronous functions do their work in Node's thread pool, not on the thread
// that answers requests.
const toBrotli = promisify(brotliCompress);
const toGzip = promisify(gzip);

/** Text that gets smaller. An event stream is text too, but it must never be held back. */
const COMPRESSIBLE_TYPE =
	/^(?:text\/(?!event-stream)[\w.+-]+|application\/(?:json|xml|javascript)|[\w.-]+\/[\w.-]+\+(?:json|xml))$/;

/** 204, 205 and 304 have no body, and 206 is a part of one: its range counts the bytes that were not compressed. */
const UNTOUCHED_STATUS = new Set([204, 205, 206, 304]);

/**
 * The encoding to send for this `Accept-Encoding` header, or null to send the body
 * as it is. The client's `q` values decide; brotli wins a tie, because it is smaller.
 */
export function pickContentEncoding(header: string | undefined): "br" | "gzip" | null {
	const weights = new Map<string, number>();
	for (const part of (header ?? "").toLowerCase().split(",")) {
		const [name, ...parameters] = part.split(";").map((piece) => piece.trim());
		if (!name) continue;

		const q = parameters
			.map((parameter) => /^q\s*=\s*(.*)$/.exec(parameter)?.[1])
			.find((v) => v !== undefined);
		const weight = q === undefined ? 1 : Number(q || Number.NaN);
		// A weight that is not valid is not a permission.
		weights.set(name, weight >= 0 && weight <= 1 ? weight : 0);
	}

	const weightOf = (name: string) => weights.get(name) ?? weights.get("*") ?? 0;
	const best = weightOf("br") >= weightOf("gzip") ? "br" : "gzip";
	const weight = weightOf(best);

	return weight > 0 && weight >= (weights.get("identity") ?? 0) ? best : null;
}

/** True when the app left this path out. A path that cannot be decoded is left out too. */
export function isExcludedFromCompression(
	pathname: string,
	exclude: readonly (string | RegExp)[],
	baseUrl: string = "/",
): boolean {
	if (exclude.length === 0) return false;

	const path = normalizeAuthPath(pathname, baseUrl);
	if (path === null) return true;

	return exclude.some((entry) => {
		if (typeof entry === "string") return isProtectedPath(path, [`${entry.replace(/\/+$/, "")}/`]);

		// A new RegExp each time: one with the `g` or `y` flag remembers where its last match ended.
		return new RegExp(entry.source, entry.ignoreCase ? entry.flags : `${entry.flags}i`).test(path);
	});
}

/**
 * What h3 is going to send for this body, with the type that h3 gives it. Null for
 * each body that is not finished: a stream, a `Response`, a `Blob` or a Node response.
 *
 * Nuxt gives a rendered page as bytes and with a type. h3 gives bytes no type, so
 * bytes without one stay unknown, and unknown bytes are left alone.
 */
function readFinishedBody(
	body: unknown,
	declaredType: string | undefined,
): { data: string | Uint8Array; type: string } | null {
	if (typeof body === "string") return { data: body, type: declaredType ?? "text/html" };
	if (body instanceof Uint8Array)
		return declaredType === undefined ? null : { data: body, type: declaredType };
	if (typeof body !== "object" || body === null || body instanceof Error) return null;

	const value = body as Record<string, unknown>;
	const isSpecial =
		Boolean(value.buffer) ||
		["pipe", "pipeTo", "getReader", "arrayBuffer", "end"].some((name) => typeof value[name] === "function");
	if (isSpecial) return null;

	const text = JSON.stringify(body) as string | undefined;

	return text === undefined ? null : { data: text, type: declaredType ?? "application/json" };
}

function addVary(response: ServerResponse): void {
	const vary = String(response.getHeader("vary") ?? "");
	const names = vary.split(",").map((name) => name.trim().toLowerCase());
	if (names.includes("*") || names.includes("accept-encoding")) return;

	response.setHeader("Vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
}

/** The compressed bytes, or null when zlib fails, for example without memory. The plain answer is still good then. */
async function compress(
	data: string | Uint8Array,
	encoding: "br" | "gzip",
	size: number,
): Promise<Buffer | null> {
	try {
		if (encoding === "gzip") return await toGzip(data);

		return await toBrotli(data, {
			params: {
				// Level 4 is about as fast as gzip and smaller. The default, 11, is for files made once.
				[constants.BROTLI_PARAM_QUALITY]: 4,
				[constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
				[constants.BROTLI_PARAM_SIZE_HINT]: size,
			},
		});
	} catch {
		return null;
	}
}

/**
 * Compresses one answer, when that is safe and worth it. It changes `answer.body`
 * and the headers together and only at the end, so that an answer that fails to
 * compress goes out as it was.
 */
export async function compressAnswer(
	event: H3Event,
	answer: { body?: unknown },
	options: CompressionOptions & { baseUrl?: string } = {},
): Promise<void> {
	const { req, res } = event.node;

	// A `$fetch("/api/...")` during server rendering runs in the process, with a
	// stand-in for the response. Its caller does not decode, and nothing is sent.
	if (!(res instanceof ServerResponse) || res.headersSent) return;
	if (req.method === "HEAD" || req.headers.range !== undefined) return;
	if (UNTOUCHED_STATUS.has(res.statusCode)) return;
	if (res.hasHeader("content-encoding") || res.hasHeader("content-range")) return;
	if (/\bno-transform\b/i.test(String(res.getHeader("cache-control") ?? ""))) return;

	const pathname = (req.originalUrl ?? req.url ?? "/").split("?")[0]!;
	if (isExcludedFromCompression(pathname, options.exclude ?? [], options.baseUrl)) return;

	const declaredType = res.getHeader("content-type")?.toString();
	if (declaredType !== undefined && !isCompressibleType(declaredType)) return;

	const body = readFinishedBody(answer.body, declaredType);
	if (body === null) return;

	const size = Buffer.byteLength(body.data);
	if (size < (options.minBytes ?? DEFAULT_COMPRESSION_MIN_BYTES)) return;

	// From here the answer depends on `Accept-Encoding`, also when this client gets
	// the plain one. Without `Vary` a shared cache could give it the wrong one.
	addVary(res);

	const encoding = pickContentEncoding(req.headers["accept-encoding"]?.toString());
	if (encoding === null) return;

	const compressed = await compress(body.data, encoding, size);
	if (compressed === null || compressed.length >= size || res.headersSent) return;

	answer.body = compressed;
	res.setHeader("Content-Encoding", encoding);
	res.setHeader("Content-Type", body.type);
	// The handler may have set one that counts the plain bytes.
	res.setHeader("Content-Length", compressed.length);

	// A strong ETag promises the same bytes, and these are other bytes. A weak one
	// promises the same content, which is still true.
	const etag = res.getHeader("etag");
	if (typeof etag === "string" && etag.startsWith('"')) res.setHeader("ETag", `W/${etag}`);
}

function isCompressibleType(contentType: string): boolean {
	return COMPRESSIBLE_TYPE.test(contentType.split(";")[0]!.trim().toLowerCase());
}
