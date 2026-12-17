/**
 * Local-computer file context for the context-packer bundle.
 *
 * Pure ESM, zero external imports (only `./shared.js`). All I/O goes through
 * the injected Host `fs` service, so this module is safe to load inside the
 * Host process: no top-level side effects, and every method is total for
 * ordinary failures (missing / binary / oversized files land in structured
 * `errors` or flags instead of throwing). Only aborted signals reject.
 */

import {
  clamp,
  displayPath,
  fence,
  formatBytes,
  matchesAnyGlob,
  normalizeText,
  truncateHead,
} from './shared.js';

const MIN_CHARS = 200;
const MAX_CHARS = 200000;
const MAX_MIB = 4 * 1024 * 1024;
const DEFAULT_READ_CHARS = 8000;
const DEFAULT_MAX_BYTES = 256 * 1024;
const DEFAULT_MAX_TOTAL_CHARS = 12000;

/** Directory names that are never worth packing. */
const DEFAULT_EXCLUDES = Object.freeze([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '.dsh-context',
  'dist',
  'build',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.next',
  '.cache',
  'coverage',
]);

/** Extensions treated as binary-only (svg/json/md/txt stay readable text). */
const BINARY_EXTENSIONS = Object.freeze([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'ico',
  'pdf',
  'zip',
  'gz',
  'tgz',
  '7z',
  'rar',
  'xz',
  'bz2',
  'exe',
  'dll',
  'so',
  'dylib',
  'node',
  'mp3',
  'mp4',
  'avi',
  'mov',
  'mkv',
  'wav',
  'flac',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
  'class',
  'jar',
  'pyc',
  'bin',
  'dat',
  'db',
  'sqlite',
  'wal',
  'asar',
]);

const BINARY_EXTENSION_SET = new Set(BINARY_EXTENSIONS);

