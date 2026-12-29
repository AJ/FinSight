// Re-exports from the extraction pipeline.
// The PDF extraction logic now lives in src/lib/parsers/extraction/.

export {
  extractTextFromPDF,
  PDFPasswordError,
  PASSWORD_REASON,
  isPasswordError,
} from './extraction/pdfExtractionPipeline';
