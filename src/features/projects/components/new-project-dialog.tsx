"use client";

import { useState } from "react";
import ky, { HTTPError } from "ky";
import { toast } from "sonner";
import { useRouter } from "next/navigation";

import { aiLimitMessage } from "@/lib/ai-limit-message";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
  type PromptInputMessage,
} from "@/components/ai-elements/prompt-input";

import { Id } from "../../../../convex/_generated/dataModel";

const DEFAULT_CREATE_ERROR = "Unable to create project";

const VALIDATION_ERROR_MESSAGES = new Map<string, string>([
  ["Invalid request body", "Please enter a valid project prompt and try again."],
  ["Prompt cannot be empty", "Prompt cannot be empty."],
]);

async function getProjectCreationErrorMessage(error: unknown): Promise<string> {
  const rateLimitMessage = aiLimitMessage(error);
  if (rateLimitMessage) return rateLimitMessage;

  if (!(error instanceof HTTPError)) {
    return DEFAULT_CREATE_ERROR;
  }

  if (error.response.status === 401) {
    return "Please sign in to create a project.";
  }

  if (error.response.status === 500) {
    return "Project creation is temporarily unavailable. Please try again later.";
  }

  if (error.response.status === 400) {
    try {
      const body: unknown = await error.response.json();
      if (
        typeof body === "object" &&
        body !== null &&
        "error" in body &&
        typeof body.error === "string"
      ) {
        return VALIDATION_ERROR_MESSAGES.get(body.error.trim()) ?? DEFAULT_CREATE_ERROR;
      }
    } catch {
      return DEFAULT_CREATE_ERROR;
    }
  }

  return DEFAULT_CREATE_ERROR;
}

interface NewProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const NewProjectDialog = ({
  open,
  onOpenChange,
}: NewProjectDialogProps) => {
  const router = useRouter();
  const [input, setInput] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (message: PromptInputMessage) => {
    const trimmedPrompt = message.text.trim();

    // Prevent empty or whitespace-only project prompts.
    if (!trimmedPrompt) {
      setInput("");
      return;
    }

    if (isSubmitting) return;

    setIsSubmitting(true);

    try {
      const { projectId } = await ky
        .post("/api/projects/create-with-prompt", {
          json: { prompt: trimmedPrompt },
        })
        .json<{ projectId: Id<"projects"> }>();

      toast.success("Project created");
      onOpenChange(false);
      setInput("");
      router.push(`/projects/${projectId}`);
    } catch (error) {
      toast.error(await getProjectCreationErrorMessage(error));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent 
        showCloseButton={false}
        className="sm:max-w-lg p-0"
      >
        <DialogHeader className="hidden">
          <DialogTitle>What do you want to build?</DialogTitle>
          <DialogDescription>
            Describe your project and AI will help you create it.
          </DialogDescription>
        </DialogHeader>
        <PromptInput onSubmit={handleSubmit} className="border-none!">
          <PromptInputBody>
            <PromptInputTextarea
              placeholder="Ask Nexus to build..."
              onChange={(e) => setInput(e.target.value)}
              value={input}
              data-dialog-autofocus=""
              disabled={isSubmitting}
            />
          </PromptInputBody>
          <PromptInputFooter>
             <PromptInputTools />
             <PromptInputSubmit disabled={!input.trim() || isSubmitting} />
          </PromptInputFooter>
        </PromptInput>
      </DialogContent>
    </Dialog>
  );
};