import fs from 'node:fs';
import path from 'node:path';
import { ensureNotebook as coreEnsure } from '../zk-kit-core/lib/notebook.js';
import { AGENTS_TEMPLATE, AGENTS_TEMPLATE_FLAT, WORKFLOW_TEMPLATE } from './agents-template.js';
import { PERSONA_TEMPLATE } from './persona-template.js';
export * from '../zk-kit-core/lib/notebook.js';
export { AGENTS_TEMPLATE, AGENTS_TEMPLATE_FLAT, WORKFLOW_TEMPLATE, WORKFLOW_VERSION } from './agents-template.js';
// DSH owns the localized templates; core fills in the rest of the notebook.
function writeTemplate(cfg, name, content) {
    fs.mkdirSync(cfg.notebook, { recursive: true });
    try {
        fs.writeFileSync(path.join(cfg.notebook, name), content, { encoding: 'utf8', flag: 'wx' });
        return true;
    }
    catch (err) {
        if (err.code === 'EEXIST')
            return false;
        throw err;
    }
}
export function writeAgentsTemplate(cfg) {
    return writeTemplate(cfg, 'AGENTS.md', cfg.structure === 'layered' ? AGENTS_TEMPLATE : AGENTS_TEMPLATE_FLAT);
}
export function writePersonaTemplate(cfg) {
    return { personaWritten: writeTemplate(cfg, 'PERSONA.md', PERSONA_TEMPLATE) };
}
export async function ensureNotebook(cfg, signal, opts = {}) {
    const layered = cfg.structure === 'layered';
    const agentsWritten = (layered || opts.withAgents === true) && writeAgentsTemplate(cfg);
    const workflowWritten = layered && writeTemplate(cfg, 'WORKFLOW.md', WORKFLOW_TEMPLATE);
    const personaWritten = opts.withPersona === true && writePersonaTemplate(cfg).personaWritten;
    const result = await coreEnsure(cfg, signal, opts);
    return { ...result, agentsWritten: agentsWritten || result.agentsWritten, workflowWritten: workflowWritten || result.workflowWritten, personaWritten: personaWritten || result.personaWritten };
}
