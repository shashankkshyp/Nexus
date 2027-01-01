/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as auth from "../auth.js";
import type * as checkpoints from "../checkpoints.js";
import type * as conversations from "../conversations.js";
import type * as fileNames from "../fileNames.js";
import type * as files from "../files.js";
import type * as migrations from "../migrations.js";
import type * as projects from "../projects.js";
import type * as storage from "../storage.js";
import type * as system from "../system.js";
import type * as usage from "../usage.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  auth: typeof auth;
  checkpoints: typeof checkpoints;
  conversations: typeof conversations;
  fileNames: typeof fileNames;
  files: typeof files;
  migrations: typeof migrations;
  projects: typeof projects;
  storage: typeof storage;
  system: typeof system;
  usage: typeof usage;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
