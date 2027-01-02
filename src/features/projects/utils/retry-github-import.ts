import ky, { HTTPError } from "ky";
import { toast } from "sonner";
import type { Id } from "../../../../convex/_generated/dataModel";

export async function retryGithubImport(projectId: Id<"projects">): Promise<boolean> {
  try {
    await ky.post("/api/github/import/retry", {
      json: { projectId },
    });
    toast.success("Retrying GitHub import...");
    return true;
  } catch (error) {
    let message = "Unable to retry import";
    if (error instanceof HTTPError) {
      try {
        const payload = (await error.response.json()) as { error?: string };
        if (payload?.error) message = payload.error;
      } catch {
        message = error.message || message;
      }
    } else if (error instanceof Error && error.message) {
      message = error.message;
    }
    toast.error(message);
    return false;
  }
}
