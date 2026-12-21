/**
 * Notebook bootstrap: directories → zk init → templates → group config → index.
 *
 * Idempotent: every step only fills gaps; second call changes nothing.
 * Never overwrites user config: only appends missing `[group."<name>"]`, leaving everything else untouched.
 *
 * Two structures (Config.structure):
 *   · flat (default, byte-identical to 0.1.0): notes/ + journal + one daily group;
 *   · layered: raw / notes/{sources,concepts,entities,patterns} / archive + three templates (daily / source / entry) + five groups.
 * Switching to layered **only creates directories and templates; never moves existing notes**.
 */
import fs from 'node:fs';
import path from 'node:path';
import { assertNotArchiveCreate, indexPolicy, ZkError, zk } from './zk.js';
import { AGENTS_TEMPLATE, AGENTS_TEMPLATE_FLAT, WORKFLOW_TEMPLATE } from './agents-template.js';
import { PERSONA_TEMPLATE } from './persona-template.js';
import { effectivePaths, isPluginOwned, normGroupPath, parseGroupBlocks, sameGroupPath, samePaths } from './notebook-config.js';
export { AGENTS_TEMPLATE, AGENTS_TEMPLATE_FLAT, WORKFLOW_TEMPLATE, WORKFLOW_VERSION } from './agents-template.js';
export const DAILY_TEMPLATE = `# {{format-date now "%Y-%m-%d"}}

{{content}}
`;
/** Layered journal template: three extra sections; `{{content}}` is required or stdin body is dropped */
export const DAILY_TEMPLATE_LAYERED = `# {{format-date now "%Y-%m-%d"}}

## Events

{{content}}

## Observations

## Loose ends
`;
/** Source material: keeps Key claims / Quotes, separate template from concept notes */
export const SOURCE_TEMPLATE = `---
type: {{extra.type}}
title: {{title}}
date: {{format-date now "%Y-%m-%d"}}
status: active
authority: {{extra.authority}}
tags: []
---

# {{title}}

## Summary

## Key claims

## Quotes

{{content}}

## Links
`;
/** Shared by concept / entity / pattern (type injected by group extra) */
export const ENTRY_TEMPLATE = `---
type: {{extra.type}}
title: {{title}}
date: {{format-date now "%Y-%m-%d"}}
status: active
authority: {{extra.authority}}
tags: []
---

# {{title}}

## Summary

## Content

{{content}}

## Links
`;
function groupSection(spec) {
    const dots = `group."${spec.name}"`;
    const paths = spec.paths.map((p) => JSON.stringify(p)).join(', ');
    let out = `\n# ${spec.comment}\n[${dots}]\npaths = [${paths}]\n\n[${dots}.note]\n`;
    if (spec.filename)
        out += `filename = '${spec.filename}'\n`;
    out += `template = "${spec.template}"\n`;
    if (spec.extra) {
        out += `\n[${dots}.extra]\n`;
        for (const [key, value] of Object.entries(spec.extra))
            out += `${key} = "${value}"\n`;
    }
    return out;
}
function dailyGroup(cfg) {
    return {
        name: cfg.dailyGroup,
        paths: [cfg.dailyDir],
        template: 'daily.md',
        filename: '{{format-date now "%Y-%m-%d"}}',
        comment: 'dsh-zdiary-kit: journal group (one note per day, filename is the date)',
    };
}
/** The four layered note kinds (order matches directories / groups) */
export const NOTE_KINDS = ['source', 'concept', 'entity', 'pattern'];
/**
 * Values for type filter / tool enum: note kinds + daily.
 * daily is not in NOTE_KINDS — journal templates have no frontmatter `type`; queries fall back to dailyDir path
 * (see keep in zk.ts), but dropdowns / tool args must still filter it. Read-only view and zk_query / zk_recall share this.
 */
