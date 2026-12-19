import { isIP } from "node:net";

export function resolveHttpHost(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.BRAIN_HOST?.trim();
  const host = configured || "127.0.0.1";
  if (isIP(host) === 0) {
    throw new Error("BRAIN_HOST must be an IPv4 or IPv6 address");
  }

  // Binding beyond loopback exposes the listener on a non-local interface.
  // Require a separate, explicit deployment acknowledgement; this flag does
  // not replace network isolation, bearer auth, or TLS termination.
  const isLoopback =
    (isIP(host) === 4 && host.startsWith("127.")) ||
    (isIP(host) === 6 && host.toLowerCase() === "::1");
  if (!isLoopback && env.BRAIN_ALLOW_NON_LOOPBACK_BIND !== "true") {
    throw new Error(
      "Non-loopback BRAIN_HOST requires BRAIN_ALLOW_NON_LOOPBACK_BIND=true",
    );
  }

  return host;
}
