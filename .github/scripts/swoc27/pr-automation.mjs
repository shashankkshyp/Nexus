import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GitHubApiError, GitHubClient } from './github-api.mjs';
import {
  DIFFICULTY_LABELS,
  MAINTAINER_REVIEWER,
  SWOC27_LABEL,
  extractLinkedIssueReferences,
  issueDifficulty,
} from './utils.mjs';

const INVALID_PR_MARKER = '<!-- swoc27-invalid-contribution -->';
const PR_METADATA_SYNC_PREFIX = '<!-- nexus-pr-metadata-sync:v1:';
const GITHUB_ACTIONS_BOT = 'github-actions[bot]';

const getLabelName = (label) => (typeof label === 'string' ? label : label?.name);
const getLogin = (assignee) => (typeof assignee === 'string' ? assignee : assignee?.login);
const normalizeKey = (value) => value.toLowerCase();

function getRepository(client, pr) {
  const repository = pr.base?.repo;
  const owner = repository?.owner?.login || client.owner;
  const repo = repository?.name || client.repo;
  if (!owner || !repo) throw new Error('Cannot determine the pull request repository.');
  return { owner, repo };
}

function getIssueLabels(issue) {
  return (issue.labels || []).map(getLabelName).filter((label) => typeof label === 'string');
}

function getIssueAssignees(issue) {
  return (issue.assignees || []).map(getLogin).filter((login) => typeof login === 'string');
}

function decodeMetadataState(body) {
  if (typeof body !== 'string') return null;
  const match = body.match(/<!-- nexus-pr-metadata-sync:v1:([A-Za-z0-9_-]+) -->/);
  if (!match) return null;

  try {
    const state = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
    if (
      !Array.isArray(state.labels) ||
      !Array.isArray(state.assignees) ||
      !state.labels.every((value) => typeof value === 'string') ||
      !state.assignees.every((value) => typeof value === 'string')
    ) {
      return null;
    }
    return { labels: state.labels, assignees: state.assignees };
  } catch {
    return null;
  }
}

function encodeMetadataState(state) {
  const encoded = Buffer.from(JSON.stringify(state), 'utf8').toString('base64url');
  return `🤖 Linked issue labels and assignees are synchronized automatically.\n\n${PR_METADATA_SYNC_PREFIX}${encoded} -->`;
}

async function readMetadataState(client, prNumber) {
  const comments = await client.listIssueComments(prNumber);
  const comment = comments.find(
    (item) =>
      item.user?.login === GITHUB_ACTIONS_BOT &&
      typeof item.body === 'string' &&
      item.body.includes(PR_METADATA_SYNC_PREFIX)
  );
  return {
    comment: comment || null,
    state: decodeMetadataState(comment?.body) || { labels: [], assignees: [] },
  };
}

async function writeMetadataState(client, prNumber, comment, state) {
  if (!comment && state.labels.length === 0 && state.assignees.length === 0) return;

  const body = encodeMetadataState(state);
  if (comment) {
    if (comment.body !== body) await client.updateIssueComment(comment.id, body);
    return;
  }
  await client.createComment(prNumber, body);
}

function applyManualPrChange(state, event) {
  if (!event || event.sender?.login === GITHUB_ACTIONS_BOT) return state;

  const currentLabels = new Set(
    (event.pull_request?.labels || [])
      .map(getLabelName)
      .filter((label) => typeof label === 'string')
      .map(normalizeKey)
  );
  const currentAssignees = new Set(
    (event.pull_request?.assignees || [])
      .map(getLogin)
      .filter((login) => typeof login === 'string')
      .map(normalizeKey)
  );
  return {
    labels: state.labels.filter((label) => currentLabels.has(normalizeKey(label))),
    assignees: state.assignees.filter((login) => currentAssignees.has(normalizeKey(login))),
  };
}

function mergeIssueMetadata(linkedIssues) {
  const labels = new Map();
  const assignees = new Map();
  for (const { issue } of linkedIssues) {
    for (const label of issue.labels || []) {
      const name = getLabelName(label);
      if (typeof name === 'string' && name.length > 0 && !labels.has(normalizeKey(name))) {
        labels.set(normalizeKey(name), {
          name,
          color: typeof label === 'object' ? label.color : undefined,
          description: typeof label === 'object' ? label.description : undefined,
        });
      }
    }
    for (const assignee of getIssueAssignees(issue)) {
      if (!assignees.has(normalizeKey(assignee))) assignees.set(normalizeKey(assignee), assignee);
    }
  }
  return { labels, assignees };
}

async function addPullRequestLabels(client, prNumber, labelsToAdd) {
  if (labelsToAdd.length === 0) return;
  await client.addLabels(prNumber, labelsToAdd);
}

