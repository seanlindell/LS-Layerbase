// For the tests of compression: one message at once, and the next one much later. A
// server that holds the answer back would send nothing for a minute.
export default defineEventHandler((event) => {
	const stream = createEventStream(event);
	void stream.push("first ".repeat(500));
	const timer = setTimeout(() => void stream.push("last").then(() => stream.close()), 60_000);
	stream.onClosed(() => clearTimeout(timer));

	return stream.send();
});
