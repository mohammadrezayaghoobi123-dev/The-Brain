import { openDb } from "./db.js";
import { provisionLocalDevelopmentContext } from "./service-principal.js";

const db = openDb(process.env.SQLITE_PATH ?? "./data/brain.sqlite");
try {
  provisionLocalDevelopmentContext(db);
  process.stdout.write("Local STDIO development context provisioned.\n");
} catch (error) {
  process.stderr.write(`Local context provisioning failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
} finally {
  db.close();
}
