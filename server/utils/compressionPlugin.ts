import { compressAnswer } from "./compressAnswer";
import type { CompressionOptions } from "./compressAnswer";

/**
 * A Nitro plugin that compresses the HTML and JSON that the app answers with.
 *
 *     // server/plugins/99.compression.ts
 *     export default defineCompressionPlugin();
 *
 * Name the file so that it sorts last: another plugin that changes the body in
 * `beforeResponse` must run first.
 *
 * Do not use it behind a proxy that compresses already. Leave out pages that show a
 * secret next to text that a visitor controls, with `exclude`; the README says why.
 */
export function defineCompressionPlugin(options: CompressionOptions = {}) {
	return defineNitroPlugin((nitroApp) => {
		const baseUrl = useRuntimeConfig().app.baseURL;

		nitroApp.hooks.hook("beforeResponse", (event, answer) =>
			compressAnswer(event, answer, { ...options, baseUrl }),
		);
	});
}
