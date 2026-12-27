import express, { type NextFunction, type Request, type Response } from 'express';
import dotenv from 'dotenv';
import { parseWordProblemLayerA } from './layer_a';
import { parseWordProblemLayerB } from './layer_b';

dotenv.config();

export const app = express();
app.disable('x-powered-by');
// A word problem is short; cap bodies so the endpoint can't be used to
// push large payloads (or huge LLM prompts) through the owner's API key.
app.use(express.json({ limit: '16kb' }));

const MAX_QUESTION_LENGTH = 2000;

// CORS: local dev origins only, plus any explicitly configured deployment
// origins (comma-separated ALLOWED_ORIGINS). Previously '*', which let any
// website call this API from a visitor's browser and spend the Gemini quota.
const configuredOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
const localOrigin = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

app.use((req: Request, res: Response, next: NextFunction) => {
  res.header('X-Content-Type-Options', 'nosniff');
  res.header('Referrer-Policy', 'no-referrer');
  const origin = req.header('Origin');
  if (origin && (localOrigin.test(origin) || configuredOrigins.includes(origin))) {
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Vary', 'Origin');
    res.header('Access-Control-Allow-Headers', 'Content-Type');
    res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
});

// Minimal per-IP rate limit (no extra dependency). The LLM path costs quota
// per call, so it gets the tighter budget. In-memory only: fine for a single
// instance; put a real limiter / auth in front before public deployment.
const WINDOW_MS = 60_000;
const hits = new Map<string, { count: number; resetAt: number }>();

function rateLimit(maxPerWindow: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const key = `${maxPerWindow}:${req.ip || 'unknown'}`;
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + WINDOW_MS });
      next();
      return;
    }
    entry.count += 1;
    if (entry.count > maxPerWindow) {
      res.status(429).json({ success: false, error: 'Too many requests. Try again in a minute.' });
      return;
    }
    next();
  };
}

app.get('/api/health', rateLimit(60), (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    layerB_available: Boolean(process.env.GEMINI_API_KEY),
  });
});

/**
 * POST /api/solve
 * Body: { question: string, useLLM?: boolean }
 *
 * Runs Layer B if useLLM is true and API key is present; otherwise falls back to Layer A.
 * The LLM only parses the problem into structured parameters and query.
 * All math calculations are executed by the local engine (Rule 1).
 */
app.post('/api/solve', rateLimit(30), async (req: Request, res: Response) => {
  const { question, useLLM } = (req.body ?? {}) as { question?: unknown; useLLM?: unknown };
  if (!question || typeof question !== 'string' || question.length > MAX_QUESTION_LENGTH) {
    res.status(400).json({
      success: false,
      error: `Missing or invalid "question" in request body (max ${MAX_QUESTION_LENGTH} characters).`,
    });
    return;
  }

  if (useLLM === true) {
    const result = await parseWordProblemLayerB(question, process.env.GEMINI_API_KEY);
    res.json(result);
  } else {
    const result = parseWordProblemLayerA(question);
    res.json(result);
  }
});

export function startServer(port = process.env.PORT || 3001) {
  // Local helper by default: don't expose the unauthenticated, quota-spending
  // API to the LAN/internet unless HOST is set deliberately.
  const host = process.env.HOST || '127.0.0.1';
  return app.listen(Number(port), host, () => {
    console.log(`Distribution Solver API server running on ${host}:${port}`);
  });
}
