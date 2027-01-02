/* eslint-disable react-hooks/purity */

import { useMutation, usePaginatedQuery, useQuery } from "convex/react";

import { api } from "../../../../convex/_generated/api";
import { Id } from "../../../../convex/_generated/dataModel";

export const useProject = (projectId: Id<"projects"> | null) => {
  return useQuery(
    api.projects.getById,
    projectId ? { id: projectId } : "skip",
  );
};

/**
 * Default page size for paginated project queries in the Projects command dialog.
 */
export const PROJECTS_PAGE_SIZE = 20;

/**
 * Convex full-text search tokenizes on whitespace and punctuation (case
 * insensitive) and only enables prefix matching on the final search term.
 * Mirror those semantics here so optimistic insertions agree with what the
 * server returns for an active search query.
 */
export const matchesProjectSearch = (name: string, search: string): boolean => {
  const tokens = name.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const searchTokens = search
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

  if (searchTokens.length === 0) return true;

  return searchTokens.every((token, index) => {
    const isFinalToken = index === searchTokens.length - 1;
    return tokens.some((candidate) =>
      isFinalToken ? candidate.startsWith(token) : candidate === token,
    );
  });
};

export const useProjects = () => {
  return useQuery(api.projects.get);
};

export const useProjectsPaginated = ({
  search,
  enabled = true,
}: {
  search?: string;
  enabled?: boolean;
} = {}) => {
  const trimmedSearch = search?.trim();

  return usePaginatedQuery(
    api.projects.getPaginated,
    enabled ? { search: trimmedSearch || undefined } : "skip",
    { initialNumItems: PROJECTS_PAGE_SIZE },
  );
};

export const useProjectsPartial = (limit: number) => {
  return useQuery(api.projects.getPartial, { limit });
};

export const useCreateProject = () => {
  return useMutation(api.projects.create).withOptimisticUpdate(
    (localStore, args) => {
      const existingProjects = localStore.getQuery(api.projects.get);
      const now = Date.now();
      const newProject = {
        _id: crypto.randomUUID() as Id<"projects">,
        _creationTime: now,
        name: args.name,
        ownerId: "anonymous",
        updatedAt: now,
      };

      if (existingProjects !== undefined) {
        localStore.setQuery(api.projects.get, {}, [
          newProject,
          ...existingProjects,
        ]);
      }

      for (const { args: queryArgs, value } of localStore.getAllQueries(
        api.projects.getPaginated,
      )) {
        if (value === undefined) continue;
        const isFirstPage = queryArgs.paginationOpts?.cursor === null;
        const matchesSearch =
          !queryArgs.search ||
          matchesProjectSearch(newProject.name, queryArgs.search);

        if (isFirstPage && matchesSearch) {
          localStore.setQuery(api.projects.getPaginated, queryArgs, {
            ...value,
            // Keep the optimistic first page within the declared page size.
            page: [newProject, ...value.page].slice(0, PROJECTS_PAGE_SIZE),
          });
        }
      }
    },
  );
};

export const useRenameProject = () => {
  return useMutation(api.projects.rename).withOptimisticUpdate(
    (localStore, args) => {
      const existingProject = localStore.getQuery(api.projects.getById, {
        id: args.id,
      });

      if (existingProject !== undefined && existingProject !== null) {
        localStore.setQuery(
          api.projects.getById,
          { id: args.id },
          {
            ...existingProject,
            name: args.name,
            updatedAt: Date.now(),
          },
        );
      }

      const existingProjects = localStore.getQuery(api.projects.get);

      if (existingProjects !== undefined) {
        localStore.setQuery(
          api.projects.get,
          {},
          existingProjects.map((project) => {
            return project._id === args.id
              ? { ...project, name: args.name, updatedAt: Date.now() }
              : project;
          }),
        );
      }

      for (const { args: queryArgs, value } of localStore.getAllQueries(
        api.projects.getPaginated,
      )) {
        if (value === undefined) continue;
        localStore.setQuery(api.projects.getPaginated, queryArgs, {
          ...value,
          page: value.page.map((project) =>
            project._id === args.id
              ? { ...project, name: args.name, updatedAt: Date.now() }
              : project,
          ),
        });
      }
    },
  );
};

export const useUpdateProjectSettings = () => {
  return useMutation(api.projects.updateSettings);
};

export const useDeleteProject = () => {
  return useMutation(api.projects.deleteProject).withOptimisticUpdate(
    (localStore, args) => {
      const existingProjects = localStore.getQuery(api.projects.get);

      if (existingProjects !== undefined) {
        localStore.setQuery(
          api.projects.get,
          {},
          existingProjects.filter((project) => project._id !== args.id),
        );
      }

      for (const { args: queryArgs, value } of localStore.getAllQueries(
        api.projects.getPaginated,
      )) {
        if (value === undefined) continue;
        localStore.setQuery(api.projects.getPaginated, queryArgs, {
          ...value,
          page: value.page.filter((project) => project._id !== args.id),
        });
      }
    },
  );
};
