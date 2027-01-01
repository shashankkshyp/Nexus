import { z } from "zod";
import { createTool } from "@inngest/agent-kit";
import { getFirecrawl } from "@/lib/firecrawl";
import { assertSafePublicUrl } from "@/lib/url-safety";

const paramsSchema = z.object({
  urls: z
    .array(z.url("Invalid URL format"))
    .min(1, "Provide at least one URL to scrape"),
});

export const createScrapeUrlsTool = () => {
  return createTool({
    name: "scrapeUrls",
    description:
      "Scrape content from URLs to get documentation or reference material. Use this when the user provides URLs or references external documentation. Returns markdown content from the scraped pages.",
    parameters: z.object({
      urls: z.array(z.string()).describe("Array of URLs to scrape for content"),
    }),
    handler: async (params, { step: toolStep }) => {
      const parsed = paramsSchema.safeParse(params);
      if (!parsed.success) {
        return `Error: ${parsed.error.issues[0].message}`;
      }

      const { urls } = parsed.data;

      try {
        return await toolStep?.run("scrape-urls", async () => {
          const firecrawl = getFirecrawl();

          if (!firecrawl) {
            return "URL scraping is not configured on this server, so no URL was read. Do not call scrapeUrls again. Continue without the page content and say in the final response that the URLs could not be read.";
          }

          const results: { url: string; content: string }[] = [];

          for (const url of urls) {
            try {
              await assertSafePublicUrl(url);
            } catch (error) {
              const reason =
                error instanceof Error ? error.message : "URL is not allowed";
              results.push({
                url,
                content: `Blocked URL (${reason}): ${url}`,
              });
              continue;
            }

            try {
              const result = await firecrawl.scrape(url, {
                formats: ["markdown"],
              });

              if (result.markdown) {
                results.push({
                  url,
                  content: result.markdown,
                });
              }
            } catch {
              results.push({
                url,
                content: `Failed to scrape URL: ${url}`,
              });
            }
          }

          if (results.length === 0) {
            return "No content could be scraped from the provided URLs.";
          }

          return JSON.stringify(results);
        });
      } catch (error) {
        return `Error scraping URLs: ${error instanceof Error ? error.message : "Unknown error"}`;
      }
    }
  });
};