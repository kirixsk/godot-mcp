import * as fs from 'node:fs';
import * as path from 'node:path';

// Agents often work in a git worktree while the open editor runs another
// checkout. Every tool then succeeds and reports on code the agent did not
// write. This compares the two locations by reading .git directly: no git
// process, and any doubt means no warning.

interface Checkout {
  root: string;
  /** The .git directory all worktrees of the repository share. */
  common: string;
}

function canonical(p: string): string {
  const real = fs.realpathSync.native(p);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function contains(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function findCheckout(start: string): Checkout | null {
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, '.git');
    if (fs.existsSync(dotGit)) {
      if (fs.statSync(dotGit).isDirectory()) return { root: dir, common: canonical(dotGit) };
      const match = fs.readFileSync(dotGit, 'utf-8').match(/^gitdir:\s*(.+)$/m);
      if (!match) return null;
      const gitDir = path.resolve(dir, match[1].trim());
      // Present in linked worktrees, absent in submodules.
      const commonFile = path.join(gitDir, 'commondir');
      const common = fs.existsSync(commonFile)
        ? path.resolve(gitDir, fs.readFileSync(commonFile, 'utf-8').trim())
        : gitDir;
      return { root: dir, common: canonical(common) };
    }
    if (path.dirname(dir) === dir) return null;
  }
}

function findGodotProject(root: string): string | null {
  const hasProject = (dir: string) => fs.existsSync(path.join(dir, 'project.godot'));
  if (hasProject(root)) return root;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && !entry.name.startsWith('.') && hasProject(path.join(root, entry.name))) {
      return path.join(root, entry.name);
    }
  }
  return null;
}

export function getWorkspace(): string {
  return process.env.GODOT_MCP_WORKSPACE?.trim() || process.env.CLAUDE_PROJECT_DIR?.trim() || process.cwd();
}

/** Explain why the open editor is not running this workspace's code, or null. */
export function describeCheckoutMismatch(projectPath: string, workspace: string): string | null {
  try {
    if (!projectPath || !fs.existsSync(projectPath) || !fs.existsSync(workspace)) return null;
    const ours = findCheckout(workspace);
    const theirs = findCheckout(projectPath);

    if (ours && theirs && ours.common === theirs.common) {
      if (canonical(ours.root) === canonical(theirs.root)) return null;
      return (
        `WRONG CHECKOUT: the open Godot editor runs ${projectPath}, a different worktree from this ` +
        `workspace (${ours.root}). It does not see changes made here, so results from this editor do ` +
        'not test them, and scene edits land in the other worktree.'
      );
    }

    // Different repositories: only a workspace with a Godot project of its own
    // makes the open editor the wrong one.
    const project = findGodotProject(ours?.root ?? path.resolve(workspace));
    if (!project || contains(canonical(projectPath), canonical(workspace))) return null;
    if (canonical(project) === canonical(projectPath)) return null;
    return (
      `WRONG PROJECT: the open Godot editor runs ${projectPath}, but this workspace's Godot project is ` +
      `${project}. Open that project, or set GODOT_PORT to the port its editor listens on.`
    );
  } catch {
    return null;
  }
}

/** Decides when a mismatch is worth repeating: not on every call. */
export class CheckoutAdvisor {
  private warnedFor: string | null = null;

  constructor(private readonly workspace: () => string = getWorkspace) {}

  take(tool: string, args: Record<string, unknown> | undefined, projectPath: string | null): string | null {
    if (!projectPath) return null;
    const always =
      (tool === 'godot_editor_edit' && args?.action === 'run') ||
      (tool === 'godot_project' && args?.action === 'addon_status');
    if (!always && this.warnedFor === projectPath) return null;
    this.warnedFor = projectPath;
    return describeCheckoutMismatch(projectPath, this.workspace());
  }
}
