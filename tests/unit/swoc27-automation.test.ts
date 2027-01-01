import { describe, it, expect, vi } from 'vitest';
import { GitHubApiError, GitHubClient, SWOC27_LOCK_REF } from '../../.github/scripts/swoc27/github-api.mjs';
import { handleIssueOpened } from '../../.github/scripts/swoc27/issue-instructions.mjs';
import { handleIssueComment } from '../../.github/scripts/swoc27/issue-claim.mjs';
import {
  handlePullRequest,
  synchronizePullRequestMetadata,
} from '../../.github/scripts/swoc27/pr-automation.mjs';
import { handleIssueLabelSync } from '../../.github/scripts/swoc27/label-sync.mjs';
import {
  ISSUE_INSTRUCTIONS_BODY,
  classifyDifficulty,
  countClosingIssueReferences,
  extractLinkedIssueReferences,
  extractLinkedIssueNumbers,
  issueDifficulty,
} from '../../.github/scripts/swoc27/utils.mjs';

function createMockClient(overrides = {}) {
  return Object.assign(new GitHubClient({ token: 'test-token', owner: 'owner', repo: 'repo' }), {
    acquireRepoLock: vi.fn().mockResolvedValue({ lockRef: SWOC27_LOCK_REF, ownerId: 'run-1' }),
    releaseRepoLock: vi.fn().mockResolvedValue(true),
    getIssue: vi.fn(),
    getIssueInRepository: vi.fn(),
    getPullRequest: vi.fn(),
    listOpenClaimedIssues: vi.fn().mockResolvedValue([]),
    addAssignees: vi.fn().mockResolvedValue({}),
    removeAssignees: vi.fn().mockResolvedValue({}),
    listIssueComments: vi.fn().mockResolvedValue([]),
    createComment: vi.fn().mockResolvedValue({}),
    addLabels: vi.fn().mockResolvedValue({}),
    removeLabel: vi.fn().mockResolvedValue({}),
    ensureLabel: vi.fn().mockResolvedValue({}),
    updatePullRequest: vi.fn().mockResolvedValue({}),
    updateIssueComment: vi.fn().mockResolvedValue({}),
    listOpenPullRequests: vi.fn().mockResolvedValue([]),
    listIssueTimeline: vi.fn().mockResolvedValue([]),
    requestReviewers: vi.fn().mockResolvedValue({}),
    getCollaboratorPermission: vi.fn().mockResolvedValue({ permission: 'read' }),
    ...overrides,
  });
}

function expectAcceptedPullRequest(result: Awaited<ReturnType<typeof handlePullRequest>>) {
  if (!('linkedIssues' in result)) {
    throw new Error('Expected the pull request to be accepted.');
  }
  return result;
}

function expectRejectedPullRequest(result: Awaited<ReturnType<typeof handlePullRequest>>) {
  if (!('status' in result) || result.status !== 'rejected') {
    throw new Error('Expected the pull request to be rejected.');
  }
  return result;
}

describe('SWoC27 utilities', () => {
  it('extracts unique closing issue references and counts duplicates', () => {
    const body = 'Closes #12, fixes #34 and Resolves #12';
    expect(extractLinkedIssueNumbers(body)).toEqual([12, 34]);
    expect(countClosingIssueReferences(body)).toBe(3);
  });

  it('extracts qualified closing references but ignores unrelated issue mentions', () => {
    expect(
      extractLinkedIssueReferences(
        'Fixes #14, closes other/project#28\nRelated to #91\nResolves OTHER/project#28',
        'owner',
        'repo'
      )
    ).toEqual([
      { owner: 'owner', repo: 'repo', number: 14 },
      { owner: 'other', repo: 'project', number: 28 },
    ]);
  });

  it('recognizes exactly one current difficulty label', () => {
    expect(issueDifficulty(['SWoC27', 'Easy'])).toBe('Easy');
    expect(issueDifficulty(['Easy', 'Hard'])).toBeNull();
  });

  it('classifies clear task scopes and leaves unclear work for maintainers', () => {
    expect(classifyDifficulty('Documentation typo', '')).toBe('Easy');
    expect(classifyDifficulty('Feature enhancement', '')).toBe('Medium');
    expect(classifyDifficulty('API integration', '')).toBe('Hard');
    expect(classifyDifficulty('Improve the workspace', '')).toBeNull();
  });
});

