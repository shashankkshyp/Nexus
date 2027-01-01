import { NextResponse } from "next/server";

import { convex } from "@/lib/convex-client";

import { api } from "../../convex/_generated/api";

export type AiAction = "suggestion" | "quickEdit" | "chat";

/**
 * Call after authentication and validation, before any provider call or write.
 * Returns the response to send when the request must not go ahead, else null.
 */
export async function enforceAiRateLimit(userId: string, action: AiAction) {
  const internalKey = process.env.NEXUS_CONVEX_INTERNAL_KEY;

  if (!internalKey) {
    return NextResponse.json({ error: "Internal key not configured" }, { status: 500 });
  }

  try {
    const result = await convex.mutation(api.usage.consumeAiQuota, { internalKey, userId, action });

    if (result.allowed) return null;

    return NextResponse.json(
      { error: "AI usage limit reached. Please try again later." },
      { status: 429, headers: { "Retry-After": String(result.retryAfterSeconds) } },
    );
  } catch (error) {
    // Fail closed: without a usage check there is no cap on provider spend.
    console.error("AI rate limit check failed:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "AI is temporarily unavailable. Please try again." }, { status: 503 });
  }
}
