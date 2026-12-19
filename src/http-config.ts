import { isIP } from "node:net";

export function resolveHttpHost(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.BRAIN_HOST?.trim();
  const host = configured || "127.0.0.1";
  if (isIP(host) === 0) {
    throw new Error("BRAIN_HOST must be an IPv4 or IPv6 address");
  }
  return host;
}
