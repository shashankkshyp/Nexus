/** A readable message when an AI request was rate limited, else null. */
export function aiLimitMessage(error: unknown): string | null {
  const response = (error as { response?: Response } | null)?.response;
  if (response?.status !== 429) return null;

  const seconds = Number(response.headers.get("Retry-After"));
  if (!(seconds > 0)) return "AI usage limit reached. Please try again later.";

  const wait =
    seconds < 90 ? `${Math.ceil(seconds)} seconds` : seconds < 5400 ? `${Math.ceil(seconds / 60)} minutes` : `${Math.ceil(seconds / 3600)} hours`;
  return `AI usage limit reached. Try again in ${wait}.`;
}
