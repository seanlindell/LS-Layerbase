// For the tests of compression: a call inside the server that passes the browser's
// headers on, `Accept-Encoding` included. The answer to it must stay readable.
export default defineApiHandler(async (event) => {
	const list = await $fetch("/api/compression/list", {
		headers: { "accept-encoding": getRequestHeader(event, "accept-encoding") ?? "" },
	});

	return { count: Array.isArray(list) ? list.length : null };
});