describe('SWoC27 issue onboarding', () => {
  it('posts the supplied onboarding comment once and assigns a clear difficulty', async () => {
    const client = createMockClient({
      listIssueComments: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ body: ISSUE_INSTRUCTIONS_BODY }]),
    });
    const event = {
      issue: { number: 10, title: 'Documentation typo', body: 'Fix a typo in the readme.', labels: [] },
    };

    const first = await handleIssueOpened(client, event);
    expect(first.commented).toBe(true);
    expect(first.difficulty).toBe('Easy');
    expect(client.createComment).toHaveBeenCalledWith(10, ISSUE_INSTRUCTIONS_BODY);
    expect(client.addLabels).toHaveBeenCalledWith(10, expect.arrayContaining(['SWoC27', 'Easy']));

    const second = await handleIssueOpened(client, event);
    expect(second.commented).toBe(false);
    expect(client.createComment).toHaveBeenCalledTimes(1);
  });

  it('flags ambiguous difficulty for maintainer review instead of guessing', async () => {
    const client = createMockClient();
    const result = await handleIssueOpened(client, {
      issue: { number: 11, title: 'Integrate documentation feature', body: 'Add a new feature.', labels: [] },
    });

    expect(result.difficulty).toBeNull();
    expect(result.needsMaintainerReview).toBe(true);
    expect(client.addLabels).toHaveBeenCalledWith(11, ['needs-maintainer-review']);
  });

  it('migrates an existing issue without reposting onboarding instructions', async () => {
    const client = createMockClient();
    const result = await handleIssueOpened(
      client,
      {
        issue: {
          number: 12,
          title: 'Add workbench preferences',
          body: 'Persist panel sizes across reloads.',
          labels: ['wocs', 'level 3', 'frontend'],
        },
      },
      { postInstructions: false, difficultyOverride: 'Medium' }
    );

    expect(result.difficulty).toBe('Medium');
    expect(result.commented).toBe(false);
    expect(client.listIssueComments).not.toHaveBeenCalled();
    expect(client.createComment).not.toHaveBeenCalled();
    expect(client.removeLabel).toHaveBeenCalledWith(12, 'wocs');
    expect(client.removeLabel).toHaveBeenCalledWith(12, 'level 3');
    expect(client.addLabels).toHaveBeenCalledWith(12, expect.arrayContaining(['SWoC27', 'Medium']));
  });
});

