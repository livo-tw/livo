import { attachmentContentMatches, attachmentType } from './attachmentTypes.ts';

/** The task provider owns its reservations; QA issue IDs are never task IDs. */
export const COMMENT_FILE_LIMIT = 200 * 1024 * 1024;
export const COMMENT_PART_BYTES = 5 * 1024 * 1024;
export const COMMENT_FILE_COUNT = 10;
export class CommentAttachmentError extends Error {
  constructor(public code: string, public status = 400) { super(code); }
}
export function commentNeed(ok: unknown, code: string, status = 400): asserts ok {
  if (!ok) throw new CommentAttachmentError(code, status);
}
export function commentFileError(file: { name: string; type: string; size: number }): 'file_size' | 'file_type' | 'file_name' | undefined {
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > COMMENT_FILE_LIMIT) return 'file_size';
  if (typeof file.name !== 'string' || !file.name.trim() || file.name.length > 180 || /[\x00-\x1f\\/]/.test(file.name)) return 'file_name';
  if (!file.type || attachmentType(file.name) !== file.type) return 'file_type';
}
export function commentSignature(mime: string, bytes: Uint8Array): void {
  commentNeed(attachmentContentMatches(mime, bytes), 'file_signature');
}
export function commentUUID(value: unknown): string {
  commentNeed(typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value), 'invalid_id');
  return value;
}
export function commentId(value: unknown): string {
  commentNeed(typeof value === 'string' && /^[\w:-]{1,180}$/.test(value), 'invalid_id'); return value;
}
export function commentPublishInput(body: Record<string, unknown>) {
  const taskId = commentId(body.taskId), commandId = commentUUID(body.commandId);
  commentNeed(typeof body.body === 'string' && body.body.length <= 20000, 'invalid_comment');
  const uploadIds = body.uploadIds ?? [], mentionIds = body.mentionIds ?? [];
  commentNeed(Array.isArray(uploadIds) && uploadIds.length <= COMMENT_FILE_COUNT && new Set(uploadIds).size === uploadIds.length, 'attachment_count');
  commentNeed(Array.isArray(mentionIds) && mentionIds.length <= 100, 'invalid_mentions');
  const uploads = uploadIds.map(commentUUID), mentions = [...new Set(mentionIds.map(commentId))];
  commentNeed(body.body.replace(/<[^>]*>/g, '').trim() || uploads.length, 'invalid_comment');
  return { taskId, commandId, body: body.body.trim(), uploadIds: uploads, mentionIds: mentions };
}
export function commentEditInput(body: Record<string, unknown>) {
  const input = commentPublishInput({ ...body, mentionIds: [] });
  const targetId = commentId(body.commentId);
  commentNeed(typeof body.previousBody === 'string' && body.previousBody.length <= 20000 && input.uploadIds.length, 'invalid_comment');
  return { ...input, commentId: targetId, previousBody: body.previousBody };
}
export type CommentMedia = { id: string; commentId?: string; taskId: string; fileName: string; mimeType: string; size: number };
