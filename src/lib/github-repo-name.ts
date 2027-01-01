import { z } from "zod";

/** The name of a GitHub repository. Shared by the export form and the export API route. */
export const githubRepoNameSchema = z
  .string()
  .min(1, "Repository name is required")
  .max(100, "Repository name is too long")
  .regex(
    /^[a-zA-Z0-9._-]+$/,
    "Only alphanumeric characters, hyphens, underscores, and dots are allowed"
  )
  .refine((name) => name !== "." && name !== "..", {
    message: "This repository name is reserved",
  });
