import { useMutation, usePaginatedQuery, useQuery } from "convex/react";
import { useMemo } from "react";

import { api } from "../../../../convex/_generated/api";
import { Id } from "../../../../convex/_generated/dataModel";

export const useConversation = (id: Id<"conversations"> | null) => {
  return useQuery(api.conversations.getById, id ? { id } : "skip");
};

export const useMessages = (conversationId: Id<"conversations"> | null) => {
  const { results, status, loadMore } = usePaginatedQuery(
    api.conversations.getMessages,
    conversationId ? { conversationId } : "skip",
    { initialNumItems: 30 },
  );
  const messages = useMemo(() => [...results].reverse(), [results]);
  return { messages, status, loadMore };
};

export const useConversations = (projectId: Id<"projects">) => {
  return useQuery(api.conversations.getByProject, { projectId });
};

export const useCreateConversation = () => {
  return useMutation(api.conversations.create);
};

export const useRenameConversation = () => {
  return useMutation(api.conversations.rename);
};

export const useDeleteConversation = () => {
  return useMutation(api.conversations.deleteConversation);
};

export const useExecutionEvents = (
  conversationId: Id<"conversations"> | null,
) => {
  const { results, status, loadMore } = usePaginatedQuery(
    api.conversations.getExecutionEvents,
    conversationId ? { conversationId } : "skip",
    { initialNumItems: 30 },
  );
  const events = useMemo(() => [...results].reverse(), [results]);
  return { events, status, loadMore };
};
