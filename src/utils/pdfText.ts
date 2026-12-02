/**
 * @file src/utils/pdfText.ts
 * @description Shared PDF text extraction.
 *
 * Extracted so the PDF tool and the room knowledge base share one
 * implementation. `pdf-parse` is a hard dependency.
 */

import { PDFParse } from 'pdf-parse';

/**
 * Extract plain text from PDF bytes. Returns an empty string for a PDF that
 * contains no text layer (a scan, for example) so callers can distinguish
 * "no text" from an error.
 */
export async function extractPdfText(pdfBytes: Buffer): Promise<string> {
  const parser = new PDFParse({ data: Buffer.from(pdfBytes) });
  try {
    const data = await parser.getText();
    return data.text?.trim() ?? '';
  } finally {
    await parser.destroy?.();
  }
}
