/**
 * Root AGENTS.md template: written into the vault on init; never touches an existing file.
 *
 * Two templates: layered uses AGENTS_TEMPLATE (raw / notes subdirectories / group / WORKFLOW paths all exist),
 * flat uses AGENTS_TEMPLATE_FLAT (only notes/ + journal, no raw / archive / WORKFLOW).
 * Flat does not write one by default (0.1.0 vaults upgrading must not gain extra files); users opt in with
 * `zk-kit init --with-agents` or "Write AGENTS.md template" in settings — otherwise a default install has
 * neither conventions nor a weekly rhythm reminder.
 *
 * Why a separate file: it is human-readable documentation, not logic; keeping it here also makes comparison
 * with docs/features/memory.md rules (memory budget / MEMORY entry format) easy.
 * Do not make runtime messages point only to docs/: after publishing, docs live in the profile's node_modules
 * and the agent cannot reach them; lint's outdated-template hint includes the full template text
 * (see LintTemplateBucket.currentText in lib/lint.ts).
 *
 * Length is a design constraint: AGENTS.md counts against the injection budget (default 500 words,
 * 2 CJK chars = 1 word) and is **never truncated**; if the template eats half the budget, USER / MEMORY have
 * no room — so keep rules only, no tutorials.
 * Target ≤190 words (AGENTS_TEMPLATE measured 157, AGENTS_TEMPLATE_FLAT 82), locked by unit tests.
 * The first line `<!-- zdiary-template: vN -->` is the version marker: lint uses it to report
 * "this vault's AGENTS.md is outdated"; report only, never overwrite (users may edit templates).
 */
/** Template version: bump by 1 when the template changes; lint uses it to detect old vault templates */
export const TEMPLATE_VERSION = 12;
/** First-line version marker (4 words measured); no date — dated markers cost 6 words, wasting 2 */
export const TEMPLATE_MARK = `<!-- zdiary-template: v${TEMPLATE_VERSION} -->`;
/** Version marker regex (internal; external callers use `templateVersionOf` to avoid another definition) */
const TEMPLATE_MARK_RE = /<!--\s*zdiary-template:\s*v(\d+)\s*-->/;
/**
 * Template version in AGENTS.md; returns 0 when no marker.
 * Reads only the marker, no body sentinel validation — sentinels are lint's job; the memory page just needs a readable version.
 */
export function templateVersionOf(body) {
    const hit = TEMPLATE_MARK_RE.exec(String(body ?? ''));
    return hit ? Number(hit[1]) : 0;
}
/**
 * WORKFLOW.md template version: **independent** of `TEMPLATE_VERSION`.
 *
 * Why independent: the two files evolve separately (AGENTS is injected, WORKFLOW is read on demand); with one
 * shared number, "AGENTS bumped to v12, WORKFLOW unchanged" would mark WORKFLOW outdated — and someone bumping
 * only AGENTS would not think to touch WORKFLOW, leaving the old number forever. WORKFLOW.md at v12 and earlier
 * used `zdiary-template` on its first line; `workflowVersionOf` returns 0 for those (lint reports "legacy marker",
 * not "v0 template").
 */
export const WORKFLOW_VERSION = 1;
export const WORKFLOW_MARK = `<!-- zdiary-workflow: v${WORKFLOW_VERSION} -->`;
const WORKFLOW_MARK_RE = /<!--\s*zdiary-workflow:\s*v(\d+)\s*-->/;
/** WORKFLOW.md version; returns 0 without the new marker (including legacy shared markers up to v12) */
export function workflowVersionOf(body) {
    const hit = WORKFLOW_MARK_RE.exec(String(body ?? ''));
    return hit ? Number(hit[1]) : 0;
}
/** Legacy WORKFLOW.md first line: shared marker with AGENTS (v12 and earlier) */
export const WORKFLOW_LEGACY_MARK_RE = /<!--\s*zdiary-template:\s*v(\d+)\s*-->/;
/**
 * Body sentinels for the current WORKFLOW.md version: catch a marker at the new version whose body is still old.
 * Only picks definite "new-only / old-removed" text, no semantic judgment.
 */
export const WORKFLOW_SENTINELS = {
    1: { required: ['zk_memory_write', 'zk_rename'] },
};
/**
 * Body sentinels for the current version: only checks files whose marker already claims the current version,
 * catching "someone changed the first-line number to vN but the body is still old".
 */
