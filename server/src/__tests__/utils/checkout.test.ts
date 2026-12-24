import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CheckoutAdvisor, describeCheckoutMismatch } from '../../utils/checkout.js';

describe('checkout mismatch', () => {
  let tmp: string;
  let main: string;
  let linked: string;
  let other: string;
  let plain: string;

  const project = (dir: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'project.godot'), '');
  };

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godot-mcp-checkout-'));
    main = path.join(tmp, 'main');
    // Nested inside the main checkout, where agent tools like to put them.
    linked = path.join(main, '.claude', 'worktrees', 'feature');
    other = path.join(tmp, 'other');
    plain = path.join(tmp, 'plain');
    project(path.join(main, 'src'));
    project(path.join(linked, 'src'));
    project(other);
    fs.mkdirSync(path.join(other, '.git'));
    fs.mkdirSync(plain);
    const gitDir = path.join(main, '.git', 'worktrees', 'feature');
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    fs.writeFileSync(path.join(linked, '.git'), `gitdir: ${gitDir}\n`);
  });

  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('is silent when the editor runs this checkout', () => {
    expect(describeCheckoutMismatch(path.join(main, 'src') + '/', main)).toBeNull();
    expect(describeCheckoutMismatch(path.join(linked, 'src'), path.join(linked, 'src'))).toBeNull();
  });

  it('warns in both directions between worktrees of one repository', () => {
    expect(describeCheckoutMismatch(path.join(main, 'src'), linked)).toContain('WRONG CHECKOUT');
    expect(describeCheckoutMismatch(path.join(linked, 'src'), main)).toContain('WRONG CHECKOUT');
  });

  it('warns when the workspace has a different Godot project', () => {
    const warning = describeCheckoutMismatch(path.join(main, 'src'), other);
    expect(warning).toContain('WRONG PROJECT');
    expect(warning).toContain(other);
  });

  it('is silent when it cannot tell', () => {
    expect(describeCheckoutMismatch(path.join(main, 'src'), plain)).toBeNull();
    expect(describeCheckoutMismatch(path.join(main, 'src'), path.join(tmp, 'missing'))).toBeNull();
    expect(describeCheckoutMismatch('/mnt/nowhere/project', main)).toBeNull();
  });

  it('repeats the warning only for runs and addon_status', () => {
    const advisor = new CheckoutAdvisor(() => linked);
    const p = path.join(main, 'src');
    expect(advisor.take('godot_exec', { action: 'run' }, null)).toBeNull();
    expect(advisor.take('godot_exec', { action: 'run' }, p)).toContain('WRONG CHECKOUT');
    expect(advisor.take('godot_exec', { action: 'run' }, p)).toBeNull();
    expect(advisor.take('godot_editor_edit', { action: 'run' }, p)).toContain('WRONG CHECKOUT');
    expect(advisor.take('godot_project', { action: 'addon_status' }, p)).toContain('WRONG CHECKOUT');
    // The editor on this port was swapped for another one.
    expect(advisor.take('godot_exec', { action: 'run' }, other)).toContain('WRONG PROJECT');
  });
});
