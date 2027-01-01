/* eslint-disable react-hooks/purity */

import { useMutation, usePaginatedQuery, useQuery } from "convex/react";
import { useMemo } from "react";

import { api } from "../../../../convex/_generated/api";
import { Id } from "../../../../convex/_generated/dataModel";

/**
 * Default page size for paginated conversation queries in the Past Conversations dialog.
 */
export const CONVERSATIONS_PAGE_SIZE = 20;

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

export const useConversationsPaginated = ({
  projectId,
  search,
  enabled = true,
}: {
  projectId: Id<"projects">;
  search?: string;
  enabled?: boolean;
}) => {
  const trimmedSearch = search?.trim();

  return usePaginatedQuery(
    api.conversations.getByProjectPaginated,
    enabled
      ? { projectId, search: trimmedSearch || undefined }
      : "skip",
    { initialNumItems: CONVERSATIONS_PAGE_SIZE },
  );
};

export const useCreateConversation = () => {
  return useMutation(api.conversations.create).withOptimisticUpdate(
    (localStore, args) => {
      const now = Date.now();
      const newConversation = {
        _id: crypto.randomUUID() as Id<"conversations">,
        _creationTime: now,
        projectId: args.projectId,
        title: args.title,
        updatedAt: now,
      };

      const existing = localStore.getQuery(api.conversations.getByProject, {
        projectId: args.projectId,
      });
      if (existing !== undefined) {
        localStore.setQuery(
          api.conversations.getByProject,
          { projectId: args.projectId },
          [newConversation, ...existing],
        );
      }

      for (const { args: queryArgs, value } of localStore.getAllQueries(
        api.conversations.getByProjectPaginated,
      )) {
        if (value === undefined || queryArgs.projectId !== args.projectId) {
          continue;
        }
        const isFirstPage = queryArgs.paginationOpts?.cursor === null;
        const matchesSearch =
          !queryArgs.search ||
          newConversation.title
            .toLowerCase()
            .includes(queryArgs.search.toLowerCase());

        if (isFirstPage && matchesSearch) {
          localStore.setQuery(
            api.conversations.getByProjectPaginated,
            queryArgs,
            {
              ...value,
              page: [newConversation, ...value.page],
            },
          );
        }
      }
    },
  );
};

export const useRenameConversation = () => {
  return useMutation(api.conversations.rename).withOptimisticUpdate(
    (localStore, args) => {
      const trimmedTitle = args.title.trim();
      const now = Date.now();

      for (const { args: queryArgs, value } of localStore.getAllQueries(
        api.conversations.getByProjectPaginated,
      )) {
        if (value === undefined) continue;
        localStore.setQuery(
          api.conversations.getByProjectPaginated,
          queryArgs,
          {
            ...value,
            page: value.page.map((conversation) =>
              conversation._id === args.conversationId
                ? { ...conversation, title: trimmedTitle, updatedAt: now }
                : conversation,
            ),
          },
        );
      }
    },
  );
};

export const useDeleteConversation = () => {
  return useMutation(api.conversations.deleteConversation).withOptimisticUpdate(
    (localStore, args) => {
      for (const { args: queryArgs, value } of localStore.getAllQueries(
        api.conversations.getByProjectPaginated,
      )) {
        if (value === undefined) continue;
        localStore.setQuery(
          api.conversations.getByProjectPaginated,
          queryArgs,
          {
            ...value,
            page: value.page.filter(
              (conversation) => conversation._id !== args.conversationId,
            ),
          },
        );
      }
    },
  );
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
