/**
 * Utilities for repairing UTF-8/Latin-1 mojibake (commonly caused by Multer/busboy
 * decoding UTF-8 filenames as Latin-1, or legacy PDF/Word exports) and normalizing Unicode.
 */

const MOJIBAKE_PATTERN = /(?:Ã[\x80-\xBF]|Â[\x80-\xBF]|Ì[\x80-\xBF]|â€|â€“|â€”|â€œ|â€|Ã±|Ã¡|Ã©|Ã­|Ã³|Ãº|Ã¼|Ã|Ã‰|Ã|Ã“|Ãš)/;

export function fixMojibake(input: string): string {
  if (!input) return input;
  let value = input;

  // Attempt Latin-1 -> UTF-8 repair only when typical double-encoded UTF-8 bytes are present
  if (MOJIBAKE_PATTERN.test(value)) {
    try {
      const repaired = Buffer.from(value, 'latin1').toString('utf8');
      // Accept repair if it did not introduce replacement chars
      if (!repaired.includes('\uFFFD')) {
        value = repaired;
      }
    } catch {
      // keep original if conversion fails
    }
  }

  // Strip non-printable C0/C1 control chars (keep \t, \n, \r)
  // eslint-disable-next-line no-control-regex
  value = value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u0080-\u009F]/g, '');

  // Normalize decomposed accents (NFD from macOS filenames) to NFC
  try {
    value = value.normalize('NFC');
  } catch {
    // ignore
  }

  return value;
}

export function sanitizeFilename(raw: string): string {
  return fixMojibake(raw || '').trim();
}
