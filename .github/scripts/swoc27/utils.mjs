/**
 * Shared utilities for SWoC27 GitHub automation.
 * Pure functions with no external dependencies for easy unit testing.
 */

export const SWOC27_LABEL = 'SWoC27';
export const DIFFICULTY_LABELS = ['Easy', 'Medium', 'Hard'];
export const CATEGORY_LABELS = [
  'accessibility',
  'backend',
  'bug',
  'dependencies',
  'documentation',
  'enhancement',
  'feature',
  'frontend',
  'javascript',
  'testing',
];
export const MAINTAINER_REVIEWER = 'shashankkshyp';
export const MAX_OPEN_CLAIMED_ISSUES = 5;
const CLOSING_REFERENCE_REGEX =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+))?#(\d+)\b/gi;

// Use a fresh matcher for each scan so a prior global-regexp operation cannot
// carry a non-zero lastIndex into the next independent text parse.
function* closingReferenceMatches(text) {
  const matcher = new RegExp(CLOSING_REFERENCE_REGEX.source, CLOSING_REFERENCE_REGEX.flags);
  let match;
  while ((match = matcher.exec(text)) !== null) {
    yield match;
  }
}

export const ISSUE_INSTRUCTIONS_MARKER = 'Welcome to Nexus | SWoC 2027!';
export const ISSUE_INSTRUCTIONS_BODY = `👋 Welcome to Nexus | SWoC 2027!

Want to contribute? Follow these steps:

1. ⭐ Star our repository: [https://github.com/shashankkshyp/Nexus](https://github.com/shashankkshyp/Nexus)
2. 💬 Join our WhatsApp community: [https://chat.whatsapp.com/JYsSwMsdh5aBl8FY7jBs2Y](https://chat.whatsapp.com/JYsSwMsdh5aBl8FY7jBs2Y)
3. Claim your issue by commenting \`/claim\`.
4. Wait for assignment confirmation before starting.
5. Each contributor can claim a maximum of 5 active issues.
**Important:**

- Work only on issues assigned to you.
- PRs from contributors other than the assigned issue owner will not be accepted.
- Every PR must reference its assigned issue.
Happy contributing! 🚀`;

const EASY_TASK = /\b(documentation|docs?|readme|typo|copy(?:writing)?|minor (?:fix(?:es)?|bugs?)|simple (?:ui|user interface)|small ui|styling)\b/i;
const MEDIUM_TASK = /\b(features?|enhancements?|moderate (?:bugs?|fix(?:es)?)|implement(?:ation)?|add support for|improvements?)\b/i;
const HARD_TASK = /\b(architecture|architectural|integrations?|integrat(?:e|ing)|substantial backend|database migration|authentication redesign|large[- ]scale|cross[- ]service)\b/i;

/**
 * Returns a difficulty only when the issue text gives one clear scope signal.
 * Ambiguous or unclassified work is left for a maintainer instead of guessed.
 * @param {string} title
 * @param {string} body
 * @returns {'Easy' | 'Medium' | 'Hard' | null}
 */
export function classifyDifficulty(title = '', body = '') {
  const text = `${title}\n${body}`;
  const matches = [];
  if (EASY_TASK.test(text)) matches.push('Easy');
  if (MEDIUM_TASK.test(text)) matches.push('Medium');
  if (HARD_TASK.test(text)) matches.push('Hard');
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Validates a GitHub username against GitHub's username rules.
 * @param {string} username
 * @returns {boolean}
 */
export function isValidGitHubUsername(username) {
  if (typeof username !== 'string' || username.length === 0 || username.length > 39) {
    return false;
  }
  return /^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}$/.test(username);
}

/**
 * Extracts unique linked issue numbers from closing references in text.
 * @param {string} text
 * @returns {number[]} Deduplicated list of positive issue numbers
 */
export function extractLinkedIssueNumbers(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return [];
  }
  const numbers = new Set();
  let match;
  for (const match of closingReferenceMatches(text)) {
    const num = Number.parseInt(match[3], 10);
    if (Number.isSafeInteger(num) && num > 0) {
      numbers.add(num);
    }
  }
  return Array.from(numbers);
}

/**
 * Extracts deduplicated closing references, resolving shorthand references to
 * the supplied repository and preserving fully-qualified cross-repository refs.
 * @param {string} text
 * @param {string} defaultOwner
 * @param {string} defaultRepo
 * @returns {{owner: string, repo: string, number: number}[]}
 */
