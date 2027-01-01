import { z } from "zod";
import { generateText, Output } from "ai";
import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { openai } from "@ai-sdk/openai";

import { enforceAiRateLimit } from "@/lib/ai-rate-limit";
import { getFirecrawl } from "@/lib/firecrawl";
import { assertSafePublicUrl } from "@/lib/url-safety";

export const quickEditRequestSchema = z.object({
  selectedCode: z
    .string({
      error: (issue) =>
        issue.input === undefined
          ? "Selected code is required"
          : "Selected code must be a string",
    })
    .max(50_000, "Selected code exceeds maximum size limit")
    .refine((val) => val.trim().length > 0, "Selected code is required"),
  fullCode: z
    .string({ error: "Full code must be a string" })
    .max(200_000, "Full code exceeds maximum size limit")
    .optional(),
  instruction: z
    .string({
      error: (issue) =>
        issue.input === undefined
          ? "Instruction is required"
          : "Instruction must be a string",
    })
    .max(10_000, "Instruction exceeds maximum size limit")
    .refine((val) => val.trim().length > 0, "Instruction is required"),
});

// The editor gives up on a quick edit after 30 seconds. For a page that never
// answers, the SDK waits this long plus 5 seconds, so 10 seconds are left for
// the edit itself.
const SCRAPE_TIMEOUT_MS = 15_000;

export const quickEditSchema = z.object({
  editedCode: z
    .string()
    .describe(
      "The edited version of the selected code based on the instruction"
    ),
});

export const URL_REGEX = /https?:\/\/[^\s)>\]]+/g;

export const QUICK_EDIT_PROMPT = `You are a code editing assistant. Edit the selected code based on the user's instruction.

<context>
<selected_code>
{selectedCode}
</selected_code>
<full_code_context>
{fullCode}
</full_code_context>
</context>

{documentation}

<instruction>
{instruction}
</instruction>

<instructions>
Return ONLY the edited version of the selected code.
Maintain the same indentation level as the original.
Do not include any explanations or comments unless requested.
If the instruction is unclear or cannot be applied, return the original code unchanged.
</instructions>`;

export async function POST(request: Request) {
  try {
    const { userId } = await auth();

    if (!userId) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401 }
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "Invalid request body" },
        { status: 400 }
      );
    }

    const parseResult = quickEditRequestSchema.safeParse(body);
    if (!parseResult.success) {
      return NextResponse.json(
        {
          error:
            parseResult.error.issues[0]?.message ?? "Invalid quick edit payload",
        },
        { status: 400 }
      );
    }

    const { selectedCode, fullCode, instruction } = parseResult.data;

    const limited = await enforceAiRateLimit(userId, "quickEdit");
    if (limited) return limited;

    const urls: string[] = instruction.match(URL_REGEX) || [];
    const firecrawl = urls.length > 0 ? getFirecrawl() : null;
    let documentationContext = "";

    if (firecrawl) {
      const scrapedResults = await Promise.all(
        urls.map(async (url) => {
          try {
            await assertSafePublicUrl(url);

            const result = await firecrawl.scrape(url, {
              formats: ["markdown"],
              timeout: SCRAPE_TIMEOUT_MS,
            });

            if (result.markdown) {
              return `<doc url="${url}">\n${result.markdown}\n</doc>`;
            }

            return null;
          } catch {
            return null;
          }
        })
      );

      const validResults = scrapedResults.filter(Boolean);

      if (validResults.length > 0) {
        documentationContext = `<documentation>\n${validResults.join("\n\n")}\n</documentation>`;
      }
    }

    const prompt = QUICK_EDIT_PROMPT
      .replace("{selectedCode}", selectedCode)
      .replace("{fullCode}", fullCode || "")
      .replace("{instruction}", instruction)
      .replace("{documentation}", documentationContext);

    const { output } = await generateText({
      model: openai("gpt-4.1-mini"),
      output: Output.object({ schema: quickEditSchema }),
      prompt,
    });

    return NextResponse.json({ editedCode: output.editedCode });
  } catch (error) {
    console.error("Edit error:", error);
    return NextResponse.json(
      { error: "Failed to generate edit" },
      { status: 500 }
    );
  }
};