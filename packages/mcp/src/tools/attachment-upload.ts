/** `upload_attachment`: completes a staged attachment upload over MCP using its single-use token (D271). */
import { AccessError } from '@embassys/core';
import { parseId } from '@embassys/storage';
import * as z from 'zod';
import { hasUploads } from '../registry.ts';
import { unexpected } from '../results.ts';
import { defineTool } from './tool.ts';

const NAME = 'upload_attachment';
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/** Decodes standard base64 (ignoring ASCII line breaks) into a fresh ArrayBuffer-backed Uint8Array. */
function decodeBase64(input: string): Uint8Array<ArrayBuffer> {
  const clean = input.replace(/[\r\n]/g, '');
  if (clean.length === 0 || clean.length % 4 !== 0 || !BASE64_PATTERN.test(clean))
    throw new AccessError('invalid_input', 'content_base64 is not valid base64');
  let binary: string;
  try {
    binary = atob(clean);
  } catch {
    throw new AccessError('invalid_input', 'content_base64 is not valid base64');
  }
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Encodes UTF-8 text into a fresh ArrayBuffer-backed Uint8Array. */
function encodeUtf8(text: string): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(text);
  const bytes = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  bytes.set(encoded);
  return bytes;
}

export const attachmentUpload = defineTool({
  name: NAME,
  title: 'Upload an attachment',
  description:
    'Upload the file bytes for a staged attachment slot minted by a write tool such as send_email. ' +
    'Requires the upload_id and single-use upload_token returned in an upload_required response; ' +
    'cannot be called without them. Provide either content_base64 (for binary or any file) or ' +
    'content_text (for UTF-8 text files), not both. Use this when direct HTTP PUT to upload_url is not available.',
  schema: z.object({
    upload_id: z
      .string()
      .min(1)
      .max(100)
      .describe('The upload_id from an upload_required response.'),
    upload_token: z
      .string()
      .min(1)
      .max(4096)
      .describe('The single-use upload_token returned alongside upload_id in upload_required.'),
    content_base64: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Standard base64-encoded file bytes. Provide either content_base64 or content_text, not both.',
      ),
    content_text: z
      .string()
      .min(1)
      .optional()
      .describe(
        'UTF-8 text file content. Provide either content_text or content_base64, not both.',
      ),
  }),
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  // Served once any capability declares staged uploads (`Capability.uploads`).
  enabled: hasUploads,
  async handle({ deps, caller }, { upload_id, upload_token, content_base64, content_text }) {
    const hasBase64 = content_base64 !== undefined;
    const hasText = content_text !== undefined;
    if (hasBase64 === hasText)
      throw new AccessError(
        'invalid_input',
        'provide exactly one of content_base64 or content_text',
      );
    const id = parseId('upload', upload_id);
    if (!id) throw new AccessError('upload_not_found', 'no attachment upload of yours has that id');
    const bytes = hasBase64 ? decodeBase64(content_base64) : encodeUtf8(content_text!);
    try {
      const completed = await deps.permissions.completeUpload(id, upload_token, bytes, {
        userId: caller.userId,
        clientId: caller.clientId,
      });
      const nextStep =
        'Once all uploads succeed, call the write tool again with the same inputs, ' +
        'replacing attachments with attachment_ids set to the list of upload_id values.';
      const output = {
        status: 'uploaded',
        upload_id: completed.uploadId,
        filename: completed.filename,
        media_type: completed.mediaType,
        size_bytes: completed.sizeBytes,
        sha256: completed.sha256,
        next_step: nextStep,
      };
      return {
        content: [
          {
            type: 'text',
            text: `Uploaded ${completed.filename} (${completed.sizeBytes} bytes). ${nextStep}`,
          },
          { type: 'text', text: JSON.stringify(output) },
        ],
        structuredContent: output,
      };
    } catch (error) {
      if (error instanceof AccessError) throw error;
      return unexpected(NAME, error);
    }
  },
});
