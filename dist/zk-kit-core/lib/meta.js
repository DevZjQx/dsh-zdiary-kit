/**
 * Meta files at the notebook root: the single definition.
 *
 * Three are injected into the memory section (MEMORY_META_FILES, in injection order), persona
 * (PERSONA_META_FILES) is injected separately and always before the memory section; all seven are
 * excluded from search and statistics (META_NAMES).
 * Why split them: injection and exclusion lists share one source of truth, so adding a meta file cannot
 * forget to exclude it.
 *
 * The persona file (PERSONA.md) is a peer of MEMORY: root-level meta, owned by humans;
 * tools cannot write or move it (the zk-layer isMetaPath guard covers it automatically). Missing file =
 * not enabled, no error. Migration note: notebooks that had an ordinary note with the same name at the
 * root need to rename it or move it into a subdirectory.
 */
/** The three files injected into the system prompt, in injection order */
export const MEMORY_META_FILES = ['AGENTS.md', 'USER.md', 'MEMORY.md'];
/** Persona layer (role persona), owned by humans; missing file = not enabled */
export const PERSONA_META_FILES = ['PERSONA.md'];
/** All meta files (excluded from search / stats / append writes) */
export const META_NAMES = ['AGENTS.md', 'MEMORY.md', 'USER.md', 'DREAMS.md', 'INDEX.md', 'WORKFLOW.md', 'PERSONA.md'];
/** Whether a relative path is a root-level meta file (root only; same-named files in subdirectories are ordinary notes) */
export function isMetaPath(rel) {
    const normalized = String(rel ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
    return META_NAMES.includes(normalized);
}