export const NOTE_TYPE_VALUES = ['daily', ...NOTE_KINDS];
/** type → plural directory name (entity is irregular; cannot just append s) */
const PLURAL_DIR = {
    source: 'sources',
    concept: 'concepts',
    entity: 'entities',
    pattern: 'patterns',
};
/** Note directory for a type (notebook-relative); unknown type returns null */
export function noteKindDir(notesDir, kind) {
    return Object.hasOwn(PLURAL_DIR, kind) ? `${notesDir}/${PLURAL_DIR[kind]}` : null;
}
/** Normalize before comparing directories: strip leading ./, trailing /, repeated /; backslash as separator */
function normDir(rel) {
    const clean = rel.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+/g, '/').replace(/\/+$/, '');
    return clean === '.' ? '' : clean;
}
/**
 * Target directory for a new note. Flat is notesDir; layered must fall under some group's paths
 * (subdirectories also count; zk groups by path prefix).
 * Without dir, place by type (source → notes/sources); missing both or a dir outside every group errors —
 * notes/ root belongs to no group, so zk falls back to the built-in template: no frontmatter, random {{id}} filename.
 */
export function newNoteDir(cfg, input = {}) {
    const given = input.dir ? normDir(input.dir) : '';
    if (cfg.structure !== 'layered') {
        const dir = given || normDir(cfg.notesDir);
        // Block archive early: createNote also blocks, but this gives an earlier, closer-to-zk_new error
        assertNotArchiveCreate(cfg, dir);
        return dir;
    }
    const groups = expectedGroups(cfg).flatMap((group) => group.paths.map(normDir));
    const hint = `Available directories: ${groups.join(' / ')} (subdirectories of a group also work); ` +
        `putting notes directly under ${cfg.notesDir}/ skips templates, has no frontmatter, and gets a random filename`;
    const dir = given || (input.type ? noteKindDir(cfg.notesDir, input.type) : null);
    if (!dir) {
        throw new ZkError('Creating a layered note requires dir (notes/sources etc.) or type so the directory follows the type', hint);
    }
    if (!groups.some((base) => dir === base || dir.startsWith(`${base}/`))) {
        throw new ZkError(`${dir}/ is not under any group: layered notes must be under a group to get its template`, hint);
    }
    return dir;
}
function layeredGroups(cfg) {
    const base = cfg.notesDir;
    const named = (kind, template, authority) => ({
        name: kind,
        paths: [`${base}/${PLURAL_DIR[kind]}`],
        template,
        filename: '{{slug title}}',
        extra: { type: kind, authority },
        comment: `dsh-zdiary-kit: ${kind} note group`,
    });
    return [
        dailyGroup(cfg),
        named('source', 'source.md', 'official'),
        named('concept', 'entry.md', 'expert'),
        named('entity', 'entry.md', 'official'),
        named('pattern', 'entry.md', 'expert'),
    ];
}
/** Groups expected by the current structure (flat one, layered five); order matches directories */
export function expectedGroups(cfg) {
    return cfg.structure === 'layered' ? layeredGroups(cfg) : [dailyGroup(cfg)];
}
/** Directories required by the current structure (notebook-relative; flat only notes and journal) */
export function structureDirs(cfg) {
    const rels = [cfg.notesDir, cfg.dailyDir];
    if (cfg.structure === 'layered') {
        rels.push('raw', ...Object.values(PLURAL_DIR).map((dir) => `${cfg.notesDir}/${dir}`), cfg.archiveDir);
    }
    return [...new Set(rels)];
}
/** Check pairwise "same path" among a group batch: report each pair once */
function overlapsOf(entries) {
    const out = [];
    for (let i = 0; i < entries.length; i++) {
        const a = entries[i];
        if (!a)
            continue;
        for (let j = i + 1; j < entries.length; j++) {
            const b = entries[j];
            if (!b)
                continue;
            const shared = (a.paths ?? []).find((x) => (b.paths ?? []).some((y) => sameGroupPath(x, y)));
            if (shared !== undefined)
                out.push({ a: a.name, b: b.name, path: normGroupPath(shared) });
        }
    }
    return out;
}
function groupStatuses(groups, blocks) {
    return groups.map((group) => {
        const block = blocks?.get(group.name) ?? null;
        // Group with missing paths occupies same-named dir (zk semantics): conflict check must include it or a same-path group gets appended
        const actualPaths = block ? effectivePaths(block) : null;
        const actualTemplate = block?.template ?? null;
        const conflict = block ? undefined : [...(blocks?.values() ?? [])].find((candidate) => effectivePaths(candidate)?.some((actual) => group.paths.some((expected) => sameGroupPath(actual, expected))))?.name;
        return {
            name: group.name,
            expectedPaths: group.paths,
            actualPaths,
            pathsOk: !!block && !block.duplicate && samePaths(actualPaths, group.paths),
            present: !!block,
            expectedTemplate: group.template,
            actualTemplate,
            templateOk: !!block && !block.duplicate && actualTemplate === group.template,
            duplicate: !!block?.duplicate,
            owned: !!block && isPluginOwned(block),
            ...(conflict ? { conflict } : {}),
        };
    });
}
/**
 * Overlap notes (one human-readable line each); level = config for config conflicts, file for collisions already in config.toml.
 * Report each pair once: repeating both sides only lengthens settings warnings.
 * Parent/child dirs are not conflicts (zk groups by most specific path), so wording says "same path".
 */
