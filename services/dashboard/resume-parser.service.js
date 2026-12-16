'use strict';

const path = require('node:path');
const pdfParsePkg = require('pdf-parse');
const mammoth = require('mammoth');
const { DashboardError } = require('./history.service');

async function extractPdfText(buffer) {
  if (typeof pdfParsePkg === 'function') {
    const res = await pdfParsePkg(buffer);
    return res?.text || '';
  }
  if (typeof pdfParsePkg?.PDFParse === 'function') {
    const parser = new pdfParsePkg.PDFParse({ data: buffer });
    try {
      const res = await parser.getText();
      return res?.text || '';
    } finally {
      if (typeof parser.destroy === 'function') {
        await parser.destroy().catch(() => {});
      }
    }
  }
  throw new Error('pdf-parse parser unavailable');
}

const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;
const MAX_RESUME_CHARS = 24_000;
const TRUNCATION_NOTICE = '\n\n[Resume truncated to preserve AI context limit]';
const PARSE_TIMEOUT_MS = 15_000;
const MAX_FILENAME_CHARS = 180;

const SUPPORTED_EXTENSIONS = new Set(['.pdf', '.docx', '.txt', '.md']);

function withTimeout(promise, ms, message) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new DashboardError('RESUME_PARSE_TIMEOUT', message, 408));
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function cleanResumeText(rawText) {
  if (!rawText || typeof rawText !== 'string') return '';
  return rawText
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function sanitizeFileName(rawName, fallbackExt = '.pdf') {
  const base = path.basename(String(rawName || '').trim() || `resume${fallbackExt}`);
  const safe = base.replace(/[\r\n\t\x00-\x1f]/g, '').trim();
  if (!safe) return `resume${fallbackExt}`;
  return safe.length > MAX_FILENAME_CHARS ? safe.slice(0, MAX_FILENAME_CHARS) : safe;
}

function detectExtension(fileName, mimeType) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  if (SUPPORTED_EXTENSIONS.has(ext)) {
    return ext;
  }
  const mime = String(mimeType || '').toLowerCase();
  if (mime === 'application/pdf') return '.pdf';
  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return '.docx';
  if (mime === 'text/markdown') return '.md';
  if (mime === 'text/plain') return '.txt';
  return ext;
}

async function parseResumeBuffer({ buffer, fileName, mimeType = '' }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new DashboardError('INVALID_PAYLOAD', 'Resume file payload cannot be empty.', 400);
  }
  if (buffer.length > MAX_FILE_SIZE_BYTES) {
    throw new DashboardError('FILE_TOO_LARGE', 'Resume file exceeds maximum allowed size of 10MB.', 400);
  }

  const ext = detectExtension(fileName, mimeType);
  if (!SUPPORTED_EXTENSIONS.has(ext)) {
    throw new DashboardError(
      'UNSUPPORTED_FILE_TYPE',
      'Unsupported file format. Please upload a PDF, DOCX, TXT, or MD file.',
      400
    );
  }

  const safeName = sanitizeFileName(fileName, ext);
  let rawText = '';

  try {
    if (ext === '.pdf') {
      rawText = await withTimeout(extractPdfText(buffer), PARSE_TIMEOUT_MS, 'PDF text extraction timed out.');
    } else if (ext === '.docx') {
      const docxResult = await withTimeout(
        mammoth.extractRawText({ buffer }),
        PARSE_TIMEOUT_MS,
        'DOCX text extraction timed out.'
      );
      rawText = docxResult?.value || '';
    } else {
      rawText = buffer.toString('utf8');
    }
  } catch (err) {
    if (err instanceof DashboardError) throw err;
    throw new DashboardError(
      'RESUME_PARSE_FAILED',
      `Unable to extract text from ${ext.toUpperCase().slice(1)} file. Please ensure it is not password-protected or corrupted.`,
      400
    );
  }

  let cleanedText = cleanResumeText(rawText);
  if (!cleanedText || cleanedText.length < 20) {
    throw new DashboardError(
      'EMPTY_RESUME_FILE',
      'The uploaded resume appears blank or is a scanned image with no selectable text. Please upload a text-based PDF, DOCX, TXT, or MD file.',
      400
    );
  }

  let truncated = false;
  if (cleanedText.length > MAX_RESUME_CHARS) {
    const keepLen = Math.max(0, MAX_RESUME_CHARS - TRUNCATION_NOTICE.length);
    cleanedText = cleanedText.slice(0, keepLen).trimEnd() + TRUNCATION_NOTICE;
    truncated = true;
  }

  return {
    fileName: safeName,
    fileSize: buffer.length,
    characterCount: cleanedText.length,
    truncated,
    resumeText: cleanedText,
  };
}

module.exports = {
  MAX_FILE_SIZE_BYTES,
  MAX_RESUME_CHARS,
  SUPPORTED_EXTENSIONS,
  cleanResumeText,
  parseResumeBuffer,
};