/**
 * Reconciles linked issue metadata while preserving values not previously
 * added by this automation.
 */
export async function synchronizePullRequestMetadata(client, pr, linkedIssues, event) {
  const existingLabels = Array.from(
    new Set((pr.labels || []).map(getLabelName).filter((label) => typeof label === 'string'))
  );
  const existingAssignees = Array.from(
    new Map(
      (pr.assignees || [])
        .map(getLogin)
        .filter((login) => typeof login === 'string')
        .map((login) => [normalizeKey(login), login])
    ).values()
  );
  const { comment, state: storedState } = await readMetadataState(client, pr.number);
  const priorState = applyManualPrChange(storedState, event);
  const { labels: desiredLabelDetails, assignees: desiredAssignees } =
    mergeIssueMetadata(linkedIssues);
  const desiredLabelKeys = new Set(desiredLabelDetails.keys());
  const desiredAssigneeKeys = new Set(desiredAssignees.keys());
  const existingLabelKeys = new Set(existingLabels.map(normalizeKey));
  const existingAssigneeKeys = new Set(existingAssignees.map(normalizeKey));
  const priorManagedLabelKeys = new Set(priorState.labels.map(normalizeKey));
  const priorManagedAssigneeKeys = new Set(priorState.assignees.map(normalizeKey));

  const labelsToAdd = Array.from(desiredLabelDetails.values())
    .map((label) => label.name)
    .filter((name) => !existingLabelKeys.has(normalizeKey(name)));
  const labelsToRemove = existingLabels.filter(
    (name) =>
      priorManagedLabelKeys.has(normalizeKey(name)) &&
      !desiredLabelKeys.has(normalizeKey(name))
  );
  const assigneesToAdd = Array.from(desiredAssignees.values()).filter(
    (login) => !existingAssigneeKeys.has(normalizeKey(login))
  );
  const assigneesToRemove = existingAssignees.filter(
    (login) =>
      priorManagedAssigneeKeys.has(normalizeKey(login)) &&
      !desiredAssigneeKeys.has(normalizeKey(login))
  );

  await addPullRequestLabels(client, pr.number, labelsToAdd);
  for (const label of labelsToRemove) {
    try {
      await client.removeLabel(pr.number, label);
    } catch (error) {
      if (!(error instanceof GitHubApiError && error.status === 404)) throw error;
    }
  }
  if (assigneesToRemove.length > 0) {
    await client.removeAssignees(pr.number, assigneesToRemove);
  }
  if (assigneesToAdd.length > 0) {
    await client.addAssignees(pr.number, assigneesToAdd);
  }

  const addedLabelKeys = new Set(labelsToAdd.map(normalizeKey));
  const addedAssigneeKeys = new Set(assigneesToAdd.map(normalizeKey));
  const nextState = {
    labels: Array.from(desiredLabelDetails.values())
      .filter(
        ({ name }) =>
          (priorManagedLabelKeys.has(normalizeKey(name)) && existingLabelKeys.has(normalizeKey(name))) ||
          addedLabelKeys.has(normalizeKey(name))
      )
      .map(({ name }) => name)
      .sort((a, b) => a.localeCompare(b)),
    assignees: Array.from(desiredAssignees.values())
      .filter(
        (login) =>
          (priorManagedAssigneeKeys.has(normalizeKey(login)) &&
            existingAssigneeKeys.has(normalizeKey(login))) ||
          addedAssigneeKeys.has(normalizeKey(login))
      )
      .sort((a, b) => a.localeCompare(b)),
  };
  await writeMetadataState(client, pr.number, comment, nextState);

  return {
    prNumber: pr.number,
    labelsAdded: labelsToAdd,
    labelsRemoved: labelsToRemove,
    assigneesAdded: assigneesToAdd,
    assigneesRemoved: assigneesToRemove,
  };
}

export const synchronizePullRequestLabels = synchronizePullRequestMetadata;

async function rejectPullRequest(client, pr, reason) {
  await client.ensureLabel('invalid-contribution', {
    color: 'B60205',
    description: 'PR does not satisfy SWoC27 issue ownership or reference requirements.',
  });
  const labels = (pr.labels || []).map(getLabelName);
  if (!labels.includes('invalid-contribution')) {
    await client.addLabels(pr.number, ['invalid-contribution']);
  }

  const comments = await client.listIssueComments(pr.number);
  if (!comments.some((comment) => typeof comment.body === 'string' && comment.body.includes(INVALID_PR_MARKER))) {
    await client.createComment(
      pr.number,
      `${INVALID_PR_MARKER}\n❌ **SWoC27 contribution rejected.** ${reason}\n\nAdd at least one closing reference such as \`Closes #123\`, \`Fixes owner/repo#123\`, or \`Resolves #123\`. At least one linked SWoC27 issue must be eligible and assigned to the PR author.`
    );
  }

  if (pr.state !== 'closed') await client.updatePullRequest(pr.number, { state: 'closed' });
  return { status: 'rejected', reason };
}

