import { v } from "convex/values";
import { mutation } from "./_generated/server";

/** What one request costs. Chat runs a multi-step agent, so it weighs the most. */
export const AI_ACTION_COSTS = { suggestion: 1, quickEdit: 3, chat: 10 } as const;

export const DEFAULT_UNITS_PER_MINUTE = 90;
export const DEFAULT_UNITS_PER_DAY = 3000;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** Thresholds come from the Convex environment; anything but a positive integer keeps the default. */
const threshold = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};

/**
 * Checks and records one AI request against the user's shared budget.
 * Convex runs mutations as serializable transactions, so concurrent requests
 * from any number of server instances cannot overspend it.
 */
export const consumeAiQuota = mutation({
  args: {
    internalKey: v.string(),
    userId: v.string(),
    action: v.union(v.literal("suggestion"), v.literal("quickEdit"), v.literal("chat")),
  },
  handler: async (ctx, args) => {
    const internalKey = process.env.NEXUS_CONVEX_INTERNAL_KEY;
    if (!internalKey) throw new Error("NEXUS_CONVEX_INTERNAL_KEY is not configured");
    if (args.internalKey !== internalKey) throw new Error("Invalid internal key");

    const now = Date.now();
    const windowStart = now - (now % MINUTE_MS);
    const dayStart = now - (now % DAY_MS);
    const cost = AI_ACTION_COSTS[args.action];

    const usage = await ctx.db
      .query("aiUsage")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .unique();

    const windowUnits = usage?.windowStart === windowStart ? usage.windowUnits : 0;
    const dayUnits = usage?.dayStart === dayStart ? usage.dayUnits : 0;

    const rejected = (resetsAt: number) => ({
      allowed: false as const,
      retryAfterSeconds: Math.ceil((resetsAt - now) / 1000),
    });

    // Rejected requests are not counted, so retrying never extends the wait.
    if (dayUnits + cost > threshold("AI_DAILY_BUDGET", DEFAULT_UNITS_PER_DAY)) {
      return rejected(dayStart + DAY_MS);
    }
    if (windowUnits + cost > threshold("AI_RATE_LIMIT_PER_MINUTE", DEFAULT_UNITS_PER_MINUTE)) {
      return rejected(windowStart + MINUTE_MS);
    }

    const next = { windowStart, windowUnits: windowUnits + cost, dayStart, dayUnits: dayUnits + cost };
    if (usage) await ctx.db.patch("aiUsage", usage._id, next);
    else await ctx.db.insert("aiUsage", { userId: args.userId, ...next });

    return { allowed: true as const };
  },
});
