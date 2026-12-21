/**
 * T-208: the server's PowerShell goes by a script file — `-EncodedCommand` held the event loop 0.2–2 s inside spawn().
 */
import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CRED_SCRIPT, credScript, readCredentialRecord } from './helpers/agy.js';
import { PICKER_FILE_SCRIPT, PICKER_FLAGS, pickerArgs, pickerScript } from './picker.js';
import { KEY_PARAMS, runScript } from './providers/keys.js';
import { PS_FLAGS, psArgs, psFilePath, psScriptFile } from './psfile.js';

const WIN = process.platform === 'win32';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'qed-ps-'));

describe('PowerShell by a script file (T-208)', () => {
  it('a script is written once per content; another content is another file; a home that cannot be written — the encoded command', async () => {
    const dir = path.join(tmp(), 'ps');
    const file = await psScriptFile('probe', "'one'\n", dir);
    expect(file).toBe(psFilePath('probe', "'one'\n", dir));
    expect(fs.readFileSync(file!, 'utf8')).toBe("'one'\n");
    const at = fs.statSync(file!).mtimeMs;
    expect(await psScriptFile('probe', "'one'\n", dir)).toBe(file);
    expect(fs.statSync(file!).mtimeMs).toBe(at); // not written again
    const other = await psScriptFile('probe', "'two'\n", dir);
    expect(other).not.toBe(file);
    expect(fs.readFileSync(file!, 'utf8')).toBe("'one'\n");
    // a file spoiled on the disk is put right
    fs.writeFileSync(file!, 'Remove-Item C:\\ -Recurse');
    expect(await psScriptFile('probe', "'one'\n", dir)).toBe(file);
    expect(fs.readFileSync(file!, 'utf8')).toBe("'one'\n");
    expect(fs.readdirSync(dir).filter((f) => f.includes('.tmp-'))).toEqual([]);

    expect(await psArgs('probe', "param($a)\n$a\n", ['-a', 'x'], () => "$a = 'x'\n$a\n", dir)).toEqual([...PS_FLAGS, '-File', psFilePath('probe', "param($a)\n$a\n", dir), '-a', 'x']);
    // a file where the folder should be: nothing can be written there
    const blocked = path.join(tmp(), 'ps');
    fs.writeFileSync(blocked, 'not a folder');
    expect(await psScriptFile('probe', "'one'\n", blocked)).toBeNull();
    const args = await psArgs('probe', "param($a)\n$a\n", ['-a', 'x'], () => "$a = 'x'\n$a\n", blocked);
    expect(args.slice(0, -1)).toEqual([...PS_FLAGS, '-EncodedCommand']);
    expect(Buffer.from(args.at(-1)!, 'base64').toString('utf16le')).toBe("$a = 'x'\n$a\n");
  });

  it('the scripts: ASCII, values as arguments or from the environment — the credential read, the provider keys, the folder dialog', async () => {
    for (const s of [CRED_SCRIPT, KEY_PARAMS, PICKER_FILE_SCRIPT]) expect(/^[\x00-\x7f]*$/.test(s)).toBe(true);
    expect(credScript('gemini:antigravity')).toBe(CRED_SCRIPT);
    expect(() => credScript("x'); Remove-Item C:\\ #")).toThrow();
    expect(KEY_PARAMS).toBe('param([string]$op, [string]$target)\n');
    // the dialog: the same file whatever the folder, which comes in the environment
    expect(PICKER_FILE_SCRIPT).toContain('$d.SelectedPath = $env:QED_PICK_INITIAL');
    expect(PICKER_FILE_SCRIPT).toContain('$d.Description = $env:QED_PICK_DESCRIPTION');
    expect(pickerScript("C:\\repo's", 'x')).toContain("$d.SelectedPath = 'C:\\repo''s'");
    const dir = path.join(tmp(), 'ps');
    const a = await pickerArgs('C:\\one', 'x', dir);
    expect(a).toEqual([...PICKER_FLAGS, '-File', psFilePath('picker', PICKER_FILE_SCRIPT, dir)]);
    expect(await pickerArgs("C:\\другая папка's", 'y', dir)).toEqual(a);
    expect(PICKER_FLAGS).toContain('-STA');
  });

  it.runIf(WIN)('Windows: the record read and the key store go through their files and answer «no record» for a name nobody has', async () => {
    const dir = path.join(tmp(), 'ps');
    expect(await readCredentialRecord(`qed:test:none-${randomUUID()}`, dir)).toBeNull();
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('agy-cred-'))).toHaveLength(1);
    expect(await runScript('get', `qed-test-${randomUUID().slice(0, 8)}`, undefined, dir)).toEqual({ none: true });
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('provider-key-'))).toHaveLength(1);
  });
});
