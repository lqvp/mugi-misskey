import { spawnSync } from 'node:child_process';

export type CommandResult = { status: number; stdout: string; stderr: string };

export type CommandRunner = (cmd: string, args: string[], opts?: { cwd?: string }) => CommandResult;

export function runCommand(cmd: string, args: string[], opts?: { cwd?: string }): CommandResult {
  const proc = spawnSync(cmd, args, { cwd: opts?.cwd, encoding: 'utf8' });
  return {
    status: proc.status === null ? 1 : proc.status,
    stdout: proc.stdout || '',
    stderr: proc.stderr || '',
  };
}
