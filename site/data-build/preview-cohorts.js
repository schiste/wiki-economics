// Local preview. Production materializes this attachment with the manifest timestamp.
import {cohortData} from "./cohort-data.js";
import {fileURLToPath} from "node:url";
process.stdout.write(cohortData(process.env.WIKI_ECON_OUTPUT_DIR ?? fileURLToPath(new URL("../src/data", import.meta.url))));
