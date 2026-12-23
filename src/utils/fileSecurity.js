import { AppError } from './response.js';

/**
 * Inspects actual binary magic bytes (file header signatures) to verify uploaded files
 * genuinely match their declared MIME type, preventing spoofed HTML/SVG/JS/EXE uploads.
 */
export function detectMagicMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // WebP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }

  // PDF: %PDF-
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }

  // DOCX (OOXML ZIP): PK\x03\x04
  if (buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04) {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }

  // Legacy DOC (OLE2 Compound File): D0 CF 11 E0 A1 B1 1A E1
  if (
    buffer.length >= 8 &&
    buffer[0] === 0xd0 &&
    buffer[1] === 0xcf &&
    buffer[2] === 0x11 &&
    buffer[3] === 0xe0
  ) {
    return 'application/msword';
  }

  return null;
}

/**
 * Validates that a buffer's real binary signature matches an allowed set of MIME types.
 * Throws 400 INVALID_FILE_SIGNATURE on spoofed or corrupted files.
 */
export function assertValidFileSignature(
  buffer,
  declaredMime = '',
  allowedMimes = [
    'image/png',
    'image/jpeg',
    'image/webp',
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/msword'
  ]
) {
  const detected = detectMagicMime(buffer);
  const normalizedDeclared = String(declaredMime || '').toLowerCase().trim() === 'image/jpg'
    ? 'image/jpeg'
    : String(declaredMime || '').toLowerCase().trim();

  if (!detected || !allowedMimes.includes(detected)) {
    throw new AppError(
      'Uploaded file failed binary signature verification. Please upload a genuine PNG, JPG, WebP, PDF, or Word file.',
      400,
      'INVALID_FILE_SIGNATURE'
    );
  }

  // Guard against polyglot / gross mismatch (e.g. PDF header declared as image/png)
  if (normalizedDeclared && allowedMimes.includes(normalizedDeclared) && normalizedDeclared !== detected) {
    // Allow image/jpeg <-> image/png minor mismatches only if both are allowed images; block cross-family spoofing
    const bothImages = normalizedDeclared.startsWith('image/') && detected.startsWith('image/');
    if (!bothImages) {
      throw new AppError(
        `File content (${detected}) does not match declared file type (${normalizedDeclared}).`,
        400,
        'MIME_SIGNATURE_MISMATCH'
      );
    }
  }

  return detected;
}

export const SAFE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
