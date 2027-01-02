"use client";

import { useState } from "react";
import ky from "ky";
import { toast } from "sonner";
import { useRouter } from "next/navigation";

import { MAX_PROJECT_PROMPT_LENGTH } from "@/features/projects/utils/project-prompt";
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

  const promptTooLong = input.trim().length > MAX_PROJECT_PROMPT_LENGTH;

  const handleSubmit = async (message: PromptInputMessage) => {
    const trimmedPrompt = message.text.trim();

    // Prevent empty or whitespace-only project prompts.
    if (!trimmedPrompt) {
      setInput("");
      return;
    }

    if (isSubmitting || trimmedPrompt.length > MAX_PROJECT_PROMPT_LENGTH) return;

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
      toast.error(aiLimitMessage(error) ?? "Unable to create project");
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
              aria-describedby="project-prompt-limit"
              aria-invalid={promptTooLong}
            />
            <p id="project-prompt-limit" className={promptTooLong ? "px-3 text-xs text-destructive" : "px-3 text-xs text-muted-foreground"}>
              {promptTooLong ? "Prompt exceeds the limit. " : ""}{input.trim().length.toLocaleString()} / {MAX_PROJECT_PROMPT_LENGTH.toLocaleString()} characters
            </p>
          </PromptInputBody>
          <PromptInputFooter>
             <PromptInputTools />
             <PromptInputSubmit disabled={!input.trim() || promptTooLong || isSubmitting} />
          </PromptInputFooter>
        </PromptInput>
      </DialogContent>
    </Dialog>
  );
};