export const TEMPLATE_SENTINELS = {
    8: { required: ['read the source to verify'], forbidden: ['DSH does not load automatically', 'drop from the bottom'] },
    9: { required: ['read the source to verify', 'Check zk_context headroom before editing MEMORY'], forbidden: ['DSH does not load automatically', 'drop from the bottom'] },
    10: { required: ['read the source to verify', 'Check zk_context headroom before editing MEMORY', 'zk_walk'], forbidden: ['DSH does not load automatically', 'drop from the bottom'] },
    11: {
        required: ['read the source to verify', 'Check zk_context headroom before editing MEMORY', 'zk_walk', 'CJK body search combines substring search'],
        forbidden: ['DSH does not load automatically', 'drop from the bottom', 'full-text index does not segment CJK', 'FTS does not segment CJK', 'use tags for CJK queries'],
    },
    12: {
        required: ['read the source to verify', 'Check zk_context headroom before editing MEMORY', 'zk_walk'],
        forbidden: ['DSH does not load automatically', 'drop from the bottom', 'full-text index does not segment CJK', 'FTS does not segment CJK', 'use tags for CJK queries', 'worth searching', 'CJK body search combines substring search', 'CJK body or tags'],
    },
};
export const AGENTS_TEMPLATE = `${TEMPLATE_MARK}

# Knowledge Base Conventions

## Layout

raw/ read-only material · notes/sources/ sources
notes/{concepts,entities,patterns}/ atomic notes · archive/ retired (never deleted)

## Before Writing

1. Deduplicate with zk_query / zk_search; one-hop check with zk_walk.
2. One note per idea; title states the conclusion; filename via zk_new name (8–14 chars); sources use type=source, conclusions use type=concept (directory follows type, never notes/ root); connect with zk_link.
3. Supersede outdated conclusions with zk_supersede (dry run by default, include reason): never delete files or rewrite old conclusions.
4. Read WORKFLOW.md before editing existing notes: list the scope, wait for confirmation, then apply the three categories.

## Weekly

Weekly: write "Last dream: YYYY-MM-DD" in DREAMS.md; when due: zk_lint → zk_dream → human decides MEMORY edits.
Each MEMORY.md entry: conclusion (YYYY-MM-DD) [[source path]]; read the source to verify; retire as - [superseded YYYY-MM-DD] old conclusion → [[new conclusion]], never delete the line.
New entries at top; over budget, drop the oldest by date.
Check zk_context headroom before editing MEMORY (see WORKFLOW.md).
`;
/**
 * Template for flat structure: omits raw / archive / WORKFLOW.md paths that flat does not have.
 * Target ≤90 words — it shares the same budget as the server-side copy, and flat users usually just want conventions.
 */
export const AGENTS_TEMPLATE_FLAT = `${TEMPLATE_MARK}

# Knowledge Base Conventions

## Before Writing

1. Deduplicate with zk_search; one-hop check with zk_walk.
2. One note per idea; title states the conclusion; filename 8–14 chars.
3. Supersede outdated conclusions with zk_supersede (dry run by default, include reason).

## Weekly

Write "Last dream: YYYY-MM-DD" in DREAMS.md; when due: zk_lint → zk_dream → human decides MEMORY edits.
Each MEMORY.md entry: conclusion (YYYY-MM-DD) [[source path]]; read the source to verify; retire as - [superseded] old conclusion → [[new conclusion]].
Check zk_context headroom before editing MEMORY.
`;
/**
 * Root WORKFLOW.md: only needed when modifying existing notes, so it is not injected or budgeted.
 * Injecting it would let AGENTS.md bloat displace MEMORY — these rules are low-frequency but important, good for on-demand reading.
 */
export const WORKFLOW_TEMPLATE = `${WORKFLOW_MARK}

# Workflow for Editing Notes (read on demand)

> Generated by dsh-zdiary-kit. AGENTS.md holds only rules needed every turn; read this page when modifying existing notes.
> It is excluded from search; do not append to it (rewrite the whole file so git diff stays reviewable).

## Classify First When New Information Conflicts with Old Notes

1. **temporal update** — facts changed over time: rewrite the current conclusion; move the old value with its date into a Changelog section.
2. **context variant** — answers differ by context: keep the original conclusion; add a section "For X:" describing the branch.
3. **contradiction** — same period and context conflict: change nothing; write both paths and the conflict into DREAMS.md and wait for a human decision.

When unsure, treat it as 3: flagging costs far less than silently rewriting.

## Before Editing MEMORY.md

Dry-run first with zk_memory_write (default dry_run): it enforces capacity, dates, and [[sources]] by the same rules and never silently truncates.
Then check zk_context headroom and dropCandidates: if headroom is low, retire / trim old entries first so a new conclusion does not displace the oldest.
proposed_entry predicts whether truncation triggers; same-day entries are decided by position (sameDateCount), and the plugin does not guess which is more used.

## Produce a Checklist Before Editing

1. Find possibly affected notes with zk_search / zk_query;
2. List "which notes to change and which category each change belongs to";
3. Wait for user confirmation, then edit one by one.

Starting without an agreed scope = whole-library drift. No exceptions.

## When to Create a New Note

- Concepts / entities likely to recur → notes/concepts/ or notes/entities/;
- One-off source → create only a source note;
- Outdated old conclusion → zk_supersede (dry run by default), never delete files.

## Links

zk_link connects only real conceptual relationships, not surface similarity. Link once at a note's first mention.

## Do Not

- Write to raw/: it is read-only source material; writes are unsearchable and the tool rejects them.
- Run an unscoped "update the wiki".
- Manually edit status or move files — use zk_supersede.
- Manually mv / rename files — use zk_rename (dry run by default; rewrites [[backlinks]] and sources in MEMORY.md).
`;
