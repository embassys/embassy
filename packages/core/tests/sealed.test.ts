import { describe, expect, test } from 'vite-plus/test';
import { idOf } from '@embassys/storage';
import * as z from 'zod';
import {
  downloadClaim,
  SEALED,
  SealedValueError,
  tokenContext,
  Vault,
  writePayload,
  writeReceipt,
} from '../src/index.ts';

const row = { ownerId: idOf('user', 'o'), connector: 'google', subject: 'g-1' };
const action = { permissionId: 'p', key: 'k' };

describe('sealed boxes', () => {
  test('values sealed before boxes still open: the same additional data', async () => {
    const vault = await Vault.fromKey(Vault.generateKey());
    const payload = { input: { to: 'a@x.com' }, account: null };
    const receipt = { output: { id: 'm1' }, accounts: [{ id: 'c', connector: 'g', label: 'l' }] };
    const claim = {
      execution: 'e',
      record: 0,
      attachment: 1,
      holder: 'h',
      client: 'c',
      sha256: 'ab',
      issued: 1,
    };
    const stored = {
      access: await vault.seal('ya29', 'access:o:google:g-1'),
      refresh: await vault.seal('1//r', 'refresh:o:google:g-1'),
      input: await vault.seal(JSON.stringify(payload), 'action:p:k:input'),
      receipt: await vault.seal(JSON.stringify(receipt), 'action:p:k:receipt'),
      download: await vault.seal(JSON.stringify(claim), 'embassy/attachment-download'),
    };
    expect(await vault.box(SEALED.accessToken, z.string()).open(stored.access, row)).toBe('ya29');
    expect(await vault.box(SEALED.refreshToken, z.string()).open(stored.refresh, row)).toBe('1//r');
    expect(await vault.box(SEALED.writeInput, writePayload).open(stored.input, action)).toEqual(
      payload,
    );
    expect(await vault.box(SEALED.writeReceipt, writeReceipt).open(stored.receipt, action)).toEqual(
      receipt,
    );
    expect(await vault.box(SEALED.attachmentDownload, downloadClaim).open(stored.download)).toEqual(
      claim,
    );
    expect(SEALED.accessToken.aad(row)).toBe(tokenContext(row, 'access'));
  });

  test('a box writes what an older reader opens', async () => {
    const vault = await Vault.fromKey(Vault.generateKey());
    const sealed = await vault.box(SEALED.accessToken, z.string()).seal('ya29', row);
    expect(await vault.open(sealed, 'access:o:google:g-1')).toBe('ya29');
    const held = await vault
      .box(SEALED.writeInput, writePayload)
      .seal({ input: { a: 1 }, account: 'x' }, action);
    expect(JSON.parse(await vault.open(held, 'action:p:k:input'))).toEqual({
      input: { a: 1 },
      account: 'x',
    });
  });

  test('another row, another purpose, an edit or the wrong shape does not open', async () => {
    const vault = await Vault.fromKey(Vault.generateKey());
    const inputs = vault.box(SEALED.writeInput, writePayload);
    const sealed = await inputs.seal({ input: {}, account: null }, action);
    const problem = (promise: Promise<unknown>) =>
      promise.then(
        () => null,
        (error: unknown) => (error instanceof SealedValueError ? error.problem : error),
      );
    expect(await problem(inputs.open(sealed, { ...action, key: 'other' }))).toBe('forged');
    expect(await problem(vault.box(SEALED.writeReceipt, writeReceipt).open(sealed, action))).toBe(
      'forged',
    );
    // One character of the ciphertext, well before the tag's padding bits.
    const at = sealed.lastIndexOf('.') + 2;
    const edited = sealed.slice(0, at) + (sealed[at] === 'A' ? 'B' : 'A') + sealed.slice(at + 1);
    expect(await problem(inputs.open(edited, action))).toBe('forged');
    expect(await problem(inputs.open('not sealed', action))).toBe('unreadable');
    const wrong = await vault.seal(JSON.stringify({ input: 'x' }), SEALED.writeInput.aad(action));
    expect(await problem(inputs.open(wrong, action))).toBe('shape');
    const notJson = await vault.seal('{', SEALED.writeInput.aad(action));
    expect(await problem(inputs.open(notJson, action))).toBe('shape');
  });

  test('sealing checks the value too', async () => {
    const vault = await Vault.fromKey(Vault.generateKey());
    await expect(
      vault
        .box(SEALED.attachmentDownload, downloadClaim)
        .seal({ execution: 'e' } as z.infer<typeof downloadClaim>),
    ).rejects.toThrow();
  });

  test('sealBytes and openBytes round-trip raw binary payloads with AAD binding', async () => {
    const vault = await Vault.fromKey(Vault.generateKey());
    const raw = new Uint8Array(70_000);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 31) & 0xff;
    const aad = SEALED.attachmentUploadBlob.aad({ uploadId: 'upl_1', ownerId: 'usr_1' });
    const sealed = await vault.sealBytes(raw, aad);
    const opened = await vault.openBytes(sealed, aad);
    expect(opened).toEqual(raw);
    const wrongAad = SEALED.attachmentUploadBlob.aad({ uploadId: 'upl_2', ownerId: 'usr_1' });
    await expect(vault.openBytes(sealed, wrongAad)).rejects.toThrow();
    const corrupted = new Uint8Array(sealed);
    corrupted[corrupted.length - 1] = corrupted.at(-1)! ^ 0x01;
    await expect(vault.openBytes(corrupted, aad)).rejects.toThrow();
  });
});