function compareStrings(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function messageOf(error) {
  if (error == null) return 'unknown error';
  if (typeof error === 'string') return error;
  const name = typeof error.name === 'string' && error.name && error.name !== 'Error' ? `${error.name}: ` : '';
  const message = typeof error.message === 'string' ? error.message : String(error);
  return `${name}${message}`;
}

function isAbort(error, signal) {
  if (signal && signal.aborted) return true;
  if (!error) return false;
  return error.name === 'AbortError' || error.code === 'ABORT_ERR';
}

function normalizePathish(value) {
  return typeof value === 'string' ? value.replace(/\\/gu, '/') : '';
}

function extensionOf(name) {
  const clean = String(name ?? '');
  const pos = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  const base = pos >= 0 ? clean.slice(pos + 1) : clean;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

function baseName(value) {
  const clean = normalizePathish(value).replace(/\/+$/u, '');
  const pos = clean.lastIndexOf('/');
  return pos >= 0 ? clean.slice(pos + 1) : clean;
}

function bytesOf(stats) {
  return stats && Number.isFinite(stats.size) ? Math.max(0, Math.trunc(stats.size)) : 0;
}

function canonicalOf(fsService, target, fallback) {
  if (fsService && typeof fsService.processPath === 'function') {
    try {
      const path = fsService.processPath(target);
      if (typeof path === 'string' && path.length > 0) return path;
    } catch {
      /* fall through to the resolve() display path */
    }
  }
  if (target && typeof target.displayPath === 'string' && target.displayPath.length > 0) {
    return target.displayPath;
  }
  return typeof fallback === 'string' ? fallback : '';
}

function entryLabel(entry) {
  const raw = entry ? entry.path ?? entry.absolutePath : '';
  const label = normalizePathish(raw);
  return label || '?';
}

/**
 * Create the local-file context helper.
 *
 * @param {{ fs: object }} services Host `fs` service
 *   (`resolve`, `stat`, `readText`, `readByteRange`, `listDir`, `processPath`).
 */
export function createLocalContext(services) {
  const service = services && typeof services === 'object' ? services : {};
  const fs = service.fs;
  const defaultSignal = service.signal;
  if (
    !fs ||
    typeof fs.resolve !== 'function' ||
    typeof fs.stat !== 'function' ||
    typeof fs.readText !== 'function' ||
    typeof fs.readByteRange !== 'function' ||
    typeof fs.listDir !== 'function'
  ) {
    throw new TypeError(
      'createLocalContext requires an fs service exposing resolve/stat/readText/readByteRange/listDir/processPath',
    );
  }

  const signalFor = (options) => {
    if (options && options.signal) return options.signal;
    return defaultSignal;
  };

  /**
   * Read one file as bounded text.
   *
   * @returns {Promise<{ path: string, absolutePath: string, bytes: number,
   *   text: string | null, chars: number, truncated: boolean, binary: boolean,
   *   error?: string }>}
   */
  async function readFile(path, options = {}) {
    const signal = signalFor(options);
    const cwd = options.cwd;
    const maxChars = clamp(options.maxChars, MIN_CHARS, MAX_CHARS, DEFAULT_READ_CHARS);
    const maxBytes = clamp(options.maxBytes, 1024, MAX_MIB, DEFAULT_MAX_BYTES);
    const input = typeof path === 'string' ? path : '';
    const result = {
      path: normalizePathish(input),
      absolutePath: '',
      bytes: 0,
      text: null,
      chars: 0,
      truncated: false,
      binary: false,
    };

    let target;
    try {
      target = await fs.resolve(input, { cwd, signal });
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      result.error = `cannot resolve path: ${messageOf(error)}`;
      return result;
    }

    const canonical = canonicalOf(fs, target, input);
    result.absolutePath = canonical;
    result.path = displayPath(canonical, cwd) || normalizePathish(canonical || input) || normalizePathish(input);

    let stats;
    try {
      stats = await fs.stat(target, signal);
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      result.error = `cannot stat file: ${messageOf(error)}`;
      return result;
    }
    if (!stats) {
      result.error = 'not found';
      return result;
    }
    if (stats.type !== 'file') {
      result.error = `not a regular file (type: ${String(stats.type ?? 'unknown')})`;
      return result;
    }

    const size = bytesOf(stats);
    result.bytes = size;

    const oversized = size > maxBytes;
    let raw;
    try {
      if (oversized) {
        // Oversized: read only a bounded byte prefix, never the whole file.
        const length = Math.max(1, Math.min(size, Math.ceil(maxChars * 4)));
        const bytes = await fs.readByteRange(target, { offset: 0, length }, signal);
        raw = Buffer.from(bytes).toString('utf8').replace(/\uFFFD+$/u, '');
        result.truncated = true;
      } else {
        raw = await fs.readText(target, signal);
      }
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      if (oversized) {
        result.error = `cannot read file prefix: ${messageOf(error)}`;
      } else {
        result.binary = true;
        result.error = `binary or non-UTF-8 file: ${messageOf(error)}`;
      }
      return result;
    }

    if (typeof raw !== 'string') raw = '';
    if (raw.includes('\u0000')) {
      result.binary = true;
      result.error = 'binary file (NUL byte detected)';
      return result;
    }

    const cut = truncateHead(normalizeText(raw), maxChars);
    result.text = cut.text;
    result.chars = cut.text.length;
    result.truncated = result.truncated || cut.truncated;
    return result;
  }

  /**
   * Collect files and directories into a deterministic, bounded file list.
   *
   * @returns {Promise<{ files: Array<{ path: string, absolutePath: string,
   *   bytes: number, depth: number, skippedReason?: string }>,
   *   directories: number, visited: number, truncated: boolean, errors: string[] }>}
   */
  async function collectFiles(paths, options = {}) {
    const signal = signalFor(options);
    const cwd = options.cwd;
    const maxFiles = clamp(options.maxFiles, 1, 500, 40);
    const maxDepth = clamp(options.maxDepth, 1, 8, 3);
    const maxFileBytes = clamp(options.maxFileBytes, 1024, MAX_MIB, DEFAULT_MAX_BYTES);
    const excludes = Array.isArray(options.excludes)
      ? options.excludes.filter((glob) => typeof glob === 'string' && glob.length > 0)
      : DEFAULT_EXCLUDES.slice();
    const skipBinary = options.skipBinary !== false;

    const files = [];
    const errors = [];
    const seenFiles = new Set();
    const seenDirs = new Set();
    let visited = 0;
    let directories = 0;
    let truncated = false;
    let stop = false;

    const displayFor = (absolute) => displayPath(absolute, cwd) || normalizePathish(absolute);
    const dedupeKey = (target, absolute) => {
      if (target && target.targetKey != null) return `k:${String(target.targetKey)}`;
      return `p:${normalizePathish(absolute).toLowerCase()}`;
    };
    const isExcluded = (name, relative) =>
      matchesAnyGlob(name, excludes) || (typeof relative === 'string' && relative.length > 0 && matchesAnyGlob(relative, excludes));
    const entryAbsolute = (entry) => {
      if (!entry) return '';
      if (entry.target) return canonicalOf(fs, entry.target, '');
      return typeof entry.path === 'string' ? entry.path : '';
    };

    async function addFile(target, absolute, depth, sizeHint) {
      const key = dedupeKey(target, absolute);
      if (seenFiles.has(key)) return;
      let size = Number.isFinite(sizeHint) ? Math.max(0, Math.trunc(sizeHint)) : undefined;
      if (size === undefined) {
        try {
          const stats = await fs.stat(target, signal);
          size = bytesOf(stats);
        } catch (error) {
          if (isAbort(error, signal)) throw error;
          errors.push(`${displayFor(absolute)}: cannot stat: ${messageOf(error)}`);
          return;
        }
      }
      seenFiles.add(key);
      const entry = { path: displayFor(absolute), absolutePath: absolute, bytes: size, depth };
      if (size > maxFileBytes) entry.skippedReason = 'too-large';
      files.push(entry);
    }

    async function walkDirectory(dirTarget, dirAbsolute, dirDepth) {
      if (stop) return;
      const dirKey = dedupeKey(dirTarget, dirAbsolute);
      if (seenDirs.has(dirKey)) return;
      seenDirs.add(dirKey);

      let entries;
      try {
        entries = await fs.listDir(dirTarget, signal);
      } catch (error) {
        if (isAbort(error, signal)) throw error;
        errors.push(`${displayFor(dirAbsolute)}: cannot list directory: ${messageOf(error)}`);
        return;
      }
      directories += 1;

      const list = Array.isArray(entries) ? entries.slice() : [];
      visited += list.length;
      const byName = (a, b) => compareStrings(String(a && a.name), String(b && b.name));
      const fileEntries = list.filter((entry) => entry && entry.type === 'file').sort(byName);
      const dirEntries = list.filter((entry) => entry && entry.type === 'directory').sort(byName);

      // Visit files first, then descend into sorted directories (depth-first).
      for (const entry of fileEntries) {
        if (stop) return;
        if (files.length >= maxFiles) {
          truncated = true;
          stop = true;
          return;
        }
        const absolute = entryAbsolute(entry);
        const name = String(entry.name ?? '');
        if (isExcluded(name, displayFor(absolute))) continue;
        if (skipBinary && BINARY_EXTENSION_SET.has(extensionOf(name))) continue;
        await addFile(entry.target, absolute, dirDepth + 1, entry.size);
      }

      for (const entry of dirEntries) {
        if (stop) return;
        if (dirDepth + 1 >= maxDepth) continue;
        const absolute = entryAbsolute(entry);
        if (!absolute) continue;
        const name = String(entry.name ?? '');
        if (isExcluded(name, displayFor(absolute))) continue;
        await walkDirectory(entry.target, absolute, dirDepth + 1);
      }
    }

    const inputs = Array.isArray(paths) ? paths : typeof paths === 'string' ? [paths] : [];
    for (const input of inputs) {
      if (stop) break;
      if (typeof input !== 'string' || input.length === 0) continue;
      try {
        const target = await fs.resolve(input, { cwd, signal });
        const canonical = canonicalOf(fs, target, input);
        let stats;
        try {
          stats = await fs.stat(target, signal);
        } catch (error) {
          if (isAbort(error, signal)) throw error;
          errors.push(`${displayFor(canonical || input)}: cannot stat: ${messageOf(error)}`);
          continue;
        }
        visited += 1;
        if (!stats) {
          errors.push(`${displayFor(canonical || input)}: not found`);
          continue;
        }
        if (stats.type === 'file') {
          const name = baseName(canonical || input);
          if (isExcluded(name, displayFor(canonical || input))) continue;
          if (skipBinary && BINARY_EXTENSION_SET.has(extensionOf(name))) continue;
          if (files.length >= maxFiles) {
            truncated = true;
            break;
          }
          await addFile(target, canonical || input, 0, bytesOf(stats));
        } else if (stats.type === 'directory') {
          await walkDirectory(target, canonical || input, 0);
        } else {
          errors.push(`${displayFor(canonical || input)}: not a regular file or directory`);
        }
      } catch (error) {
        if (isAbort(error, signal)) throw error;
        errors.push(`${normalizePathish(input)}: ${messageOf(error)}`);
      }
    }

    return { files, directories, visited, truncated, errors };
  }

  /**
   * Render the `## Local files` markdown section for a collected file list.
   *
   * @returns {Promise<{ markdown: string, chars: number, includedFiles: number,
   *   skippedFiles: number, errors: string[] }>}
   */
  async function renderSection(filesInput, options = {}) {
    const signal = signalFor(options);
    const cwd = options.cwd;
    const maxChars = clamp(options.maxChars, 1000, 400000, 24000);
    const requestedPerFile = clamp(options.perFileChars, MIN_CHARS, 20000, 3000);
    const readBudget = clamp(
      options.readTextBudget,
      500,
      maxChars,
      Math.max(500, Math.floor(maxChars * 0.75)),
    );
    const reserve = 140;

    const entries = (Array.isArray(filesInput) ? filesInput : [])
      .filter((entry) => entry && typeof entry === 'object')
      .slice()
      .sort((a, b) => compareStrings(entryLabel(a), entryLabel(b)));
    const errors = [];

    let markdown = '## Local files\n\n';
    const treeLimit = Math.max(200, Math.floor(maxChars / 3));
    const treeLines = [];
    let treeUsed = 0;
    let treeOmitted = 0;
    for (let index = 0; index < entries.length; index += 1) {
      const label = `${entryLabel(entries[index])} (${formatBytes(entries[index].bytes)})`;
      if (treeUsed + label.length + 1 > treeLimit) {
        treeOmitted = entries.length - index;
        break;
      }
      treeLines.push(label);
      treeUsed += label.length + 1;
    }
    markdown += `${fence(treeLines.join('\n'), 'text')}\n`;
    if (treeOmitted > 0) markdown += `_…[${treeOmitted} more files not listed]_\n`;
    markdown += '\n### File excerpts\n\n';

    let perFile = requestedPerFile;
    if (entries.length > 1) {
      // Shrink per-file excerpts when the file count is high so the section fits.
      const fairShare = Math.floor(readBudget / entries.length) - 80;
      perFile = Math.max(MIN_CHARS, Math.min(perFile, fairShare > 0 ? fairShare : MIN_CHARS));
    }

    let remainingRead = readBudget;
    let includedFiles = 0;
    let skippedFiles = 0;
    let skippedForBudget = 0;

    for (const entry of entries) {
      const heading = `#### ${entryLabel(entry)}\n\n`;
      const space = maxChars - markdown.length - reserve;
      if (space <= heading.length + 40) {
        skippedFiles += 1;
        skippedForBudget += 1;
        continue;
      }
      if (entry.skippedReason) {
        const note = `_(${entry.skippedReason}, ${formatBytes(entry.bytes)})_\n\n`;
        if (note.length <= space) {
          markdown += heading + note;
        } else {
          skippedForBudget += 1;
        }
        skippedFiles += 1;
        continue;
      }

      const target =
        typeof entry.absolutePath === 'string' && entry.absolutePath.length > 0
          ? entry.absolutePath
          : entryLabel(entry);
      const want = Math.max(MIN_CHARS, Math.min(perFile, remainingRead, space - heading.length - 60));
      let read;
      try {
        read = await readFile(target, { cwd, signal, maxChars: want });
      } catch (error) {
        if (isAbort(error, signal)) throw error;
        errors.push(`${entryLabel(entry)}: ${messageOf(error)}`);
        skippedFiles += 1;
        continue;
      }
      if (!read || read.text == null) {
        const reason = (read && read.error) || 'unreadable';
        errors.push(`${entryLabel(entry)}: ${reason}`);
        skippedFiles += 1;
        const note = `_(unreadable: ${reason})_\n\n`;
        if (note.length <= space) markdown += heading + note;
        continue;
      }

      const block = `${heading}${fence(read.text, 'text')}\n\n`;
      if (markdown.length + block.length > maxChars - reserve + 40) {
        skippedFiles += 1;
        skippedForBudget += 1;
        continue;
      }
      markdown += block;
      includedFiles += 1;
      remainingRead = Math.max(0, remainingRead - read.text.length);
    }

    if (skippedForBudget > 0) markdown += `_…[${skippedForBudget} files skipped for budget]_\n`;
    const text = markdown.replace(/\r\n?/gu, '\n');
    return { markdown: text, chars: text.length, includedFiles, skippedFiles, errors };
  }

  /**
   * Concatenate several `readFile` results under `#### path` headings.
   *
   * @returns {Promise<{ markdown: string, chars: number, truncated: boolean,
   *   errors: string[] }>}
   */
  async function readMany(paths, options = {}) {
    const signal = signalFor(options);
    const cwd = options.cwd;
    const maxCharsPerFile = clamp(options.maxCharsPerFile, MIN_CHARS, 20000, 3000);
    const maxTotalChars = clamp(options.maxTotalChars, 500, MAX_CHARS, DEFAULT_MAX_TOTAL_CHARS);

    const inputs = Array.isArray(paths) ? paths : typeof paths === 'string' ? [paths] : [];
    const errors = [];
    const parts = [];
    let truncated = false;
    let used = 0;

    for (const input of inputs) {
      if (typeof input !== 'string' || input.length === 0) continue;
      const remaining = maxTotalChars - used;
      if (remaining <= 80) {
        truncated = true;
        break;
      }
      const want = Math.max(MIN_CHARS, Math.min(maxCharsPerFile, remaining - 100));
      let read;
      try {
        read = await readFile(input, { cwd, signal, maxChars: want });
      } catch (error) {
        if (isAbort(error, signal)) throw error;
        errors.push(`${normalizePathish(input)}: ${messageOf(error)}`);
        continue;
      }
      const shown = (read && read.path) || normalizePathish(input);
      if (!read || read.text == null) {
        errors.push(`${shown}: ${(read && read.error) || 'unreadable'}`);
        continue;
      }
      const block = `#### ${shown}\n\n${fence(read.text, 'text')}\n\n`;
      if (used + block.length > maxTotalChars) {
        truncated = true;
        errors.push(`${shown}: skipped, total size budget exhausted`);
        continue;
      }
      parts.push(block);
      used += block.length;
      if (read.truncated) truncated = true;
    }

    const markdown = parts.join('').replace(/\r\n?/gu, '\n');
    return { markdown, chars: markdown.length, truncated, errors };
  }

  return { readFile, collectFiles, renderSection, readMany };
}
