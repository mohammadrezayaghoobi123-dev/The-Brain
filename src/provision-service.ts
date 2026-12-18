import { openDb } from "./db.js";
import { provisionServicePrincipal } from "./service-principal.js";

const required = (name: string): string => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
};

const db = openDb(process.env.SQLITE_PATH ?? "./data/brain.sqlite");
try {
  provisionServicePrincipal(db, {
    orgId: required("BRAIN_API_ORG_ID"),
    orgName: required("BRAIN_API_ORG_NAME"),
    userId: required("BRAIN_API_USER_ID"),
    userEmail: required("BRAIN_API_USER_EMAIL"),
    projectId: required("BRAIN_API_PROJECT_ID"),
    projectName: required("BRAIN_API_PROJECT_NAME"),
  });
  process.stdout.write("Service principal provisioned and validated.\n");
} catch (error) {
  process.stderr.write(`Service principal provisioning failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
} finally {
  db.close();
}