export function groupOverlapNotes(st) {
    const out = [];
    const seen = new Set();
    const key = (o) => [o.a, o.b].sort().join('|');
    for (const o of st.expectedOverlaps) {
        seen.add(key(o));
        out.push({
            level: 'config',
            text: `group "${o.a}" and "${o.b}" both use ${o.path} — change dailyDir / notesDir or switch structure (groups --fix will not write)`,
        });
    }
    for (const o of st.actualOverlaps) {
        if (seen.has(key(o)))
            continue;
        out.push({
            level: 'file',
            text: `group "${o.a}" and "${o.b}" both have paths ${o.path} — inspect .zk/config.toml manually`,
        });
    }
    return out;
}
function groupWarningsOf(groups, st) {
    const out = [];
    for (const group of groups) {
        if (!group.present) {
            out.push(group.conflict
                ? `Missing group "${group.name}": path ${group.expectedPaths.join(', ')} is occupied by group "${group.conflict}" — run zk-kit groups --fix`
                : `Missing group "${group.name}" (expected ${group.expectedPaths.join(', ')}) — run zk-kit groups --fix`);
        }
        else if (group.duplicate) {
            out.push(`group "${group.name}" appears multiple times and cannot be parsed — inspect .zk/config.toml manually`);
        }
        else if (!group.pathsOk) {
            out.push(`group "${group.name}" ${pathsDiff(group.expectedPaths, group.actualPaths)}`);
        }
    }
    for (const note of groupOverlapNotes(st))
        out.push(note.text);
    return out;
}
/** Expected vs actual paths diff tail; actual null = unparseable (multiline array / unquoted items), --fix never guesses */
function pathsDiff(expected, actual) {
    return `expected ${expected.join(', ')}, actual ${actual?.join(', ') ?? 'unparseable'}` +
        (actual === null ? ' (possibly a multiline array) — edit .zk/config.toml manually' : ' — run zk-kit groups --fix');
}
/** Structure consistency check: report only, no mkdir or config edits (settings shows warnings from this) */
export function structureStatus(cfg) {
    const dirs = structureDirs(cfg);
    const missing = dirs.filter((rel) => !fs.existsSync(path.join(cfg.notebook, rel)));
    const agentsPath = path.join(cfg.notebook, 'AGENTS.md');
    const required = cfg.structure === 'layered';
    // Only consider directories that change new-note placement: layered note dirs and raw.
    // archive is valid in both structures and not part of drift detection.
    const drift = cfg.structure === 'flat'
        ? ['raw', ...Object.values(PLURAL_DIR).map((dir) => `${cfg.notesDir}/${dir}`)]
        : [];
    const extra = [...new Set(drift)]
        .map(normDir)
        .filter((rel) => !dirs.map(normDir).includes(rel))
        .filter((rel) => fs.existsSync(path.join(cfg.notebook, rel)))
        .sort();
    let blocks = null;
    try {
        blocks = parseGroupBlocks(fs.readFileSync(path.join(cfg.notebook, '.zk', 'config.toml'), 'utf8'));
    }
    catch {
        blocks = null;
    }
    const expected = expectedGroups(cfg);
    const groups = groupStatuses(expected, blocks);
    const expectedOverlaps = overlapsOf(expected);
    // Duplicate groups have unparseable paths and do not participate in file collision checks; missing paths count as same-named dir (zk semantics)
    const actualOverlaps = blocks
        ? overlapsOf([...blocks.values()].filter((block) => !block.duplicate)
            .map((block) => ({ name: block.name, paths: effectivePaths(block) })))
        : [];
    return {
        mode: cfg.structure,
        dirs,
        missing,
        extra,
        ready: missing.length === 0,
        agents: { path: agentsPath, required, present: fs.existsSync(agentsPath) },
        groups,
        expectedOverlaps,
        actualOverlaps,
        groupsOk: !!blocks && groups.every((group) => group.present && group.pathsOk) &&
            expectedOverlaps.length === 0 && actualOverlaps.length === 0,
        groupWarnings: blocks ? groupWarningsOf(groups, { expectedOverlaps, actualOverlaps }) : [],
    };
}
/** Create directories and return those actually created (notebook-relative) */
function ensureDirs(cfg, rels) {
    const created = [];
    for (const rel of rels) {
        const abs = path.join(cfg.notebook, rel);
        if (!fs.existsSync(abs))
            created.push(rel);
        fs.mkdirSync(abs, { recursive: true });
    }
    return created;
}
/** Write templates and return those actually written; existing files never overwritten (users may edit) */
function ensureTemplates(cfg, files) {
    const written = [];
    for (const [name, content] of Object.entries(files)) {
        const file = path.join(cfg.notebook, '.zk', 'templates', name);
        if (fs.existsSync(file))
            continue;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, 'utf8');
        written.push(name);
    }
    return written;
}
/**
 * Write root AGENTS.md (only if missing; never overwrite existing — users may edit templates).
 * Layered uses full version; flat uses compact version (no raw / archive / WORKFLOW paths that flat lacks).
 * Returns true = actually written this run.
 */
