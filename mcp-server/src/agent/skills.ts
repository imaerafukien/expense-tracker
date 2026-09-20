import fs from 'fs';
import { loadAllSkillsInDir, SkillToolset } from '@google/adk';

/**
 * Loads all declarative skills from the specified directory and wraps them
 * in an ADK SkillToolset for progressive disclosure to the LLM.
 */
export async function createAgentSkillToolset(skillsBasePath: string): Promise<SkillToolset | null> {
    if (!fs.existsSync(skillsBasePath)) {
        console.warn(`[Skills] Skills base path does not exist: ${skillsBasePath}`);
        return null;
    }

    try {
        const skills = await loadAllSkillsInDir(skillsBasePath);
        const skillCount = Object.keys(skills).length;
        if (skillCount === 0) {
            console.log('[Skills] No skills found in directory.');
            return null;
        }

        console.log(`[Skills] Loaded ${skillCount} pluggable skills:`, Object.keys(skills));

        // Create toolset without allowing arbitrary inline script execution (financial safety)
        return new SkillToolset(skills, {
            allowInlineScripts: false
        });
    } catch (err) {
        console.error('[Skills] Failed to load skills from directory:', err);
        return null;
    }
}