function getIneligibilityReason(issue) {
  if (!issue || issue.pull_request) return 'The referenced issue could not be found or is not an issue.';
  if (issue.state !== 'open') return 'A linked SWoC27 issue is not open.';

  const labels = getIssueLabels(issue);
  if (!issueDifficulty(labels) || labels.includes('needs-maintainer-review')) {
    return `A linked SWoC27 issue must have exactly one confirmed difficulty label: ${DIFFICULTY_LABELS.join(', ')}.`;
  }
  if (!labels.includes('claimed')) return 'A linked SWoC27 issue was not claimed through the `/claim` workflow.';
  return null;
}

export async function resolveLinkedIssues(client, references, preferredIssue) {
  const issueCache = new Map();
  if (preferredIssue) {
    const key = `${client.owner.toLowerCase()}/${client.repo.toLowerCase()}#${preferredIssue.number}`;
    issueCache.set(key, preferredIssue);
  }

  const linkedIssues = [];
  for (const reference of references) {
    const key = `${reference.owner.toLowerCase()}/${reference.repo.toLowerCase()}#${reference.number}`;
    let issue = issueCache.get(key);
    if (!issue) {
      try {
        const isLocal =
          reference.owner.toLowerCase() === client.owner.toLowerCase() &&
          reference.repo.toLowerCase() === client.repo.toLowerCase();
        issue = isLocal
          ? await client.getIssue(reference.number)
          : await client.getIssueInRepository(reference.owner, reference.repo, reference.number);
      } catch (error) {
        if (!(error instanceof GitHubApiError && [403, 404].includes(error.status))) throw error;
        console.warn(
          `[swoc27-pr-automation] Cannot read linked issue ${reference.owner}/${reference.repo}#${reference.number}: ${error.message}`
        );
        continue;
      }
      issueCache.set(key, issue);
    }
    if (!issue || issue.pull_request) continue;
    linkedIssues.push({ ...reference, issue });
  }
  return linkedIssues;
}

async function getPullRequestEventFromWorkflowRun(client, run) {
  const relayActions = new Map([
    ['PR Lifecycle Relay', 'opened'],
    ['PR Update Relay', 'synchronize'],
  ]);
  const relayAction = relayActions.get(run.name);
  const expectedPath = {
    'PR Lifecycle Relay': '.github/workflows/pr-lifecycle-relay.yml',
    'PR Update Relay': '.github/workflows/pr-update-relay.yml',
  }[run.name];
  const repositoryFullName = `${client.owner}/${client.repo}`.toLowerCase();
  const sourcePath = run.path?.split('@')[0];
  if (
    !relayAction ||
    sourcePath !== expectedPath ||
    run.event !== 'pull_request' ||
    run.repository?.full_name?.toLowerCase() !== repositoryFullName ||
    !run.head_branch ||
    !run.head_repository?.full_name
  ) {
    console.warn('[swoc27-pr-automation] Workflow run is not a trusted PR relay event.');
    return null;
  }

  const associatedPullRequests = Array.isArray(run.pull_requests) ? run.pull_requests : [];
  if (associatedPullRequests.length !== 1) {
    console.warn(
      `[swoc27-pr-automation] Expected exactly one PR association, found ${associatedPullRequests.length}; skipping automation.`
    );
    return null;
  }

  const association = associatedPullRequests[0];
  const headRepository = run.head_repository.full_name.toLowerCase();
  if (
    !Number.isSafeInteger(association.number) ||
    association.base?.repo?.full_name?.toLowerCase() !== repositoryFullName ||
    association.head?.repo?.full_name?.toLowerCase() !== headRepository ||
    association.head?.ref !== run.head_branch ||
    typeof association.head?.sha !== 'string'
  ) {
    console.warn('[swoc27-pr-automation] Relay PR association does not match its repository and head ref.');
    return null;
  }

  const pullRequest = await client.getPullRequest(association.number);
  if (
    pullRequest.state !== 'open' ||
    pullRequest.base?.repo?.full_name?.toLowerCase() !== repositoryFullName ||
    pullRequest.head?.repo?.full_name?.toLowerCase() !== headRepository ||
    pullRequest.head?.ref !== run.head_branch ||
    pullRequest.head?.sha !== association.head.sha
  ) {
    console.warn('[swoc27-pr-automation] Associated pull request is closed or its head changed; skipping automation.');
    return null;
  }

  return {
    action: relayAction,
    sender: { login: run.actor?.login },
    pull_request: pullRequest,
  };
}

