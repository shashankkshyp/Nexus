import Firecrawl from "@mendable/firecrawl-js";

// .env.example used to ship this value, so it is still in many .env.local files.
const PLACEHOLDER_API_KEY = "fc-replace_with_your_firecrawl_api_key";

let client: Firecrawl | null = null;

/**
 * Returns the Firecrawl client, or null when there is none: no API key is
 * configured, or the SDK refuses to create a client with it.
 *
 * The client is created on first use and not on import, because its constructor
 * can throw and that would take down every module that imports it. A failure is
 * not remembered, so the next call tries again.
 */
export const getFirecrawl = (): Firecrawl | null => {
  if (client) {
    return client;
  }

  const apiKey = process.env.FIRECRAWL_API_KEY?.trim();

  if (!apiKey || apiKey === PLACEHOLDER_API_KEY) {
    return null;
  }

  try {
    client = new Firecrawl({ apiKey });
  } catch (error) {
    console.error("Failed to create the Firecrawl client:", error);
  }

  return client;
};
