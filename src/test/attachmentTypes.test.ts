import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ATTACHMENT_TYPES, attachmentContentMatches, attachmentType } from '@/lib/attachmentTypes';
import { attachmentAccept, withKnownFileType } from '@/lib/attachmentFileType';

const bytes = (...parts: (string | number[])[]) =>
  Uint8Array.from(parts.flatMap(part => typeof part === 'string' ? [...new TextEncoder().encode(part)] : part));
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const officeNames = ['a.doc', 'a.docx', 'a.xls', 'a.xlsx', 'a.ppt', 'a.pptx'];

afterEach(() => vi.unstubAllGlobals());

describe('shared attachment types', () => {
  it('knows files by extension only', () => {
    expect(attachmentType('Report.XLSX')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(attachmentType('archive.tar.7z')).toBe('application/x-7z-compressed');
    for (const name of ['page.html', 'logo.svg', 'setup.exe', 'macro.xlsm', 'constructor', 'noextension']) expect(attachmentType(name)).toBeUndefined();
  });
  it('self-hosted migrations allow every type on both buckets and in both functions', () => {
    const read = (name: string) => readFileSync(`supabase/migrations/${name}`, 'utf8');
    const upgrades = read('20261224_markdown_zip_attachments.sql') + read('20261225_common_attachment_types.sql');
    for (const original of ['20261002_qa_workflow.sql', '20261119_task_comment_attachments.sql'])
      expect([...ATTACHMENT_TYPES.values()].filter(type => !(read(original) + upgrades).includes(`'${type}'`))).toEqual([]);
  });
  it('accepts Office files in either container, because passwords and renamed files change it', () => {
    for (const name of officeNames) {
      expect(attachmentContentMatches(attachmentType(name)!, bytes('PK\x03\x04'))).toBe(true);
      expect(attachmentContentMatches(attachmentType(name)!, bytes(OLE))).toBe(true);
      expect(attachmentContentMatches(attachmentType(name)!, bytes('<html></html>'))).toBe(false);
    }
  });
  it.each([
    ['clip.mov', bytes([0, 0, 0, 20], 'ftypqt  '), bytes([0, 0, 0, 8], 'wide', [0, 0, 0, 0])],
    ['photo.heic', bytes([0, 0, 0, 24], 'ftypheic')],
    ['logs.rar', bytes('Rar!', [0x1a, 7, 0]), bytes('Rar!', [0x1a, 7, 1, 0])],
    ['logs.7z', bytes([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])],
  ] as [string, ...Uint8Array[]][])('checks the first bytes of %s', (name, ...samples) => {
    for (const sample of samples) expect(attachmentContentMatches(attachmentType(name)!, sample)).toBe(true);
    for (const fake of [bytes('MZ program, not media'), new Uint8Array()]) expect(attachmentContentMatches(attachmentType(name)!, fake)).toBe(false);
  });
  it('accepts text in the encodings Excel and PowerShell write, but not binaries or HTML', () => {
    const big5 = bytes([0xa6, 0x57, 0xba, 0xd9], ',1\r\n');
    const utf16 = (value: string) => Uint8Array.from([0xff, 0xfe, ...[...value].flatMap(char => [char.charCodeAt(0), 0])]);
    expect(attachmentContentMatches('text/csv', big5)).toBe(true);
    expect(attachmentContentMatches('text/plain', utf16('error at line 1'))).toBe(true);
    expect(attachmentContentMatches('text/plain', utf16('<script>bad</script>'))).toBe(false);
    expect(attachmentContentMatches('text/csv', bytes('a,b', [0, 1]))).toBe(false);
    expect(attachmentContentMatches('text/html', bytes('hello'))).toBe(false);
  });
  it('names files by extension however the operating system reports them', () => {
    const named = (name: string, type: string) => withKnownFileType(new File(['x'], name, { type })).type;
    expect(named('data.csv', 'application/vnd.ms-excel')).toBe('text/csv');
    expect(named('server.log', '')).toBe('text/plain');
    expect(named('logs.rar', 'application/x-compressed')).toBe('application/vnd.rar');
    expect(named('setup.exe', 'application/x-msdownload')).toBe('application/x-msdownload');
  });
  it('lets Safari convert HEIC photos to JPEG and offers HEIC elsewhere', () => {
    const offered = (userAgent: string) => { vi.stubGlobal('navigator', { userAgent }); return attachmentAccept().split(','); };
    const safari = offered('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1');
    expect(safari[0]).toBe('image/jpeg');
    expect(safari).toEqual(expect.arrayContaining(['.jpg', '.mov', '.docx']));
    expect(safari.join()).not.toMatch(/hei[cf]/);
    expect(offered('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36')).toContain('.heic');
  });
});