/**
 * Validates SWoC27 PR ownership before synchronizing same-repository issue metadata.
 * The workflow runs trusted base-branch code and never checks out or executes fork code.
 * @param {GitHubClient} client
 * @param {object} event
 */
export async function handlePullRequest(client, event) {
  const pr = event?.pull_request;
  if (!pr) return { skipped: true, reason: 'no-pull-request' };

  const { owner, repo } = getRepository(client, pr);
  const references = extractLinkedIssueReferences(pr.body || '', owner, repo);
  if (references.length === 0) {
    return rejectPullRequest(client, pr, 'No closing issue reference was found in the PR description.');
  }

  const linkedIssues = await resolveLinkedIssues(client, references);
  if (linkedIssues.length === 0) {
    return rejectPullRequest(client, pr, 'The linked issue does not exist or could not be read.');
  }
  const swocIssues = linkedIssues.filter(({ issue }) => getIssueLabels(issue).includes(SWOC27_LABEL));
  if (swocIssues.length === 0) {
    return rejectPullRequest(
      client,
      pr,
      `At least one readable linked issue must carry the \`${SWOC27_LABEL}\` label.`
    );
  }

  for (const { issue } of swocIssues) {
    const reason = getIneligibilityReason(issue);
    if (reason) return rejectPullRequest(client, pr, reason);
  }

  const author = pr.user?.login?.toLowerCase();
  const authorIsAssignee = swocIssues.some(({ issue }) =>
    getIssueAssignees(issue).some((login) => login.toLowerCase() === author)
  );
  if (!authorIsAssignee) {
    return rejectPullRequest(
      client,
      pr,
      `The PR author @${pr.user?.login || 'unknown'} must be assigned to at least one linked eligible SWoC27 issue.`
    );
  }

  const sameRepositoryIssues = linkedIssues.filter(
    ({ owner: issueOwner, repo: issueRepo }) =>
      issueOwner.toLowerCase() === owner.toLowerCase() &&
      issueRepo.toLowerCase() === repo.toLowerCase()
  );
  const syncedMetadata = await synchronizePullRequestMetadata(
    client,
    pr,
    sameRepositoryIssues,
    event
  );
  const existingPrLabels = (pr.labels || []).map(getLabelName);
  if (existingPrLabels.includes('invalid-contribution')) {
    try {
      await client.removeLabel(pr.number, 'invalid-contribution');
    } catch (error) {
      if (!(error instanceof GitHubApiError && error.status === 404)) throw error;
    }
  }

  let reviewerStatus = 'skipped';
  const action = event.action || 'opened';
  const isAuthorMaintainer = author === MAINTAINER_REVIEWER.toLowerCase();
  const alreadyRequested = (pr.requested_reviewers || []).some(
    (reviewer) => reviewer.login?.toLowerCase() === MAINTAINER_REVIEWER.toLowerCase()
  );
  if (
    ['opened', 'reopened', 'ready_for_review'].includes(action) &&
    !isAuthorMaintainer &&
    !alreadyRequested
  ) {
    try {
      await client.requestReviewers(pr.number, [MAINTAINER_REVIEWER]);
      reviewerStatus = 'requested';
    } catch (error) {
      if (error instanceof GitHubApiError && [403, 422].includes(error.status)) {
        console.warn(`[swoc27-pr-automation] Could not request reviewer ${MAINTAINER_REVIEWER}: ${error.message}`);
        reviewerStatus = `error:${error.status}`;
      } else {
        throw error;
      }
    }
  }

  return {
    prNumber: pr.number,
    linkedIssues: linkedIssues.map(
      ({ owner: issueOwner, repo: issueRepo, number }) => `${issueOwner}/${issueRepo}#${number}`
    ),
    ...syncedMetadata,
    reviewerStatus,
  };
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  const repoFull = process.env.GITHUB_REPOSITORY || '';
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const [owner, repo] = repoFull.split('/');
  if (!token || !owner || !repo || !eventPath) {
    throw new Error('Missing required GitHub Actions environment variables.');
  }

  const payload = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
  const client = new GitHubClient({ token, owner, repo });
  const event = payload.workflow_run
    ? await getPullRequestEventFromWorkflowRun(client, payload.workflow_run)
    : payload;
  if (!event) return;

  const result = await handlePullRequest(client, event);
  console.log('[swoc27-pr-automation]', JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error('[swoc27-pr-automation] Error:', error);
    process.exit(1);
  });
}