export function extractLinkedIssueReferences(text, defaultOwner, defaultRepo) {
  if (typeof text !== 'string' || !text.trim()) return [];

  const references = new Map();
  for (const match of closingReferenceMatches(text)) {
    const number = Number.parseInt(match[3], 10);
    if (!Number.isSafeInteger(number) || number < 1) continue;

    const owner = match[1] || defaultOwner;
    const repo = match[2] || defaultRepo;
    if (
      typeof owner !== 'string' ||
      typeof repo !== 'string' ||
      !/^[a-zA-Z0-9_.-]+$/.test(owner) ||
      !/^[a-zA-Z0-9_.-]+$/.test(repo) ||
      owner === '.' ||
      owner === '..' ||
      repo === '.' ||
      repo === '..'
    ) {
      continue;
    }

    const normalizedOwner = owner.toLowerCase();
    const normalizedRepo = repo.toLowerCase();

    const key = `${normalizedOwner}/${normalizedRepo}#${number}`;
    references.set(key, { owner: normalizedOwner, repo: normalizedRepo, number });
  }
  return Array.from(references.values());
}

/**
 * Extracts all issue-number references from a PR description.
 * @param {string} text
 * @returns {number[]} Deduplicated list of positive issue numbers
 */
export function extractIssueNumbers(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const numbers = new Set();
  for (const match of text.matchAll(/#(\d+)\b/g)) {
    const number = Number.parseInt(match[1], 10);
    if (Number.isSafeInteger(number) && number > 0) numbers.add(number);
  }
  return Array.from(numbers);
}

/**
 * Counts closing references, including repeated references to the same issue.
 * @param {string} text
 * @returns {number}
 */
export function countClosingIssueReferences(text) {
  if (typeof text !== 'string' || !text.trim()) return 0;
  return Array.from(closingReferenceMatches(text)).length;
}

/**
 * Parses a slash command from an issue comment body.
 * @param {string} body
 * @returns {'claim' | 'unclaim' | null}
 */
export function parseSlashCommand(body) {
  if (typeof body !== 'string') return null;
  const firstLine = body.trim().split(/\r?\n/)[0].trim().toLowerCase();
  if (firstLine === '/claim') return 'claim';
  if (firstLine === '/unclaim') return 'unclaim';
  return null;
}

const CLASSIFICATION_RULES = [
  { label: 'bug', keywords: ['bug', 'error', 'crash', 'broken', 'fix', 'exception', 'fail'] },
  { label: 'enhancement', keywords: ['feature', 'enhancement', 'improve', 'support', 'add '] },
  { label: 'documentation', keywords: ['docs', 'documentation', 'readme', 'typo', 'guide'] },
  { label: 'frontend', keywords: ['frontend', 'ui', 'css', 'react', 'next.js', 'component', 'tailwind'] },
  { label: 'backend', keywords: ['backend', 'api', 'server', 'database', 'convex', 'auth', 'webhook'] },
  { label: 'testing', keywords: ['test', 'vitest', 'unit test', 'e2e', 'coverage'] },
];

/**
 * Automatically classifies an issue or PR by category, never by difficulty.
 * @param {string} title
 * @param {string} body
 * @returns {string[]}
 */
export function classifyText(title = '', body = '') {
  const haystack = `${title}\n${body}`.toLowerCase();
  return CLASSIFICATION_RULES
    .filter((rule) => rule.keywords.some((kw) => haystack.includes(kw)))
    .map((rule) => rule.label);
}

/**
 * Merges labels without duplicates or conflicting difficulty assignments.
 * @param {string[]} existingLabels
 * @param {string[]} inheritedLabels
 * @param {string[]} autoClassifiedLabels
 * @returns {string[]}
 */
export function mergeLabelsSafely(existingLabels = [], inheritedLabels = [], autoClassifiedLabels = []) {
  const result = new Set(existingLabels);
  for (const label of inheritedLabels) result.add(label);

  const inheritedDifficulty = inheritedLabels.filter((label) => DIFFICULTY_LABELS.includes(label));
  if (inheritedDifficulty.length === 1) {
    for (const label of DIFFICULTY_LABELS) result.delete(label);
    result.add(inheritedDifficulty[0]);
  }

  for (const label of autoClassifiedLabels) {
    if (!CATEGORY_LABELS.includes(label)) continue;
    if (label === 'bug' && result.has('enhancement')) continue;
    if (label === 'enhancement' && result.has('bug')) continue;
    result.add(label);
  }
  return Array.from(result);
}

export function issueDifficulty(labels = []) {
  const found = labels.filter((label) => DIFFICULTY_LABELS.includes(label));
  return found.length === 1 ? found[0] : null;
}
