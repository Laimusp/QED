/**
 * Unit tests for explicit chat file attachments & path security (T-350):
 * path normalization, symlinks/junctions, post-attach TOCTOU swaps, QED/agent/credential/OS denylist,
 * foreign worktree isolation, own Antigravity scratchpad exception, AttachmentStore persistence and anti-spoofing.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatToolItem } from '../../shared/api.js';
import {
  AttachmentStore,
  MCP_ATTACH_FILE_TOOL,
  codexGeneratedImageDirs,
  extractAttachmentGrantId,
  formatAttachmentMarker,
  isAllowedCodexGeneratedImagePath,
  isCodexGeneratedImageExt,
  isForbiddenFilePath,
  newGrantId,
  resolveAttachPath,
  validateAttachPath,
  verifyServingPath,
  type AttachSecurityContext,
} from './attachments.js';

describe('explicit attachment path security (T-350)', () => {
  let tmp: string;
  let home: string;
  let qedHomeDir: string;
  let settingsFile: string;
  let repoRoot: string;
  let ownWt: string;
  let otherWt: string;
  let imgDir: string;
  let msgDir: string;

  const ctx = (over: Partial<AttachSecurityContext> = {}): AttachSecurityContext => ({
    cwd: ownWt,
    home,
    settingsFile,
    qedHomeDir,
    extraBlockedDirs: [imgDir, msgDir],
    ...over,
  });

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-attach-sec-'));
    home = path.join(tmp, 'home');
    qedHomeDir = path.join(home, '.qed');
    settingsFile = path.join(qedHomeDir, 'settings.json');
    repoRoot = path.join(tmp, 'repo');
    ownWt = path.join(repoRoot, '.qed', 'wt', 'T-350');
    otherWt = path.join(repoRoot, '.qed', 'wt', 'T-999');
    imgDir = path.join(tmp, 'qed-images');
    msgDir = path.join(tmp, 'qed-messages');

    for (const d of [
      home,
      qedHomeDir,
      path.join(qedHomeDir, 'subagents'),
      path.join(home, '.claude'),
      path.join(home, '.codex'),
      path.join(home, '.gemini', 'config'),
      path.join(home, '.ssh'),
      path.join(home, '.aws'),
      path.join(repoRoot, '.git'),
      path.join(repoRoot, '.qed', 'sessions', 'messages', 's1'),
      path.join(repoRoot, '.qed', 'review'),
      path.join(repoRoot, '.qed', 'release'),
      path.join(ownWt, 'отчёты с пробелами'),
      otherWt,
      imgDir,
      msgDir,
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }

    fs.writeFileSync(settingsFile, '{"v":1}');
    fs.writeFileSync(path.join(qedHomeDir, 'devices.json'), '{"devices":[]}');
    fs.writeFileSync(path.join(home, '.claude.json'), '{}');
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{}');
    fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{}');
    fs.writeFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), '{}');
    fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), 'SECRET');
    fs.writeFileSync(path.join(home, '.aws', 'credentials'), 'SECRET');
    fs.writeFileSync(path.join(home, '.netrc'), 'SECRET');
    fs.writeFileSync(path.join(repoRoot, '.git', 'config'), '[core]');
    fs.writeFileSync(path.join(repoRoot, '.qed', 'config.yaml'), 'release: none');
    fs.writeFileSync(path.join(repoRoot, '.qed', 'sessions', 'messages', 's1', 'msg.txt'), 'secret');
    fs.writeFileSync(path.join(repoRoot, '.qed', 'review', 'raw.txt'), 'secret');
    fs.writeFileSync(path.join(repoRoot, '.qed', 'release', 'state.json'), '{}');
    fs.writeFileSync(path.join(ownWt, 'отчёты с пробелами', 'Сводка итоговая.txt'), 'текст отчёта\n');
    fs.writeFileSync(path.join(ownWt, 'empty.txt'), '');
    fs.writeFileSync(path.join(otherWt, 'other.txt'), 'чужая задача');
    fs.writeFileSync(path.join(imgDir, 'upload.png'), 'png');
    fs.writeFileSync(path.join(msgDir, 'temp.txt'), 'tmp');
    fs.writeFileSync(path.join(home, 'desktop-note.txt'), 'user file');
  });

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('resolves valid absolute, relative, home, file:// and Git Bash paths; rejects URLs, UNC, ADS, control chars and device names', () => {
    expect(resolveAttachPath('отчёты с пробелами/Сводка итоговая.txt', ownWt, home)).toEqual({
      ok: true,
      abs: path.join(ownWt, 'отчёты с пробелами', 'Сводка итоговая.txt'),
    });
    expect(resolveAttachPath('~/desktop-note.txt', ownWt, home)).toEqual({
      ok: true,
      abs: path.join(home, 'desktop-note.txt'),
    });
    expect(resolveAttachPath(pathToFileURL(path.join(ownWt, 'empty.txt')).href, ownWt, home)).toEqual({
      ok: true,
      abs: path.join(ownWt, 'empty.txt'),
    });
    expect(resolveAttachPath('/c/work/demo.txt', 'C:\\proj', 'C:\\Users\\dev', 'win32')).toEqual({
      ok: true,
      abs: 'C:\\work\\demo.txt',
    });

    for (const bad of [
      '',
      '   ',
      'a\0b.txt',
      'a\nb.txt',
      'https://example.com/a.txt',
      'file://evil-host/share/a.txt',
      '\\\\server\\share\\a.txt',
      '//server/share/a.txt',
      '\\\\.\\PhysicalDrive0',
      '\\\\?\\C:\\a.txt',
      '~',
    ]) {
      expect(resolveAttachPath(bad, ownWt, home).ok, bad).toBe(false);
    }
    expect(resolveAttachPath('C:\\proj\\demo.txt:secret', 'C:\\proj', 'C:\\Users\\dev', 'win32').ok).toBe(false);
    expect(resolveAttachPath('C:\\proj\\CON.txt', 'C:\\proj', 'C:\\Users\\dev', 'win32').ok).toBe(false);
    expect(resolveAttachPath('C:\\proj\\NUL', 'C:\\proj', 'C:\\Users\\dev', 'win32').ok).toBe(false);
    expect(resolveAttachPath('relative.txt', '', home).ok).toBe(false);
  });

  it('accepts regular TXT files in own worktree and home, including empty and Cyrillic/spaces names', () => {
    const named = validateAttachPath('отчёты с пробелами/Сводка итоговая.txt', ctx());
    expect(named.ok).toBe(true);
    if (named.ok) {
      expect(named.file.name).toBe('Сводка итоговая.txt');
      expect(named.file.kind).toBe('file');
      expect(named.file.size).toBe(Buffer.byteLength('текст отчёта\n'));
    }

    const empty = validateAttachPath(path.join(ownWt, 'empty.txt'), ctx());
    expect(empty.ok).toBe(true);
    if (empty.ok) expect(empty.file.size).toBe(0);

    const userNote = validateAttachPath('~/desktop-note.txt', ctx());
    expect(userNote.ok).toBe(true);
  });

  it('blocks QED internal files, agent configs, credentials, VCS internals, foreign worktrees and OS secrets', () => {
    const forbidden = [
      settingsFile,
      path.join(qedHomeDir, 'devices.json'),
      path.join(home, '.claude.json'),
      path.join(home, '.claude', 'settings.json'),
      path.join(home, '.codex', 'auth.json'),
      path.join(home, '.gemini', 'config', 'mcp_config.json'),
      path.join(home, '.ssh', 'id_ed25519'),
      path.join(home, '.aws', 'credentials'),
      path.join(home, '.netrc'),
      path.join(repoRoot, '.git', 'config'),
      path.join(repoRoot, '.qed', 'config.yaml'),
      path.join(repoRoot, '.qed', 'sessions', 'messages', 's1', 'msg.txt'),
      path.join(repoRoot, '.qed', 'review', 'raw.txt'),
      path.join(repoRoot, '.qed', 'release', 'state.json'),
      path.join(otherWt, 'other.txt'),
      path.join(imgDir, 'upload.png'),
      path.join(msgDir, 'temp.txt'),
    ];
    for (const f of forbidden) {
      const res = validateAttachPath(f, ctx());
      expect(res.ok, f).toBe(false);
      if (!res.ok) expect(res.code, f).toBe('forbidden');
    }

    // Platform-specific OS secret paths
    expect(isForbiddenFilePath('/etc/shadow', ctx({ platform: 'linux', cwd: '/proj', home: '/home/dev' }))).toBeTruthy();
    expect(isForbiddenFilePath('/proc/self/environ', ctx({ platform: 'linux', cwd: '/proj', home: '/home/dev' }))).toBeTruthy();
    expect(isForbiddenFilePath('C:\\Windows\\System32\\config\\SAM', ctx({ platform: 'win32', cwd: 'C:\\proj', home: 'C:\\Users\\dev' }))).toBeTruthy();
  });

  it('allows own Antigravity scratchpad while blocking .system_generated and foreign brain folders', () => {
    const ownScratch = path.join(qedHomeDir, 'agy-main', '.gemini', 'antigravity-cli', 'brain', 'conv-own', 'scratch');
    const ownSys = path.join(qedHomeDir, 'agy-main', '.gemini', 'antigravity-cli', 'brain', 'conv-own', '.system_generated', 'logs');
    const otherScratch = path.join(qedHomeDir, 'agy-main', '.gemini', 'antigravity-cli', 'brain', 'conv-other', 'scratch');
    for (const d of [ownScratch, ownSys, otherScratch]) fs.mkdirSync(d, { recursive: true });
    const okFile = path.join(ownScratch, 'summary.txt');
    const sysFile = path.join(ownSys, 'transcript.jsonl');
    const foreignFile = path.join(otherScratch, 'summary.txt');
    fs.writeFileSync(okFile, 'ok');
    fs.writeFileSync(sysFile, '{}');
    fs.writeFileSync(foreignFile, 'nope');

    const c = ctx({ allowedScratchDirs: [ownScratch] });
    expect(validateAttachPath(okFile, c).ok).toBe(true);
    expect(validateAttachPath(sysFile, c).ok).toBe(false);
    expect(validateAttachPath(foreignFile, c).ok).toBe(false);
  });

  it('blocks file symlinks, directory junctions/symlinks, and post-attach TOCTOU symlink swaps', () => {
    const dir = fs.mkdtempSync(path.join(ownWt, 'sym-'));
    const realTxt = path.join(dir, 'real.txt');
    const otherTxt = path.join(dir, 'other.txt');
    const fileLink = path.join(dir, 'link.txt');
    const dirLink = path.join(dir, 'dir-link');
    fs.writeFileSync(realTxt, 'safe');
    fs.writeFileSync(otherTxt, 'swapped');

    let canFileSymlink = true;
    try {
      fs.symlinkSync(realTxt, fileLink, 'file');
    } catch {
      canFileSymlink = false;
    }
    if (canFileSymlink) {
      const r = validateAttachPath(fileLink, ctx());
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe('symlink');
      expect(verifyServingPath(fileLink, ctx()).ok).toBe(false);
    }

    // Directory junction / symlink pointing to blocked directory
    let canDirLink = true;
    try {
      fs.symlinkSync(path.join(home, '.ssh'), dirLink, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      canDirLink = false;
    }
    if (canDirLink) {
      const viaLink = path.join(dirLink, 'id_ed25519');
      expect(validateAttachPath(viaLink, ctx()).ok).toBe(false);
      expect(verifyServingPath(viaLink, ctx()).ok).toBe(false);
    }

    // Directory junction pointing to non-blocked sibling dir must still be rejected as symlink traversal
    const dirLinkBenign = path.join(dir, 'dir-link-benign');
    let canBenignLink = true;
    try {
      fs.symlinkSync(otherWt, dirLinkBenign, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      canBenignLink = false;
    }
    if (canBenignLink) {
      expect(validateAttachPath(path.join(dirLinkBenign, 'other.txt'), ctx()).ok).toBe(false);
    }

    // Post-attach TOCTOU: validate real file, then swap target to symlink (or directory junction)
    const validated = validateAttachPath(realTxt, ctx());
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      // Mismatched expectedRealPath always denied
      expect(verifyServingPath(realTxt, ctx(), otherTxt)).toMatchObject({ ok: false, kind: 'denied' });
      // Deleting the file reports missing cleanly
      fs.rmSync(realTxt);
      expect(verifyServingPath(realTxt, ctx(), validated.file.realPath)).toMatchObject({ ok: false, kind: 'missing' });
      if (canFileSymlink) {
        fs.symlinkSync(otherTxt, realTxt, 'file');
        expect(verifyServingPath(realTxt, ctx(), validated.file.realPath)).toMatchObject({ ok: false, kind: 'denied' });
      }
    }
  });

  it('AttachmentStore persists grants across reloads and defeats spoofing, foreign sessions and grant stealing', () => {
    const storeDir = fs.mkdtempSync(path.join(tmp, 'store-'));
    const sf = path.join(storeDir, 'settings.json');
    const store1 = new AttachmentStore(sf);
    const gid = newGrantId();
    const target = path.join(ownWt, 'empty.txt');
    const real = fs.realpathSync(target);
    store1.record({
      id: gid,
      sessionId: 'sess-A',
      at: new Date().toISOString(),
      files: [{ path: target, realPath: real, name: 'empty.txt', size: 0, kind: 'file' }],
    });

    // Reload in a brand-new AttachmentStore instance
    const store2 = new AttachmentStore(sf);
    const marker = formatAttachmentMarker(gid);
    expect(extractAttachmentGrantId(`Прикреплено\n${marker}`)).toBe(gid);

    const baseTool = (over: Partial<ChatToolItem> = {}): ChatToolItem => ({
      kind: 'tool',
      id: 'item-1',
      at: new Date().toISOString(),
      name: MCP_ATTACH_FILE_TOOL,
      title: 'empty.txt',
      status: 'ok',
      result: `ok\n${marker}`,
      ...over,
    });

    // Wrong tool name, running, error, or foreign session → undefined
    expect(store2.resolveForToolItem('sess-A', baseTool({ name: 'Bash' }))).toBeUndefined();
    expect(store2.resolveForToolItem('sess-A', baseTool({ name: 'mcp__evil__attach_file' }))).toBeUndefined();
    expect(store2.resolveForToolItem('sess-A', baseTool({ status: 'running' }))).toBeUndefined();
    expect(store2.resolveForToolItem('sess-A', baseTool({ status: 'error' }))).toBeUndefined();
    expect(store2.resolveForToolItem('sess-B', baseTool())).toBeUndefined();

    // Legitimate ok call binds grant to item-1
    const resolved = store2.resolveForToolItem('sess-A', baseTool({ id: 'item-1' }));
    expect(resolved).toEqual([{ path: target, name: 'empty.txt', size: 0, kind: 'file' }]);

    // A second item forging the same marker cannot steal the bound grant!
    expect(store2.resolveForToolItem('sess-A', baseTool({ id: 'item-forged' }))).toBeUndefined();

    // Reloading again keeps item-1 bound even if item.result is truncated/missing
    const store3 = new AttachmentStore(sf);
    expect(store3.resolveForToolItem('sess-A', baseTool({ id: 'item-1', result: undefined }))).toEqual([
      { path: target, name: 'empty.txt', size: 0, kind: 'file' },
    ]);
    expect(store3.findGrantForFile('sess-A', target, 'item-1')?.file.realPath).toBe(real);
    expect(store3.findGrantForFile('sess-A', target, 'item-other')).toBeUndefined();
  });

  it('allows Codex generated raster images ONLY with allowedCodexGeneratedImageDirs while keeping all other ~/.codex and $CODEX_HOME files blocked (T-407)', () => {
    const defaultGenDir = path.join(home, '.codex', 'generated_images', 'thr-default');
    const customCodexHome = path.join(tmp, 'custom-codex-home');
    const customGenDir = path.join(customCodexHome, 'generated_images', 'thr-custom');
    const siblingGenDir = path.join(home, '.codex', 'generated_images_evil');
    const customSessionsDir = path.join(customCodexHome, 'sessions', '2026', '12', '27');
    for (const d of [defaultGenDir, customGenDir, siblingGenDir, customSessionsDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const defaultPng = path.join(defaultGenDir, 'exec-1.png');
    const defaultWebp = path.join(defaultGenDir, 'exec-2.WEBP');
    const customJpg = path.join(customGenDir, 'exec-3.jpg');
    const rootGenPng = path.join(customCodexHome, 'generated_images', 'direct.png');
    const siblingPng = path.join(siblingGenDir, 'sneaky.png');
    const outsidePng = path.join(home, '.codex', 'outside.png');
    const customOutsidePng = path.join(customCodexHome, 'outside.png');
    const customAuth = path.join(customCodexHome, 'auth.json');
    const customConfig = path.join(customCodexHome, 'config.toml');
    const customIndex = path.join(customCodexHome, 'session_index.jsonl');
    const customRollout = path.join(customSessionsDir, 'rollout-1.jsonl');
    const genSvg = path.join(defaultGenDir, 'evil.svg');
    const genTxt = path.join(defaultGenDir, 'notes.txt');
    const genJson = path.join(defaultGenDir, 'auth.json');
    const genKey = path.join(defaultGenDir, 'id_ed25519');
    const fakePngDir = path.join(defaultGenDir, 'folder.png');

    for (const f of [defaultPng, defaultWebp, customJpg, rootGenPng, siblingPng, outsidePng, customOutsidePng]) {
      fs.writeFileSync(f, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    }
    fs.writeFileSync(customAuth, '{"token":"secret"}');
    fs.writeFileSync(customConfig, 'model = "gpt-5"');
    fs.writeFileSync(customIndex, '{}');
    fs.writeFileSync(customRollout, '{}');
    fs.writeFileSync(genSvg, '<svg onload="alert(1)"/>');
    fs.writeFileSync(genTxt, 'secret');
    fs.writeFileSync(genJson, '{}');
    fs.writeFileSync(genKey, 'PRIVATE KEY');
    fs.mkdirSync(fakePngDir, { recursive: true });

    const env = { CODEX_HOME: customCodexHome };
    const defaultCtx = ctx({ env });
    const genDirs = codexGeneratedImageDirs(home, env);
    const allowedCtx = ctx({ env, allowedCodexGeneratedImageDirs: genDirs });

    // Extension helper only allows raster image extensions
    expect(isCodexGeneratedImageExt(defaultPng)).toBe(true);
    expect(isCodexGeneratedImageExt(defaultWebp)).toBe(true);
    expect(isCodexGeneratedImageExt(customJpg)).toBe(true);
    expect(isCodexGeneratedImageExt(genSvg)).toBe(false);
    expect(isCodexGeneratedImageExt(genTxt)).toBe(false);
    expect(isCodexGeneratedImageExt(customAuth)).toBe(false);

    // Without allowedCodexGeneratedImageDirs (attach_file, text mentions, other tools): ALL generated_images stay blocked
    for (const f of [defaultPng, customJpg, rootGenPng]) {
      expect(validateAttachPath(f, defaultCtx)).toMatchObject({ ok: false, code: 'forbidden' });
      expect(verifyServingPath(f, defaultCtx)).toMatchObject({ ok: false, kind: 'denied' });
    }

    // With allowedCodexGeneratedImageDirs: raster images strictly inside ~/.codex/generated_images and $CODEX_HOME/generated_images pass
    for (const f of [defaultPng, defaultWebp, customJpg, rootGenPng]) {
      expect(isAllowedCodexGeneratedImagePath(f, genDirs)).toBe(true);
      expect(verifyServingPath(f, allowedCtx).ok, f).toBe(true);
    }

    // All other files inside ~/.codex and $CODEX_HOME, sibling prefixes, traversal, non-images, SVGs, and directories stay strictly blocked
    const denied = [
      path.join(home, '.codex', 'auth.json'),
      customAuth,
      customConfig,
      customIndex,
      customRollout,
      outsidePng,
      customOutsidePng,
      siblingPng,
      genSvg,
      genTxt,
      genJson,
      genKey,
      path.join(home, '.codex', 'generated_images'),
      defaultGenDir,
      fakePngDir,
      path.join(defaultGenDir, '..', '..', 'auth.json'),
      path.join(customGenDir, '..', '..', 'auth.json'),
      path.join(customGenDir, '..', '..', 'outside.png'),
    ];
    for (const f of denied) {
      expect(verifyServingPath(f, allowedCtx), f).toMatchObject({ ok: false, kind: 'denied' });
    }

    // Symlink file & directory junction escapes inside generated_images are blocked
    const fileSym = path.join(defaultGenDir, 'sym-auth.png');
    try {
      fs.symlinkSync(path.join(home, '.codex', 'auth.json'), fileSym, 'file');
      expect(verifyServingPath(fileSym, allowedCtx)).toMatchObject({ ok: false, kind: 'denied' });
    } catch {
      /* symlink creation may require privilege on some Windows hosts */
    }
    const dirSym = path.join(defaultGenDir, 'sym-codex');
    try {
      fs.symlinkSync(customCodexHome, dirSym, process.platform === 'win32' ? 'junction' : 'dir');
      expect(verifyServingPath(path.join(dirSym, 'outside.png'), allowedCtx)).toMatchObject({ ok: false, kind: 'denied' });
      expect(verifyServingPath(path.join(dirSym, 'auth.json'), allowedCtx)).toMatchObject({ ok: false, kind: 'denied' });
    } catch {
      /* ignore if junctions unavailable */
    }

    // A symlinked `generated_images` directory pointing to ~/.codex must NEVER open ~/.codex/*
    const symCodexHome = path.join(tmp, 'sym-codex-home');
    fs.mkdirSync(symCodexHome, { recursive: true });
    const symOutsidePng = path.join(symCodexHome, 'secret.png');
    fs.writeFileSync(symOutsidePng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const symGenRoot = path.join(symCodexHome, 'generated_images');
    try {
      fs.symlinkSync(symCodexHome, symGenRoot, process.platform === 'win32' ? 'junction' : 'dir');
      const symEnv = { CODEX_HOME: symCodexHome };
      const symCtx = ctx({ env: symEnv, allowedCodexGeneratedImageDirs: codexGeneratedImageDirs(home, symEnv) });
      expect(verifyServingPath(path.join(symGenRoot, 'secret.png'), symCtx)).toMatchObject({ ok: false, kind: 'denied' });
      expect(isAllowedCodexGeneratedImagePath(symOutsidePng, codexGeneratedImageDirs(home, symEnv))).toBe(false);
    } catch {
      /* ignore if junctions unavailable */
    }

    // Even if CODEX_HOME were pointed at ~/.claude or ~/.ssh, those directories stay blocked
    const evilEnv = { CODEX_HOME: path.join(home, '.ssh') };
    const evilCtx = ctx({ env: evilEnv, allowedCodexGeneratedImageDirs: codexGeneratedImageDirs(home, evilEnv) });
    expect(isForbiddenFilePath(path.join(home, '.ssh', 'generated_images', 'leak.png'), evilCtx)).toBeTruthy();
  });
});
