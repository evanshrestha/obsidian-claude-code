import { ErrorType } from "../types";

// Classify an error to determine if retry is appropriate.
export function classifyError(error: Error): ErrorType {
  const msg = error.message.toLowerCase();

  // Transient errors - worth retrying.
  if (msg.includes("process exited with code 1")) return "transient";
  if (msg.includes("econnreset")) return "transient";
  if (msg.includes("timeout")) return "transient";
  if (msg.includes("rate limit") || msg.includes("429")) return "transient";
  if (msg.includes("socket hang up")) return "transient";
  if (msg.includes("etimedout")) return "transient";

  // Auth errors - user needs to fix credentials.
  if (msg.includes("unauthorized") || msg.includes("401")) return "auth";
  if (msg.includes("invalid api key")) return "auth";
  if (msg.includes("forbidden") || msg.includes("403")) return "auth";
  if (msg.includes("authentication")) return "auth";

  // Network errors - transient but different messaging.
  if (msg.includes("network") || msg.includes("enotfound")) return "network";
  if (msg.includes("dns") || msg.includes("getaddrinfo")) return "network";
  if (msg.includes("econnrefused")) return "network";

  return "permanent";
}
