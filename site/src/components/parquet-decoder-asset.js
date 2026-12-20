import {FileAttachment} from "observablehq:stdlib";

// Register the asset with the Framework so the production build emits it.
export function compressedDecoder() {
  return FileAttachment("./parquet-decoder.wasm.gz").url();
}