export function writeAgentsTemplate(cfg) {
    const file = path.join(cfg.notebook, 'AGENTS.md');
    if (fs.existsSync(file))
        return false;
    fs.writeFileSync(file, cfg.structure === 'layered' ? AGENTS_TEMPLATE : AGENTS_TEMPLATE_FLAT, 'utf8');
    return true;
}
/**
 * Write root persona template (PERSONA.md; only if missing, never overwrite — humans may edit persona).
 * Explicit opt-in only (zk-kit init --with-persona / settings button): default upgrades add no extra file.
 *
 * mkdir before write: the settings button works before notebook init ("set persona first, then create library" is valid).
 * Only creates the directory and persona file; does not touch .zk / templates / notes; ensureNotebook later takes over idempotently.
 */
export function writePersonaTemplate(cfg) {
    const persona = path.join(cfg.notebook, 'PERSONA.md');
    const personaWritten = !fs.existsSync(persona);
    if (personaWritten)
        fs.mkdirSync(cfg.notebook, { recursive: true });
    if (personaWritten)
        fs.writeFileSync(persona, PERSONA_TEMPLATE, 'utf8');
    return { personaWritten };
}
/** Create (or fill in) the notebook; returns whether each step acted, shown directly in settings */
export async function ensureNotebook(cfg, signal, opts = {}) {
    const layered = cfg.structure === 'layered';
    fs.mkdirSync(cfg.notebook, { recursive: true });
    const dirsCreated = ensureDirs(cfg, structureDirs(cfg));
    const configFile = path.join(cfg.notebook, '.zk', 'config.toml');
    let initialized = false;
    if (!fs.existsSync(configFile)) {
        // init indexes existing notes into the empty library — 10k notes / 1 link measured 202 s;
        // the old 120 s killed the process mid-transaction leaving half a library. Give build budget directly.
        await zk(cfg, ['init', cfg.notebook], { signal, timeoutMs: indexPolicy.buildTimeoutMs });
        initialized = true;
    }
    const templatesWritten = layered
        ? ensureTemplates(cfg, {
            'daily.md': DAILY_TEMPLATE_LAYERED,
            'source.md': SOURCE_TEMPLATE,
            'entry.md': ENTRY_TEMPLATE,
        })
        : ensureTemplates(cfg, { 'daily.md': DAILY_TEMPLATE });
    // AGENTS.md holds working conventions (dedup before writing / MEMORY entry format and truncation direction).
    // Layered writes it automatically; flat only with explicit withAgents — 0.1.0 vault upgrades must add no files.
    // Without it a default install has no conventions or weekly reminder, hence the opt-in entry point.
    const agentsWritten = layered || opts.withAgents === true ? writeAgentsTemplate(cfg) : false;
    // Persona layer (role) is explicit opt-in only: neither structure adds an extra file automatically.
    const personaWritten = opts.withPersona === true
        ? writePersonaTemplate(cfg)
        : { personaWritten: false };
    // WORKFLOW.md has details read only when modifying existing notes: not injected (saves budget) and excluded from search (it is meta)
    const workflowFile = path.join(cfg.notebook, 'WORKFLOW.md');
    let workflowWritten = false;
    if (layered && !fs.existsSync(workflowFile)) {
        fs.writeFileSync(workflowFile, WORKFLOW_TEMPLATE, 'utf8');
        workflowWritten = true;
    }
    const groups = expectedGroups(cfg);
    let configText = fs.readFileSync(configFile, 'utf8');
    const blocks = parseGroupBlocks(configText);
    const groupsAdded = [];
    const groupWarnings = [];
    for (const group of groups) {
        const block = blocks.get(group.name);
        if (block) {
            // Never rewrite existing groups (users may change template / extra); only report diffs from config
            if (block.duplicate) {
                groupWarnings.push(`group "${group.name}" appears multiple times and cannot be parsed — inspect .zk/config.toml manually`);
            }
            else if (!samePaths(effectivePaths(block), group.paths)) {
                groupWarnings.push(`group "${group.name}" ${pathsDiff(group.paths, effectivePaths(block))}`);
            }
            continue;
        }
        // New group's path is already occupied by another group (typical: dailyGroup changed without dailyDir; missing paths counts as same-named dir):
        // appending would give two groups one path, making zk template choice an implementation detail — report only, do not write
        const owner = [...blocks.values()].find((candidate) => effectivePaths(candidate)?.some((actual) => group.paths.some((expected) => sameGroupPath(actual, expected))));
        if (owner) {
            groupWarnings.push(`group "${group.name}" not appended: path ${group.paths.join(', ')} is occupied by group "${owner.name}"` +
                ' (run zk-kit groups --fix)');
            continue;
        }
        const prefix = configText.endsWith('\n') ? '' : '\n';
        configText += prefix + groupSection(group);
        fs.writeFileSync(configFile, configText, 'utf8');
        groupsAdded.push(group.name);
        blocks.set(group.name, {
            name: group.name,
            paths: group.paths.map(normGroupPath),
            pathsState: 'set',
            template: group.template,
            comment: `# ${group.comment}`,
            header: `[group."${group.name}"]`,
            duplicate: false,
        });
    }
    return {
        notebook: cfg.notebook,
        initialized,
        configPatched: groupsAdded.length > 0,
        templateWritten: templatesWritten.length > 0,
        dirsCreated,
        templatesWritten,
        groupsAdded,
        groupWarnings,
        agentsWritten,
        workflowWritten,
        personaWritten: personaWritten.personaWritten,
    };
}
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Rename only group headers (including .note / .extra subtables; bare and quoted forms), leaving all other lines untouched */
function renameGroup(text, from, to) {
    const esc = escapeRe(from);
    const re = new RegExp(`(\\[group\\.)(?:"${esc}"|'${esc}'|${esc}(?=[.\\]]))`, 'g');
    return text.replace(re, `$1"${to}"`);
}
/** Replace only base group's paths line; multiline array / not found never guessed (returns null) */
function replacePaths(text, name, paths) {
    const lines = text.split('\n');
    const headerRe = /^\s*\[group\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\.(note|extra))?\]\s*(?:#.*)?$/;
    let start = -1;
    for (let i = 0; i < lines.length; i++) {
        const m = headerRe.exec(lines[i]);
        if (!m || m[4])
            continue;
        if ((m[1] ?? m[2] ?? m[3]) === name) {
            start = i;
            break;
        }
    }
    if (start < 0)
        return null;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
        if (/^\s*\[/.test(lines[i])) {
            end = i;
            break;
        }
    }
    const value = `[${paths.map((p) => JSON.stringify(p)).join(', ')}]`;
    for (let i = start + 1; i < end; i++) {
        const m = /^(\s*paths\s*=\s*)(\[[^\]]*\])(\s*(?:#.*)?)$/.exec(lines[i]);
        if (m) {
            lines[i] = m[1] + value + m[3];
            return lines.join('\n');
        }
        if (/^\s*paths\s*=/.test(lines[i]))
            return null; // multiline array: do not guess an edit this round
    }
    lines.splice(start + 1, 0, `paths = ${value}`);
    return lines.join('\n');
}
/**
 * Explicitly repair group config (`zk-kit groups --fix`):
 *   · Only change groups written by dsh-zdiary-kit (a `dsh-zdiary-kit` comment precedes the header);
 *   · Only change `paths` lines or rename same-path old group headers (dailyGroup change);
 *   · Never write if it would make two groups share a path (parent/child dirs excluded):
 *     if expected paths themselves conflict, skip the whole round; if an expected path is occupied by another group, skip just that one;
 *   · User templates / extra / comments / order never touched;
 *   · Back up to `.zk/config.toml.bak` before writing; write temp file then rename.
 */
export function fixGroupConfig(cfg) {
    const file = path.join(cfg.notebook, '.zk', 'config.toml');
    if (!fs.existsSync(file)) {
        throw new ZkError('No .zk/config.toml yet — run zk-kit init first');
    }
    const original = fs.readFileSync(file, 'utf8');
    let text = original;
    const updates = [];
    const warnings = [];
    const groups = expectedGroups(cfg);
    const expectedNames = new Set(groups.map((group) => group.name));
    // Expected paths conflict with themselves (typical: dailyDir equals a group path): write nothing.
    // Writing would give two groups one path, making zk template choice an implementation detail — harder to debug than "no change".
    const expectedOverlaps = overlapsOf(groups);
    if (expectedOverlaps.length > 0) {
        for (const note of groupOverlapNotes({ expectedOverlaps, actualOverlaps: [] }))
            warnings.push(note.text);
        const involved = new Set(expectedOverlaps.flatMap((overlap) => [overlap.a, overlap.b]));
        for (const group of groups) {
            if (!involved.has(group.name))
                continue;
            updates.push({
                name: group.name,
                action: 'skip',
                expectedPaths: group.paths,
                reason: 'Two groups in config want the same path; change dailyDir / notesDir or switch structure first',
            });
        }
        return { notebook: cfg.notebook, changed: false, backup: null, updates, warnings };
    }
    // 1. Missing groups: first claim an old plugin group with same path (rename header), then check path occupancy
    for (const group of groups) {
        const blocks = parseGroupBlocks(text);
        if (blocks.has(group.name))
            continue;
        const stale = [...blocks.values()].filter((block) => isPluginOwned(block) && !expectedNames.has(block.name));
        const same = stale.find((block) => samePaths(effectivePaths(block), group.paths));
        if (same) {
            text = renameGroup(text, same.name, group.name);
            updates.push({
                name: group.name,
                action: 'rename',
                from: same.name,
                expectedPaths: group.paths,
                actualPaths: effectivePaths(same),
            });
            continue;
        }
        // dailyGroup and dailyDir both changed: cannot identify the old group, do not risk appending a second journal group
        const staleDaily = group.template === 'daily.md' ? stale.find((block) => block.template === 'daily.md') : undefined;
        if (staleDaily) {
            const reason = `Old journal group "${staleDaily.name}" has paths ${effectivePaths(staleDaily)?.join(', ') ?? 'unparseable'}, ` +
                `not matching expected ${group.paths.join(', ')} — confirm rename and paths manually first`;
            warnings.push(reason);
            updates.push({ name: group.name, action: 'skip', expectedPaths: group.paths, reason });
            continue;
        }
        const owner = [...blocks.values()].find((block) => effectivePaths(block)?.some((actual) => group.paths.some((expected) => sameGroupPath(actual, expected))));
        if (owner) {
            const reason = `Path ${group.paths.join(', ')} is occupied by group "${owner.name}" — handle that group manually first`;
            warnings.push(`group "${group.name}" not appended: ${reason}`);
            updates.push({ name: group.name, action: 'skip', expectedPaths: group.paths, reason });
            continue;
        }
        const prefix = text.endsWith('\n') ? '' : '\n';
        text += prefix + groupSection(group);
        updates.push({ name: group.name, action: 'append', expectedPaths: group.paths });
    }
    // 2. Existing groups: only change plugin-owned paths lines
    for (const group of groups) {
        const current = parseGroupBlocks(text);
        const block = current.get(group.name);
        if (!block)
            continue;
        if (block.duplicate) {
            const reason = `group "${group.name}" appears multiple times and cannot be parsed — inspect .zk/config.toml manually`;
            warnings.push(reason);
            updates.push({ name: group.name, action: 'skip', expectedPaths: group.paths, reason });
            continue;
        }
        const actual = effectivePaths(block);
        if (samePaths(actual, group.paths))
            continue;
        if (!isPluginOwned(block)) {
            const reason = `Not a plugin-created group; paths unchanged (expected ${group.paths.join(', ')}, actual ${actual?.join(', ') ?? 'unparseable'})`;
            warnings.push(`group "${group.name}": ${reason}`);
            updates.push({ name: group.name, action: 'skip', expectedPaths: group.paths, actualPaths: actual, reason });
            continue;
        }
        // Expected path occupied by another group: do not replace — earlier only append was blocked; replace would also create two groups on one path.
        // Expected groups resolve to expected paths themselves and do not count as occupancy; only user-created / legacy groups block.
        const rival = [...current.values()].find((candidate) => candidate.name !== group.name &&
            !(expectedNames.has(candidate.name) && isPluginOwned(candidate)) &&
            effectivePaths(candidate)?.some((p) => group.paths.some((expected) => sameGroupPath(p, expected))));
        if (rival) {
            const reason = `Path ${group.paths.join(', ')} is occupied by group "${rival.name}" (${effectivePaths(rival)?.join(', ') ?? 'unparseable'}); paths unchanged — handle that group manually first`;
            warnings.push(`group "${group.name}": ${reason}`);
            updates.push({ name: group.name, action: 'skip', expectedPaths: group.paths, actualPaths: actual, reason });
            continue;
        }
        const next = replacePaths(text, group.name, group.paths);
        if (next === null) {
            const reason = 'Cannot parse paths line (possibly multiline array); unchanged — edit .zk/config.toml manually';
            warnings.push(`group "${group.name}": ${reason}`);
            updates.push({ name: group.name, action: 'skip', expectedPaths: group.paths, actualPaths: actual, reason });
            continue;
        }
        text = next;
        updates.push({
            name: group.name,
            action: 'paths',
            expectedPaths: group.paths,
            actualPaths: actual,
        });
    }
    if (text === original)
        return { notebook: cfg.notebook, changed: false, backup: null, updates, warnings };
    const backup = `${file}.bak`;
    fs.copyFileSync(file, backup);
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
    return { notebook: cfg.notebook, changed: true, backup, updates, warnings };
}
