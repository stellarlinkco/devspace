import { homedir } from "node:os";
import { resolve, sep } from "node:path";
import {
  loadSkills,
  loadSkillsFromDir,
  type Skill,
  type LoadSkillsResult,
} from "@earendil-works/pi-coding-agent";
import type { ServerConfig } from "./config.js";
import { expandHomePath, isPathInsideRoot } from "./roots.js";

export interface LoadedSkills {
  skills: Skill[];
  diagnostics: LoadSkillsResult["diagnostics"];
}

export interface SkillReadResolution {
  absolutePath: string;
  skill: Skill;
  isSkillFile: boolean;
}

export function loadWorkspaceSkills(config: ServerConfig, cwd: string): LoadedSkills {
  if (!config.skillsEnabled) return { skills: [], diagnostics: [] };

  const projectAgentSkills = loadSkillsFromDir({
    dir: resolve(cwd, ".agents", "skills"),
    source: "project",
  });
  const configuredSkills = loadSkills({
    cwd,
    agentDir: config.agentDir,
    skillPaths: config.skillPaths,
    includeDefaults: true,
  });

  return mergeSkills(projectAgentSkills, configuredSkills);
}

function mergeSkills(...results: LoadedSkills[]): LoadedSkills {
  const skills: Skill[] = [];
  const diagnostics: LoadedSkills["diagnostics"] = [];
  const skillByName = new Map<string, Skill>();
  const skillPaths = new Set<string>();

  for (const result of results) {
    diagnostics.push(...result.diagnostics);

    for (const skill of result.skills) {
      const skillPath = resolve(skill.filePath);
      if (skillPaths.has(skillPath)) continue;

      const existing = skillByName.get(skill.name);
      if (existing) {
        diagnostics.push({
          type: "collision",
          message: `name "${skill.name}" collision`,
          path: skill.filePath,
          collision: {
            resourceType: "skill",
            name: skill.name,
            winnerPath: existing.filePath,
            loserPath: skill.filePath,
            winnerSource: skillSourceLabel(existing),
            loserSource: skillSourceLabel(skill),
          },
        });
        continue;
      }

      skillByName.set(skill.name, skill);
      skillPaths.add(skillPath);
      skills.push(skill);
    }
  }

  return { skills, diagnostics };
}

export function skillSourceLabel(skill: Skill): string {
  return skill.sourceInfo.scope ?? skill.sourceInfo.source;
}

export function resolveSkillReadPath(
  skills: Skill[],
  activatedSkillDirs: Set<string>,
  inputPath: string,
): SkillReadResolution | undefined {
  const absolutePath = resolve(expandHomePath(inputPath));

  for (const skill of skills) {
    const skillFilePath = resolve(skill.filePath);
    if (absolutePath === skillFilePath) {
      return { absolutePath, skill, isSkillFile: true };
    }
  }

  for (const skill of skills) {
    const baseDir = resolve(skill.baseDir);
    if (!activatedSkillDirs.has(baseDir)) continue;
    if (!isPathInsideRoot(absolutePath, baseDir)) continue;

    return { absolutePath, skill, isSkillFile: false };
  }

  return undefined;
}

export function markSkillActivated(
  activatedSkillDirs: Set<string>,
  skill: Skill,
): void {
  activatedSkillDirs.add(resolve(skill.baseDir));
}

export function formatPathForPrompt(path: string): string {
  const home = resolve(homedir());
  const resolvedPath = resolve(path);

  if (resolvedPath === home) return "~";
  if (resolvedPath.startsWith(`${home}${sep}`)) {
    return `~/${resolvedPath.slice(home.length + 1).split(sep).join("/")}`;
  }

  return resolvedPath.split(sep).join("/");
}
