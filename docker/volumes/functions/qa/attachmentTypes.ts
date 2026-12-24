/**
 * The files that task comments, bug attachments and bug comments accept, by extension.
 * After changing the list run `npm run sync:shared`, and add a migration that teaches
 * self-hosted databases the new types (docs/comment-attachments.md).
 * JPEG comes first because Safari converts photos to the first type a file dialog names.
 */
export const ATTACHMENT_TYPES = new Map([
  ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['jfif', 'image/jpeg'],
  ['png', 'image/png'], ['webp', 'image/webp'], ['gif', 'image/gif'], ['heic', 'image/heic'], ['heif', 'image/heif'],
  ['mp4', 'video/mp4'], ['mov', 'video/quicktime'], ['webm', 'video/webm'],
  ['pdf', 'application/pdf'],
  ['doc', 'application/msword'], ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['xls', 'application/vnd.ms-excel'], ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['ppt', 'application/vnd.ms-powerpoint'], ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['txt', 'text/plain'], ['log', 'text/plain'], ['csv', 'text/csv'], ['json', 'application/json'],
  ['md', 'text/markdown'], ['markdown', 'text/markdown'],
  ['zip', 'application/zip'], ['rar', 'application/vnd.rar'], ['7z', 'application/x-7z-compressed'],
]);
export const attachmentType = (fileName: string) => ATTACHMENT_TYPES.get(fileName.split('.').pop()!.toLowerCase());

/** Checks the first bytes of a file. Archives and documents are never opened; they are only offered as downloads. */
export function attachmentContentMatches(type: string, bytes: Uint8Array): boolean {
  const at = (start: number, ...values: string[]) => values.some(value =>
    bytes.length >= start + value.length && [...value].every((char, index) => bytes[start + index] === char.charCodeAt(0)));
  switch (type) {
    case 'image/jpeg': return at(0, '\xff\xd8\xff');
    case 'image/png': return at(0, '\x89PNG\r\n\x1a\n');
    case 'image/gif': return at(0, 'GIF87a', 'GIF89a');
    case 'image/webp': return at(0, 'RIFF') && at(8, 'WEBP');
    case 'image/heic': case 'image/heif': case 'video/mp4': return bytes.length >= 12 && at(4, 'ftyp');
    // Older QuickTime files start with another atom instead of ftyp.
    case 'video/quicktime': return bytes.length >= 12 && at(4, 'ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot');
    case 'video/webm': return at(0, '\x1a\x45\xdf\xa3');
    case 'application/pdf': return at(0, '%PDF-');
    case 'application/zip': return at(0, 'PK\x03\x04', 'PK\x05\x06', 'PK\x07\x08');
    case 'application/vnd.rar': return at(0, 'Rar!\x1a\x07');
    case 'application/x-7z-compressed': return at(0, '7z\xbc\xaf\x27\x1c');
    case 'text/plain': case 'text/csv': case 'application/json': return isText(bytes);
    // Markdown often quotes HTML, and is only ever downloaded with nosniff.
    case 'text/markdown': return isText(bytes, true);
    // Old Office files, and new ones with a password, are OLE containers. The others are ZIP files.
    default: return [...ATTACHMENT_TYPES.values()].includes(type) && at(0, 'PK\x03\x04', '\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1');
  }
}

/** Excel saves CSV in the system's own encoding and PowerShell writes UTF-16 logs, so text need not be UTF-8. */
function isText(bytes: Uint8Array, mayQuoteHtml = false): boolean {
  const start = bytes.slice(0, 8192);
  const utf16 = (start[0] === 0xff && start[1] === 0xfe) || (start[0] === 0xfe && start[1] === 0xff);
  if (!utf16 && start.includes(0)) return false;
  const text = new TextDecoder().decode(utf16 ? start.filter(byte => byte) : start);
  return mayQuoteHtml || !/<\s*(?:!doctype\s+html|html|svg|script)\b/i.test(text);
}
