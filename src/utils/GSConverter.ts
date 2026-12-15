/**
 * @file src/utils/GSConverter.ts
 * @description Ghostscript-based PDF optimization.
 *
 * Mirrors FFmpegConverter: allowlisted arguments, temp job dir, bounded
 * process via runBoundedProcess, output size cap, and a *Deps seam for tests.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import * as os from 'node:os';
import { logger } from './logger';
import { HARD_MEDIA_MAX_BYTES } from '../providers/media';
import { runBoundedProcess, type BoundedProcessOptions, type BoundedProcessResult } from '../providers/process';
import { safeErrorMessage } from '../utils/errorUtils';
import { createJobDir, resolveToolTempRoot } from './mediaShared';

const log = logger.child({ module: 'GSConverter' });

const ALLOWED_FLAGS: Record<string, true> = {
  '-sDEVICE=pdfwrite': true,
  '-dPDFSETTINGS=/printer': true,
  '-dPDFSETTINGS=/ebook': true,
  '-dPDFSETTINGS=/screen': true,
  '-dPDFSETTINGS=/prepress': true,
  '-dPDFSETTINGS=/default': true,
  '-dCompatibilityLevel=1.4': true,
  '-dNOPAUSE': true,
  '-dQUIET': true,
  '-dBATCH': true,
  '-dFastWebView': true,
  '-sOutputFile=': true,
  // `-c` (execute a PostScript string) and `-f` are deliberately absent:
  // no caller needs them, and `-c` is code execution if user args ever
  // reach this allowlist.
};

const ALLOWED_VALUES: Record<string, true> = {
  'pdfwrite': true,
  '/printer': true,
  '/ebook': true,
  '/screen': true,
  '/prepress': true,
  '/default': true,
  '1.4': true,
};

export interface GSConvertOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export const gsConverterDeps = {
  spawn: nodeSpawn,
  fs,
  path,
  crypto,
  os,
  runProcess: undefined as undefined | ((options: BoundedProcessOptions) => Promise<BoundedProcessResult>),
};

export class GSConverter {
  static async convert(
    inputPath: string,
    outputPath: string,
    args: string[],
    options: GSConvertOptions = {},
  ): Promise<void> {
    validateArguments(args);
    const maxOutputBytes = normalizeOutputLimit(options.maxOutputBytes);
    const timeoutMs = options.timeoutMs ?? 120_000;
    const parentDir = path.resolve(
      resolveToolTempRoot('ELASTRAX_GS_DIR', 'ELASTRAX_TEST_GS_DIR', 'elastrax-gs', path.join(os.tmpdir(), 'elastrax-gs')),
    );
    const jobId = crypto.randomBytes(16).toString('hex');
    const jobDir = path.join(parentDir, jobId);
    const jobOutputPath = path.join(jobDir, 'output.pdf');

    await createJobDir(gsConverterDeps.fs, parentDir, jobDir);
    try {
      const argsList = [
        '-sDEVICE=pdfwrite',
        '-dPDFSETTINGS=/default',
        '-dCompatibilityLevel=1.4',
        '-dNOPAUSE',
        '-dQUIET',
        '-dBATCH',
        `-sOutputFile=${jobOutputPath}`,
        ...args,
        '-f',
        inputPath,
      ];
      const run = gsConverterDeps.runProcess ?? (runOptions => runBoundedProcess({ ...runOptions, spawn: gsConverterDeps.spawn }));
      await run({
        command: 'gs',
        args: argsList,
        cwd: jobDir,
        kind: 'gs',
        timeoutMs,
        signal: options.signal,
        stdoutLimitBytes: 64 * 1024,
        stderrLimitBytes: 64 * 1024,
        env: { TMPDIR: jobDir },
        spawn: gsConverterDeps.spawn,
        watchDirectory: { path: jobDir, maxBytes: HARD_MEDIA_MAX_BYTES },
      });
      const info = await gsConverterDeps.fs.stat(jobOutputPath);
      if (!info.isFile()) throw new Error('GS output is not a regular file.');
      if (info.size > maxOutputBytes) throw new Error(`GS output exceeds ${maxOutputBytes} bytes.`);
      await gsConverterDeps.fs.rename(jobOutputPath, outputPath);
      log.debug({ inputPath, outputPath, outputSize: info.size }, 'GS conversion completed');
    } catch (error) {
      const message = safeErrorMessage(error, 1000);
      log.error({ err: error, inputPath, outputPath }, 'GS conversion failed');
      throw new Error(`GS error: ${message.slice(0, 1000)}`, { cause: error });
    } finally {
      await gsConverterDeps.fs.rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function validateArguments(args: string[]): void {
  for (const arg of args) {
    if (arg.startsWith('-') && !(arg in ALLOWED_FLAGS) && !/^-\d+$/.test(arg)) {
      throw new Error(`Unsafe or unsupported GS argument detected: ${arg}`);
    }
    if (!arg.startsWith('-') && !(arg in ALLOWED_VALUES)) {
      throw new Error(`Unsafe or unsupported GS value detected: ${arg}`);
    }
  }
}

function normalizeOutputLimit(value?: number): number {
  const resolved = value ?? HARD_MEDIA_MAX_BYTES;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) throw new Error('GS output limit must be a positive safe integer.');
  return Math.min(resolved, HARD_MEDIA_MAX_BYTES);
}