export interface NormalizedHttpError {
  status: number;
  message: string;
}

/**
 * Map known client validation/authorization errors to 4xx responses.
 * Unknown exceptions are server faults and must not be mislabeled as 400.
 */
export function normalizeHttpError(error: unknown): NormalizedHttpError {
  const candidate = error as { status?: unknown; name?: unknown; message?: unknown } | null;
  const explicitStatus = candidate?.status;
  const hasExplicitStatus =
    typeof explicitStatus === "number" &&
    Number.isInteger(explicitStatus) &&
    explicitStatus >= 400 &&
    explicitStatus <= 599;

  if (hasExplicitStatus) {
    const status = explicitStatus as number;
    if (status >= 500) return { status, message: "Internal server error" };
    return {
      status,
      message:
        typeof candidate?.message === "string" ? candidate.message : "Request failed",
    };
  }

  if (candidate?.name === "ZodError") {
    return { status: 400, message: "Invalid request" };
  }

  return { status: 500, message: "Internal server error" };
}
