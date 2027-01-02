import { describe, expect, it } from "vitest";
import { MAX_PROJECT_PROMPT_LENGTH, projectPromptSchema } from "@/features/projects/utils/project-prompt";

describe("project prompt validation", () => {
  it.each(["", "   "])("rejects empty prompts", (prompt) => {
    expect(projectPromptSchema.safeParse(prompt).success).toBe(false);
  });

  it("accepts the trimmed boundary without truncating", () => {
    const prompt = "a".repeat(MAX_PROJECT_PROMPT_LENGTH);
    expect(projectPromptSchema.parse(" " + prompt + " ")).toBe(prompt);
  });

  it("rejects oversized prompts", () => {
    expect(projectPromptSchema.safeParse("a".repeat(MAX_PROJECT_PROMPT_LENGTH + 1)).success).toBe(false);
  });
});
