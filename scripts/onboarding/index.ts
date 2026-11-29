#!/usr/bin/env bun

import { spawn } from 'bun';
import { fileURLToPath } from 'url';

export async function main(args = process.argv.slice(2)): Promise<number> {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const child = spawn([
    'uv', 'run', '--project', repoRoot, 'python', '-m', 'src.cli.onboarding_wizard',
    ...args.filter(arg => arg !== '--resume'),
  ], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
  // Await here so a spawn failure rejects the promise instead of throwing before callers can catch it.
  return await child.exited;
}

if (import.meta.main) process.exit(await main());
