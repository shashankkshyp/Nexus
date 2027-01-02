import { z } from "zod";

// Limit the initial request to roughly 5,000 English-language tokens.
export const MAX_PROJECT_PROMPT_LENGTH = 20_000;

export const projectPromptSchema = z.string().trim().min(1, "Prompt cannot be empty")
  .max(MAX_PROJECT_PROMPT_LENGTH, "Prompt is too long");
