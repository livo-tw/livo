import { ATTACHMENT_TYPES, attachmentType } from './attachmentTypes';

/**
 * Browsers copy a file's type from the operating system: Windows calls ZIP
 * application/x-zip-compressed and often has no type at all for Markdown. Storage compares
 * the stored type with the reserved one, so name files by extension when they are chosen.
 */
export function withKnownFileType(file: File): File {
  const type = attachmentType(file.name);
  return !type || type === file.type ? file : new File([file], file.name, { type, lastModified: file.lastModified });
}

/** Safari turns HEIC photos into JPEG, which every browser can show, unless the file dialog asks for HEIC. */
export function attachmentAccept(): string {
  const safari = /AppleWebKit/.test(navigator.userAgent) && !/Chrom(e|ium)\//.test(navigator.userAgent);
  const offered = [...ATTACHMENT_TYPES].filter(([, type]) => !safari || !/^image\/hei[cf]$/.test(type));
  return [...new Set(offered.flatMap(([extension, type]) => [type, `.${extension}`]))].join(',');
}
