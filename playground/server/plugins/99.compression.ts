// Compresses HTML and JSON. The notes page is left out, as an example of a page that
// can show text from a visitor next to something private.
export default defineCompressionPlugin({ exclude: ["/notes"] });