describe('SWoC27 claims', () => {
  it('allows the fifth claim and marks the issue before assigning the user', async () => {
    const client = createMockClient({
      getIssue: vi.fn().mockResolvedValue({
        number: 50,
        state: 'open',
        assignees: [],
        labels: [{ name: 'SWoC27' }, { name: 'Easy' }],
      }),
      listOpenClaimedIssues: vi.fn().mockResolvedValue([1, 2, 3, 4].map((number) => ({ number }))),
    });

    const result = await handleIssueComment(
      client,
      { issue: { number: 50 }, comment: { body: '/claim', user: { login: 'alice', type: 'User' } } },
      { baseSha: 'abc123' }
    );

    expect(result.status).toBe('claimed');
    expect(result.openCount).toBe(5);
    expect(client.addLabels).toHaveBeenCalledWith(50, ['claimed']);
    expect(client.addLabels.mock.invocationCallOrder[0]).toBeLessThan(client.addAssignees.mock.invocationCallOrder[0]);
    expect(client.releaseRepoLock).toHaveBeenCalled();
  });

  it('rejects the sixth active claim without assigning it', async () => {
    const client = createMockClient({
      getIssue: vi.fn().mockResolvedValue({
        number: 51,
        state: 'open',
        assignees: [],
        labels: [{ name: 'SWoC27' }, { name: 'Medium' }],
      }),
      listOpenClaimedIssues: vi.fn().mockResolvedValue([1, 2, 3, 4, 5].map((number) => ({ number }))),
    });

    const result = await handleIssueComment(
      client,
      { issue: { number: 51 }, comment: { body: '/claim', user: { login: 'alice', type: 'User' } } },
      { baseSha: 'abc123' }
    );

    expect(result.status).toBe('rejected-limit-reached');
    expect(client.addAssignees).not.toHaveBeenCalled();
  });

  it('rejects a self-assigned issue missing the claim marker when the user is at the limit', async () => {
    const client = createMockClient({
      getIssue: vi.fn().mockResolvedValue({
        number: 55,
        state: 'open',
        assignees: [{ login: 'alice' }],
        labels: ['SWoC27', 'Easy'],
      }),
      listOpenClaimedIssues: vi.fn().mockResolvedValue([1, 2, 3, 4, 5].map((number) => ({ number }))),
    });

    const result = await handleIssueComment(
      client,
      { issue: { number: 55 }, comment: { body: '/claim', user: { login: 'alice', type: 'User' } } },
      { baseSha: 'abc123' }
    );

    expect(result.status).toBe('rejected-limit-reached');
    expect(client.addLabels).not.toHaveBeenCalled();
    expect(client.addAssignees).not.toHaveBeenCalled();
  });

  it('counts a self-assigned issue missing the claim marker as a new claim', async () => {
    const client = createMockClient({
      getIssue: vi.fn().mockResolvedValue({
        number: 56,
        state: 'open',
        assignees: [{ login: 'alice' }],
        labels: ['SWoC27', 'Easy'],
      }),
      listOpenClaimedIssues: vi.fn().mockResolvedValue([1, 2, 3, 4].map((number) => ({ number }))),
    });

    const result = await handleIssueComment(
      client,
      { issue: { number: 56 }, comment: { body: '/claim', user: { login: 'alice', type: 'User' } } },
      { baseSha: 'abc123' }
    );

    expect(result.status).toBe('claimed');
    expect(result.openCount).toBe(5);
    expect(client.addLabels).toHaveBeenCalledWith(56, ['claimed']);
    expect(client.addAssignees).not.toHaveBeenCalled();
  });

  it('rejects ineligible issues and duplicate claims', async () => {
    const unclassifiedClient = createMockClient({
      getIssue: vi.fn().mockResolvedValue({ number: 52, state: 'open', assignees: [], labels: ['SWoC27'] }),
    });
    const unclassified = await handleIssueComment(
      unclassifiedClient,
      { issue: { number: 52 }, comment: { body: '/claim', user: { login: 'alice', type: 'User' } } },
      { baseSha: 'abc123' }
    );
    expect(unclassified.status).toBe('rejected-ineligible');
    expect(unclassifiedClient.listOpenClaimedIssues).not.toHaveBeenCalled();

    const duplicateClient = createMockClient({
      getIssue: vi.fn().mockResolvedValue({
        number: 53,
        state: 'open',
        assignees: [{ login: 'bob' }],
        labels: ['SWoC27', 'Hard', 'claimed'],
      }),
    });
    const duplicate = await handleIssueComment(
      duplicateClient,
      { issue: { number: 53 }, comment: { body: '/claim', user: { login: 'alice', type: 'User' } } },
      { baseSha: 'abc123' }
    );
    expect(duplicate.status).toBe('rejected-already-assigned');
    expect(duplicateClient.addAssignees).not.toHaveBeenCalled();
  });

  it('counts only open SWoC27 issues claimed through the workflow', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Map(),
      text: async () => JSON.stringify([
        { number: 1, state: 'open', labels: [{ name: 'SWoC27' }, { name: 'claimed' }] },
        { number: 2, state: 'open', labels: [{ name: 'SWoC27' }] },
        { number: 3, state: 'closed', labels: [{ name: 'SWoC27' }, { name: 'claimed' }] },
        { number: 4, state: 'open', pull_request: {}, labels: [{ name: 'SWoC27' }, { name: 'claimed' }] },
      ]),
    });
    const client = new GitHubClient({ token: 't', owner: 'o', repo: 'r', fetchImpl: fetchMock });

    const claims = await client.listOpenClaimedIssues('alice');
    expect(claims.map((issue) => issue.number)).toEqual([1]);
    expect(fetchMock.mock.calls[0][0]).toContain('state=open');
    expect(fetchMock.mock.calls[0][0]).toContain('assignee=alice');
  });

  it('allows only the claimant or a maintainer to unclaim', async () => {
    const issue = {
      number: 54,
      state: 'open',
      labels: ['SWoC27', 'Medium', 'claimed'],
      assignees: [{ login: 'alice' }],
    };
    const unauthorizedClient = createMockClient({
      getIssue: vi.fn().mockResolvedValue(issue),
      getCollaboratorPermission: vi.fn().mockResolvedValue({ permission: 'read' }),
    });
    const unauthorized = await handleIssueComment(
      unauthorizedClient,
      {
        issue: { number: 54 },
        comment: { body: '/unclaim', user: { login: 'bob', type: 'User' } },
      },
      { baseSha: 'abc123' }
    );
    expect(unauthorized.status).toBe('rejected-unauthorized');
    expect(unauthorizedClient.removeAssignees).not.toHaveBeenCalled();

    const maintainerClient = createMockClient({
      getIssue: vi.fn().mockResolvedValue({
        ...issue,
        assignees: [{ login: 'alice' }, { login: 'bob' }],
      }),
      getCollaboratorPermission: vi.fn().mockResolvedValue({ permission: 'maintain' }),
    });
    const unclaimed = await handleIssueComment(
      maintainerClient,
      {
        issue: { number: 54 },
        comment: { body: '/unclaim', user: { login: 'maintainer', type: 'User' } },
      },
      { baseSha: 'abc123' }
    );
    expect(unclaimed.status).toBe('unclaimed');
    expect(maintainerClient.removeAssignees).toHaveBeenCalledWith(54, ['alice', 'bob']);
    expect(maintainerClient.removeLabel).toHaveBeenCalledWith(54, 'claimed');
  });

  it('lets a claimant unassign only themselves when an issue has multiple assignees', async () => {
    const client = createMockClient({
      getIssue: vi.fn().mockResolvedValue({
        number: 57,
        state: 'open',
        labels: ['SWoC27', 'Medium', 'claimed'],
        assignees: [{ login: 'alice' }, { login: 'bob' }],
      }),
    });

    const result = await handleIssueComment(
      client,
      {
        issue: { number: 57 },
        comment: { body: '/unclaim', user: { login: 'alice', type: 'User' } },
      },
      { baseSha: 'abc123' }
    );

    expect(result.status).toBe('unclaimed');
    expect(result.removedAssignees).toEqual(['alice']);
    expect(client.acquireRepoLock).toHaveBeenCalledWith('abc123', expect.any(Object));
    expect(client.acquireRepoLock.mock.invocationCallOrder[0]).toBeLessThan(
      client.getIssue.mock.invocationCallOrder[0]
    );
    expect(client.releaseRepoLock).toHaveBeenCalled();
    expect(client.removeAssignees).toHaveBeenCalledWith(57, ['alice']);
    expect(client.removeLabel).not.toHaveBeenCalledWith(57, 'claimed');
    expect(client.createComment).toHaveBeenCalledWith(
      57,
      expect.stringContaining('@bob')
    );
  });

  it('serializes competing claims with GitHub atomic reference creation', async () => {
    let refAttempts = 0;
    const fetchMock = vi.fn().mockImplementation(async (url, init) => {
      if (init.method === 'GET' && url.endsWith('/git/commits/base-sha')) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          text: async () => JSON.stringify({ tree: { sha: 'tree-sha' } }),
        };
      }
      if (init.method === 'POST' && url.endsWith('/git/commits')) {
        return {
          ok: true,
          status: 201,
          headers: new Map(),
          text: async () => JSON.stringify({ sha: 'lock-sha' }),
        };
      }
      if (init.method === 'POST' && url.endsWith('/git/refs')) {
        refAttempts += 1;
        return refAttempts === 1
          ? {
              ok: false,
              status: 422,
              headers: new Map(),
              text: async () => JSON.stringify({ message: 'Reference already exists' }),
            }
          : {
              ok: true,
              status: 201,
              headers: new Map(),
              text: async () => JSON.stringify({ ref: SWOC27_LOCK_REF }),
            };
      }
      if (init.method === 'GET' && url.endsWith('/git/ref/swoc27/claim-lock')) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          text: async () => JSON.stringify({ object: { sha: 'existing-lock' } }),
        };
      }
      if (init.method === 'GET' && url.endsWith('/git/commits/existing-lock')) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          text: async () => JSON.stringify({ message: JSON.stringify({ ownerId: 'other-run' }) }),
        };
      }
      return { ok: false, status: 404, headers: new Map(), text: async () => '' };
    });
    const client = new GitHubClient({ token: 't', owner: 'o', repo: 'r', fetchImpl: fetchMock });

    const lock = await client.acquireRepoLock('base-sha', {
      ownerId: 'my-run',
      maxWaitAttempts: 2,
      baseDelayMs: 1,
    });

    expect(lock.lockRef).toBe(SWOC27_LOCK_REF);
    expect(refAttempts).toBe(2);
  });
});

