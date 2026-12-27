/** The server does not compress WebAssembly, so the site ships it compressed. */
export async function compressedWasmResponse(compressedUrl, rawUrl, {
  fetchImpl = (...args) => fetch(...args),
  DecompressionStreamImpl = globalThis.DecompressionStream,
} = {}) {
  // Older browsers can initialize from the original vendored module.
  if (!DecompressionStreamImpl) return rawUrl;
  const response = await fetchImpl(compressedUrl);
  if (!response.ok || !response.body) {
    throw new Error(`Unable to load compressed Parquet decoder (${response.status})`);
  }
  return new Response(response.body.pipeThrough(new DecompressionStreamImpl("gzip")), {
    headers: {"Content-Type": "application/wasm"},
  });
}
