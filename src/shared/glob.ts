/**
 * Shared glob matching for release skip rules and class triggers (Node-only — never imported by UI).
 */
import picomatch from 'picomatch';

export function globMatcher(globs: readonly string[]): (file: string) => boolean {
  if (globs.length === 0) return () => false;
  return picomatch([...globs], { dot: true });
}

/** Do these repo-relative files need a release: any of them outside `skip`. */
export function needsRelease(files: readonly string[], skip: readonly string[]): boolean {
  const skipped = globMatcher(skip);
  return files.some((f) => !skipped(f.replace(/\\/g, '/')));
}
