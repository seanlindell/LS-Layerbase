// For the tests of compression: an answer that is large enough to compress.
export default defineApiHandler(() =>
	Array.from({ length: 500 }, (_, id) => ({ id, title: `Note number ${id}` })),
);
