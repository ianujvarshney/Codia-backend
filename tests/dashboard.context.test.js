'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { createTestEnvAndKeys } = require('./helpers/test-env');
const { InMemoryPgPool } = require('./helpers/mock-pg');
const { createApp } = require('../app');
const { createManagedAiProviderService } = require('../services/ai/ai-provider.service');

test('Cloud Resume, Job Description (JD), Persona Setup & Pro Context Injection', async (t) => {
  const { config: baseConfig } = createTestEnvAndKeys();
  const config = {
    ...baseConfig,
    allowedOrigins: ['https://codia-website.vercel.app'],
    ai: {
      geminiApiKey: 'AIzaTestGeminiKey1234567890abcdef',
      anthropicApiKey: null,
      geminiModel: 'gemini-2.5-flash',
      claudeModel: 'claude-haiku-5-5',
      requestTimeoutMs: 5000,
    },
  };

  const pool = new InMemoryPgPool();
  const freeUser = 'aaaa1111-2222-4333-8444-aaaaaaaaaaaa';
  const proUser = 'bbbb1111-2222-4333-8444-bbbbbbbbbbbb';

  pool.entitlements.set(proUser, {
    user_id: proUser,
    plan_code: 'pro',
    status: 'active',
    ai_mode: 'managed',
    features: {
      byok_chat: true,
      screenshot_ocr: true,
      live_transcription: true,
      meeting_recap: true,
      resume_profile: true,
    },
    quota: { monthlyQuestions: 500, storageLimitBytes: 26214400 },
    effective_until: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    grace_until: null,
  });

  const stubAuthService = {
    async verifyAccessToken(token) {
      if (token === 'token-pro') return { userId: proUser, email: 'pro@example.com', role: 'authenticated' };
      if (token === 'token-free') return { userId: freeUser, email: 'free@example.com', role: 'authenticated' };
      throw new Error('Invalid JWT');
    },
    async upsertUserFromClaims(_db, claims) {
      return { id: claims.userId, email: claims.email };
    },
  };

  const capturedUpstreamSystemPrompts = [];
  const aiProviderService = createManagedAiProviderService(config, {
    fetch: async (_url, init) => {
      const payload = JSON.parse(init.body);
      const sysText = payload?.systemInstruction?.parts?.map((p) => p.text).join('\n') || '';
      capturedUpstreamSystemPrompts.push(sysText);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Tailored response.' }] } }],
          usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 20 },
        }),
      };
    },
  });

  const app = createApp({
    config,
    pool,
    services: {
      authService: stubAuthService,
      aiProviderService,
      rateLimits: { preAuthMax: 200 },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    },
  });

  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  await t.test('allows CORS PUT/PATCH/DELETE and enforces strict validation + bounds on context CRUD', async () => {
    const preflight = await fetch(`${baseUrl}/v1/dashboard/context`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://codia-website.vercel.app' },
    });
    assert.strictEqual(preflight.status, 204);
    assert.ok((preflight.headers.get('access-control-allow-methods') || '').includes('PUT'));

    const initialRes = await fetch(`${baseUrl}/v1/dashboard/context`, {
      headers: { Authorization: 'Bearer token-pro' },
    });
    assert.strictEqual(initialRes.status, 200);
    const initialBody = await initialRes.json();
    assert.strictEqual(initialBody.context.limits.unlimited, false);
    assert.strictEqual(initialBody.context.personaStyle, 'balanced');

    const badPersona = await fetch(`${baseUrl}/v1/dashboard/context`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-pro' },
      body: JSON.stringify({ personaStyle: 'pirate_mode' }),
    });
    assert.strictEqual(badPersona.status, 400);

    const tooLongResume = await fetch(`${baseUrl}/v1/dashboard/context`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-pro' },
      body: JSON.stringify({ resumeText: 'x'.repeat(25_000) }),
    });
    assert.strictEqual(tooLongResume.status, 400);
    assert.strictEqual((await tooLongResume.json()).error.code, 'CONTEXT_SIZE_EXCEEDED');
  });

  await t.test('injects Pro user saved Resume, JD & Persona into AI prompts and skips injection for Free or paused context', async () => {
    // Save rich cloud context for Pro user
    const savePro = await fetch(`${baseUrl}/v1/dashboard/context`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-pro' },
      body: JSON.stringify({
        targetRole: 'Staff Backend Engineer',
        companyName: 'Stripe',
        personaStyle: 'star_behavioral',
        customInstructions: 'Highlight distributed Postgres migrations.',
        resumeText: 'Led payment ledger migration handling 50k TPS.',
        jobDescription: 'Seeking deep Postgres and idempotency expertise.',
        isEnabled: true,
      }),
    });
    assert.strictEqual(savePro.status, 200);

    await fetch(`${baseUrl}/v1/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-pro' },
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        provider: 'gemini',
        prompt: 'Tell me about a time you handled idempotency.',
        includeResumeContext: true,
      }),
    });
    const proPrompt = capturedUpstreamSystemPrompts.at(-1);
    assert.ok(proPrompt.includes('CLOUD_PROFILE_AND_ROLE_CONTEXT'));
    assert.ok(proPrompt.includes('Staff Backend Engineer'));
    assert.ok(proPrompt.includes('Stripe'));
    assert.ok(proPrompt.includes('star_behavioral'));
    assert.ok(proPrompt.includes('50k TPS'));

    // Disable context -> next Pro call omits cloud profile block
    await fetch(`${baseUrl}/v1/dashboard/context`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-pro' },
      body: JSON.stringify({ isEnabled: false }),
    });
    await fetch(`${baseUrl}/v1/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-pro' },
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        provider: 'gemini',
        prompt: 'Explain B-trees.',
      }),
    });
    assert.ok(!capturedUpstreamSystemPrompts.at(-1).includes('CLOUD_PROFILE_AND_ROLE_CONTEXT'));

    // Free user can save draft on web, but includeResumeContext: true is blocked (403) and regular chat does NOT inject cloud context
    await fetch(`${baseUrl}/v1/dashboard/context`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-free' },
      body: JSON.stringify({
        resumeText: 'Free draft resume secret',
        isEnabled: true,
      }),
    });
    const freeChat = await fetch(`${baseUrl}/v1/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-free' },
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        provider: 'gemini',
        prompt: 'What is HTTP?',
      }),
    });
    assert.strictEqual(freeChat.status, 200);
    assert.ok(!capturedUpstreamSystemPrompts.at(-1).includes('Free draft resume secret'));

    // Save resumeFileName + binary PDF -> GET does not bloat with base64 -> download-resume streams exact PDF bytes
    const samplePdfBytes = Buffer.from('%PDF-1.4\n%codia-test-pdf', 'utf8');
    const withFile = await fetch(`${baseUrl}/v1/dashboard/context`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-pro' },
      body: JSON.stringify({
        resumeText: 'Anuj Kumar — Staff Engineer built distributed APIs.',
        resumeFileName: 'anuj_cv.pdf',
        resumeMimeType: 'application/pdf',
        resumeFileBase64: samplePdfBytes.toString('base64'),
      }),
    });
    assert.strictEqual(withFile.status, 200);
    const withFileBody = await withFile.json();
    assert.strictEqual(withFileBody.context.resumeFileName, 'anuj_cv.pdf');
    assert.strictEqual(withFileBody.context.hasDownloadableFile, true);
    assert.strictEqual(withFileBody.context.resumeFileBase64, undefined);

    const dlPdf = await fetch(`${baseUrl}/v1/dashboard/context/download-resume`, {
      headers: { Authorization: 'Bearer token-pro' },
    });
    assert.strictEqual(dlPdf.status, 200);
    assert.strictEqual(dlPdf.headers.get('content-type'), 'application/pdf');
    assert.match(dlPdf.headers.get('content-disposition') || '', /filename="anuj_cv\.pdf"/);
    const downloadedPdfBuf = Buffer.from(await dlPdf.arrayBuffer());
    assert.deepStrictEqual(downloadedPdfBuf, samplePdfBytes);

    const clearedResume = await fetch(`${baseUrl}/v1/dashboard/context`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-pro' },
      body: JSON.stringify({ resumeText: '' }),
    });
    assert.strictEqual(clearedResume.status, 200);
    assert.strictEqual((await clearedResume.json()).context.resumeFileName, null);

    // Manual text entry without binary PDF falls back to downloadable .txt
    await fetch(`${baseUrl}/v1/dashboard/context`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-pro' },
      body: JSON.stringify({
        resumeText: 'Manual pasted resume highlights',
        resumeFileName: 'Manual Entry',
      }),
    });
    const dlTxt = await fetch(`${baseUrl}/v1/dashboard/context/download-resume`, {
      headers: { Authorization: 'Bearer token-pro' },
    });
    assert.strictEqual(dlTxt.status, 200);
    assert.match(dlTxt.headers.get('content-type') || '', /text\/plain/);
    assert.strictEqual(await dlTxt.text(), 'Manual pasted resume highlights');

    // POST /v1/dashboard/context/extract-resume extracts text from uploaded TXT/PDF
    const txtExtract = await fetch(`${baseUrl}/v1/dashboard/context/extract-resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-pro' },
      body: JSON.stringify({
        fileName: 'anuj_resume.txt',
        mimeType: 'text/plain',
        dataBase64: Buffer.from('Anuj Kumar\nSenior Engineer with 6 years Node.js experience', 'utf8').toString('base64'),
      }),
    });
    assert.strictEqual(txtExtract.status, 200);
    const txtJson = await txtExtract.json();
    assert.strictEqual(txtJson.fileName, 'anuj_resume.txt');
    assert.ok(txtJson.resumeText.includes('Senior Engineer'));

    // Real minimal valid PDF extraction check (pdf-parse v2)
    const buildMinimalPdf = (textLine) => {
      const safe = textLine.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
      const streamBody = `BT /F1 12 Tf 72 720 Td (${safe}) Tj ET`;
      const objects = [
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
        '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /MediaBox [0 0 612 792] /Contents 5 0 R >> endobj\n',
        '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n',
        `5 0 obj << /Length ${Buffer.byteLength(streamBody, 'utf8')} >> stream\n${streamBody}\nendstream endobj\n`,
      ];
      let body = '%PDF-1.4\n';
      const offsets = [0];
      for (const obj of objects) {
        offsets.push(Buffer.byteLength(body, 'utf8'));
        body += obj;
      }
      const xrefOffset = Buffer.byteLength(body, 'utf8');
      let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
      for (let i = 1; i < offsets.length; i++) {
        xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
      }
      return Buffer.from(
        `${body}${xref}trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
        'utf8'
      );
    };
    const pdfExtract = await fetch(`${baseUrl}/v1/dashboard/context/extract-resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-pro' },
      body: JSON.stringify({
        fileName: 'anuj_real.pdf',
        mimeType: 'application/pdf',
        dataBase64: buildMinimalPdf('Anuj Kumar Staff Backend Engineer Nodejs PostgreSQL').toString('base64'),
      }),
    });
    assert.strictEqual(pdfExtract.status, 200);
    const pdfJson = await pdfExtract.json();
    assert.strictEqual(pdfJson.fileName, 'anuj_real.pdf');
    assert.ok(pdfJson.resumeText.includes('Anuj Kumar'));

    const badExt = await fetch(`${baseUrl}/v1/dashboard/context/extract-resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-pro' },
      body: JSON.stringify({
        fileName: 'malware.exe',
        mimeType: 'application/octet-stream',
        dataBase64: Buffer.from('hello world test content 12345', 'utf8').toString('base64'),
      }),
    });
    assert.strictEqual(badExt.status, 400);
    assert.strictEqual((await badExt.json()).error.code, 'UNSUPPORTED_FILE_TYPE');

    // Delete context resets cleanly
    const delRes = await fetch(`${baseUrl}/v1/dashboard/context`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token-pro' },
    });
    assert.strictEqual(delRes.status, 200);
    assert.strictEqual((await delRes.json()).context.resumeText, '');
  });
});
