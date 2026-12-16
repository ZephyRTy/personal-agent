import { z } from "zod";

export const MAX_FILES = 6;
export const MAX_TOTAL = 8 * 1024 * 1024;
export const MAX_IMAGE = 4 * 1024 * 1024;
export const MAX_TEXT = 64 * 1024;
export const AttachmentSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(180)
      .regex(/^[^/\\\x00-\x1f\x7f]+$/),
    mime: z.enum(["image/png", "image/jpeg", "image/webp", "text/plain"]),
    data: z
      .string()
      .min(4)
      .max(Math.ceil(MAX_IMAGE / 3) * 4),
  })
  .strict();
export type Attachment = z.infer<typeof AttachmentSchema>;
export const AttachmentsSchema = z.array(AttachmentSchema).max(MAX_FILES);
