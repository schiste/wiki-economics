// Local preview. Production materializes these attachments with the manifest timestamp.
import {siteFiles} from "./site-files.js";
import {fileURLToPath} from "node:url";

const inputs = fileURLToPath(new URL("../src/data", import.meta.url));
const [wanted] = process.argv.slice(2);
for (const [name, contents] of siteFiles(process.env.WIKI_ECON_OUTPUT_DIR ?? inputs, inputs)) {
  if (name === wanted) process.stdout.write(contents);
}
