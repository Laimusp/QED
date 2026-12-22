import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import picomatch from 'picomatch';
import { describe, expect, it } from 'vitest';
import { parseRemote } from '../../shared/remote.js';
import { DEFAULT_CONFIG, mergeConfig } from '../../shared/schema.js';
import { PACKAGE_ROOT } from '../../shared/self.js';
import { settingsFromRaw } from '../../shared/settings.js';
import { networkFromRaw } from '../voice/network.js';

const read = (file: string) => fs.readFileSync(path.join(PACKAGE_ROOT, file), 'utf8');
const example = (name: string) => YAML.parse(read(`examples/${name}.example.yaml`));

describe('first run templates', () => {
  it('uses the same settings, network and project readers as the application', () => {
    const { network, ...board } = JSON.parse(read('examples/settings.example.json'));
    expect(settingsFromRaw(board)).toMatchObject(board);
    expect(board).toMatchObject({ agent_permissions: 'safe', answer_style: 'default', claude_notify: false, blocked_mcps: [], time_zone: null });
    expect(networkFromRaw({ network })).toEqual({
      mode: 'direct',
      scope: 'shared',
      agents: { claude: 'direct', codex: 'direct', antigravity: 'direct' },
      proxy: null,
    });
    const project = example('project');
    expect(mergeConfig(project)).toMatchObject(project);
    expect(mergeConfig(project).release).toEqual(DEFAULT_CONFIG.release);
    for (const name of ['build', 'merge']) {
      const fragment = example(`release/${name}`);
      expect(mergeConfig({ ...project, ...fragment })).toMatchObject(fragment);
    }
  });

  it('keeps management local and both optional device entrances on separate ports', () => {
    expect(parseRemote(example('remote'))).toBeNull();
    for (const mode of ['reverse-proxy', 'byo-tls']) {
      const value = example(`remote/${mode}`);
      if (mode === 'byo-tls' && process.platform !== 'win32') {
        expect(path.win32.isAbsolute(value.cert)).toBe(true);
        expect(path.win32.isAbsolute(value.key)).toBe(true);
        value.cert = path.resolve('cert.pem');
        value.key = path.resolve('key.pem');
      }
      expect(parseRemote(value)).toMatchObject({ mode, host: '127.0.0.1', listen: 42443, public_url: value.public_url });
    }
  });
});

describe('package for a built board', () => {
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json')).packages;
  it('keeps the manifest and lock in sync, with build tools and the pinned SheetJS archive out of production', () => {
    expect(pkg.private).toBe(true);
    expect(pkg.repository.url).toMatch(/^git\+https:\/\/github\.com\/[^/]+\/[^/]+\.git$/);
    expect(pkg.engines.node).toBe('^22.22.0 || ^24.0.0 || >=26.0.0');
    for (const key of ['engines', 'dependencies', 'devDependencies']) expect(lock[''][key]).toEqual(pkg[key]);
    for (const dep of Object.keys(pkg.dependencies)) expect(lock[`node_modules/${dep}`].dev).not.toBe(true);
    for (const dep of ['typescript', 'tsx', 'vite', 'vitest', 'esbuild', '@types/node', 'xlsx']) {
      expect(pkg.dependencies[dep]).toBeUndefined();
      expect(lock[`node_modules/${dep}`].dev).toBe(true);
    }
    const archive = 'https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz';
    expect(pkg.devDependencies.xlsx).toBe(archive);
    expect(lock['node_modules/xlsx']).toMatchObject({ version: '0.20.3', resolved: archive, integrity: expect.stringMatching(/^sha512-[\w+/]{86}==$/) });
  });

  it('lists the CLI, browser, installation resources and examples without working files', () => {
    const patterns: string[] = pkg.files;
    const listed = (file: string) => patterns.reduce((was, rule) => {
      const glob = rule.replace(/^!/, '').replace(/\/$/, '/**');
      return picomatch(glob, { dot: true })(file) ? !rule.startsWith('!') : was;
    }, false);
    for (const file of [
      pkg.bin.qed.replace(/^\.\//, ''), 'dist/ui/index.html', 'dist/server/setup/setup.js',
      'src/skills/launcher/QED.cs', 'ui/public/favicon.ico', 'skills/qed-task/SKILL.md',
      'src/skills/remote/vps.sh', 'src/server/remote/agent/agent.ps1', 'output-styles/sut.md',
      'examples/settings.example.json', 'examples/release/build.example.yaml',
    ]) expect(listed(file), file).toBe(true);
    for (const file of ['.qed/config.yaml', '.env', 'examples/settings.json', 'dist/server/testkit.js', 'dist/cli.js.map', 'dist/ui/assets/app.js.map', 'dist/server/settings.test.js', 'fixtures/fake-claude.mjs', 'src/server/http.ts'])
      expect(listed(file), file).toBe(false);
  });
});