describe('SWoC27 PR validation and metadata synchronization', () => {
  const validIssue = {
    number: 101,
    state: 'open',
    labels: ['SWoC27', 'Easy', 'frontend', 'claimed'],
    assignees: [{ login: 'alice' }],
  };

  it('accepts only the assigned contributor and copies the issue labels', async () => {
    const client = createMockClient({ getIssue: vi.fn().mockResolvedValue(validIssue) });
    const result = expectAcceptedPullRequest(await handlePullRequest(client, {
      action: 'opened',
      pull_request: {
        number: 202,
        state: 'open',
        body: 'Closes #101',
        user: { login: 'alice' },
        labels: [],
        assignees: [],
        requested_reviewers: [],
      },
    }));

    expect(result).not.toHaveProperty('status');
    expect(result.labelsAdded).toEqual(expect.arrayContaining(['SWoC27', 'Easy', 'frontend']));
    expect(result.reviewerStatus).toBe('requested');
    expect(client.addAssignees).toHaveBeenCalledWith(202, ['alice']);
    expect(client.requestReviewers).toHaveBeenCalledWith(202, ['shashankkshyp']);
  });

  it('rejects a missing closing reference, comments, labels, and closes the PR', async () => {
    const client = createMockClient();
    const result = expectRejectedPullRequest(await handlePullRequest(client, {
      pull_request: {
        number: 203,
        state: 'open',
        body: 'Related to #101',
        user: { login: 'alice' },
        labels: [],
      },
    }));

    expect(result.status).toBe('rejected');
    expect(client.ensureLabel).toHaveBeenCalledWith('invalid-contribution', expect.any(Object));
    expect(client.addLabels).toHaveBeenCalledWith(203, ['invalid-contribution']);
    expect(client.createComment).toHaveBeenCalled();
    expect(client.updatePullRequest).toHaveBeenCalledWith(203, { state: 'closed' });
    expect(client.getIssue).not.toHaveBeenCalled();
  });

  it('accepts multiple linked issues and ignores unrelated issue mentions', async () => {
    const client = createMockClient({
      getIssue: vi.fn().mockImplementation(async (number) => ({ ...validIssue, number })),
    });
    const result = expectAcceptedPullRequest(await handlePullRequest(client, {
      pull_request: {
        number: 203,
        state: 'open',
        body: 'Closes #101\nFixes #102\nRelated issue: #103',
        user: { login: 'alice' },
        labels: [],
        assignees: [],
        requested_reviewers: [],
      },
    }));

    expect(result.linkedIssues).toEqual(['owner/repo#101', 'owner/repo#102']);
    expect(client.getIssue).toHaveBeenCalledTimes(2);
  });

  it('unions labels and assignees from multiple issues without overwriting manual PR metadata', async () => {
    const client = createMockClient({
      getIssue: vi.fn()
        .mockResolvedValueOnce({
          ...validIssue,
          labels: ['SWoC27', 'Medium', 'bug', 'claimed'],
          assignees: [{ login: 'alice' }, { login: 'bob' }],
        })
        .mockResolvedValueOnce({
          ...validIssue,
          number: 102,
          labels: ['SWoC27', 'Medium', 'backend', 'claimed'],
          assignees: [{ login: 'bob' }, { login: 'charlie' }],
        }),
    });
    const result = expectAcceptedPullRequest(await handlePullRequest(client, {
      pull_request: {
        number: 203,
        state: 'open',
        body: 'Fixes #101\nCloses #102',
        user: { login: 'alice' },
        labels: [{ name: 'manual-label' }],
        assignees: [{ login: 'manual-user' }],
        requested_reviewers: [],
      },
    }));

    expect(result.labelsAdded).toEqual(['SWoC27', 'Medium', 'bug', 'claimed', 'backend']);
    expect(result.assigneesAdded).toEqual(['alice', 'bob', 'charlie']);
    expect(client.addLabels).toHaveBeenCalledWith(203, ['SWoC27', 'Medium', 'bug', 'claimed', 'backend']);
    expect(client.addAssignees).toHaveBeenCalledWith(203, ['alice', 'bob', 'charlie']);
    expect(client.removeLabel).not.toHaveBeenCalled();
    expect(client.removeAssignees).not.toHaveBeenCalled();
  });

  it('validates fully-qualified linked issues without syncing cross-repository metadata', async () => {
    const client = createMockClient({
      getIssue: vi.fn().mockResolvedValue(validIssue),
      getIssueInRepository: vi.fn().mockResolvedValue({
        number: 5,
        state: 'open',
        labels: ['external-label'],
        assignees: [{ login: 'external-assignee' }],
      }),
    });
    const result = expectAcceptedPullRequest(await handlePullRequest(client, {
      pull_request: {
        number: 204,
        state: 'open',
        body: 'Fixes #101\nCloses other/project#5',
        user: { login: 'alice' },
        labels: [],
        assignees: [],
        requested_reviewers: [],
      },
    }));

    expect(result.linkedIssues).toEqual(['owner/repo#101', 'other/project#5']);
    expect(client.getIssueInRepository).toHaveBeenCalledWith('other', 'project', 5);
    expect(client.addLabels).toHaveBeenCalledWith(204, ['SWoC27', 'Easy', 'frontend', 'claimed']);
    expect(client.addAssignees).toHaveBeenCalledWith(204, ['alice']);
  });

  it('rejects PR authors who are not assigned to a linked issue', async () => {
    const client = createMockClient({ getIssue: vi.fn().mockResolvedValue(validIssue) });
    const result = expectRejectedPullRequest(await handlePullRequest(client, {
      pull_request: {
        number: 204,
        state: 'open',
        body: 'Fixes #101',
        user: { login: 'mallory' },
        labels: [],
      },
    }));

    expect(result.status).toBe('rejected');
    expect(result.reason).toContain('@mallory');
    expect(client.updatePullRequest).toHaveBeenCalledWith(204, { state: 'closed' });
  });

  it('rejects references to nonexistent issues', async () => {
    const client = createMockClient({
      getIssue: vi.fn().mockRejectedValue(new GitHubApiError('Not found', 404)),
    });
    const result = expectRejectedPullRequest(await handlePullRequest(client, {
      pull_request: {
        number: 205,
        state: 'open',
        body: 'Resolves #999',
        user: { login: 'alice' },
        labels: [],
      },
    }));

    expect(result.status).toBe('rejected');
    expect(result.reason).toContain('does not exist');
  });

  it('reconciles issue label and assignee changes without removing manual PR metadata', async () => {
    const previousState = Buffer.from(JSON.stringify({
      labels: ['Easy', 'frontend'],
      assignees: ['old-assignee'],
    })).toString('base64url');
    const pr = {
      number: 301,
      state: 'open',
      body: 'Resolves #99',
      user: { login: 'alice' },
      labels: [{ name: 'SWoC27' }, { name: 'Easy' }, { name: 'frontend' }, { name: 'custom-pr-label' }],
      assignees: [{ login: 'old-assignee' }, { login: 'manual-assignee' }],
      requested_reviewers: [],
    };
    const client = createMockClient({
      listIssueComments: vi.fn().mockResolvedValue([{
        user: { login: 'github-actions[bot]' },
        body: `<!-- nexus-pr-metadata-sync:v1:${previousState} -->`,
      }]),
      listIssueTimeline: vi.fn().mockResolvedValue([{
        event: 'cross-referenced',
        source: {
          issue: {
            pull_request: {
              url: 'https://api.github.com/repos/owner/repo/pulls/301',
            },
          },
        },
      }]),
      getPullRequest: vi.fn().mockResolvedValue(pr),
      getIssue: vi.fn().mockResolvedValue({
        number: 99,
        state: 'open',
        labels: ['SWoC27', 'Hard', 'backend', 'claimed'],
        assignees: [{ login: 'new-assignee' }],
      }),
    });

    const result = await handleIssueLabelSync(client, {
      action: 'labeled',
      issue: { number: 99, labels: ['SWoC27', 'Hard', 'backend', 'claimed'] },
    });

    expect(result.updatedPrs).toHaveLength(1);
    expect(client.removeLabel).toHaveBeenCalledWith(301, 'Easy');
    expect(client.removeLabel).toHaveBeenCalledWith(301, 'frontend');
    expect(client.addLabels).toHaveBeenCalledWith(301, ['Hard', 'backend', 'claimed']);
    expect(client.removeLabel).not.toHaveBeenCalledWith(301, 'custom-pr-label');
    expect(client.addAssignees).toHaveBeenCalledWith(301, ['new-assignee']);
    expect(client.removeAssignees).toHaveBeenCalledWith(301, ['old-assignee']);
    expect(client.removeAssignees).not.toHaveBeenCalledWith(301, ['manual-assignee']);
  });

  it('does not remove a PR label that a contributor manually changed', async () => {
    const previousState = Buffer.from(JSON.stringify({
      labels: ['Easy'],
      assignees: [],
    })).toString('base64url');
    const client = createMockClient({
      listIssueComments: vi.fn().mockResolvedValue([{
        user: { login: 'github-actions[bot]' },
        body: `<!-- nexus-pr-metadata-sync:v1:${previousState} -->`,
      }]),
    });
    const pr = {
      number: 302,
      labels: [{ name: 'manual-label' }],
      assignees: [],
    };

    await synchronizePullRequestMetadata(
      client,
      pr,
      [{
        issue: {
          labels: ['SWoC27', 'Hard', 'backend'],
          assignees: [],
        },
      }],
      {
        action: 'unlabeled',
        label: { name: 'Easy' },
        sender: { login: 'alice' },
      }
    );

    expect(client.removeLabel).not.toHaveBeenCalled();
    expect(client.addLabels).toHaveBeenCalledWith(302, ['SWoC27', 'Hard', 'backend']);
  });
});
