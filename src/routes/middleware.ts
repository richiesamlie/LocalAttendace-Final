import express from 'express';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { randomBytes } from 'crypto';
import * as svc from '../../services';
import db from '../../db';
import { isLoopbackAddress } from '../lib/updater';
import type { Session, ClassTeacher, Teacher } from '../types/db';
import type { RequestHandler } from 'express';

// Disable rate limiting in test environment unless explicitly opted in by rate-limit tests
const shouldSkipRateLimit = () =>
  process.env.NODE_ENV === 'test' && process.env.ENABLE_RATE_LIMIT_IN_TESTS !== 'true';

// Cookie security policy.
// - Default: secure cookies in production, plain cookies in dev/test.
// - Override with COOKIE_SECURE=true|false for deployments that run
//   production builds on plain HTTP (e.g., trusted LAN/internal use).
export const COOKIE_SECURE: boolean = (() => {
  const raw = process.env.COOKIE_SECURE?.trim().toLowerCase();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return process.env.NODE_ENV === 'production';
})();

// F-020: __Host- cookie prefix when secure cookies are enabled for
// additional subdomain bypass protection. The __Host- prefix requires:
//   - Name starts with __Host-
//   - Secure flag set
//   - Path=/
//   - No Domain attribute
// When secure cookies are disabled, we must use plain cookie names.
const USE_HOST_PREFIX = COOKIE_SECURE;

// F-004: short-lived access token cookie (default 1h). New login flow
// issues this alongside a refresh token.
export const ACCESS_COOKIE_NAME: string =
  USE_HOST_PREFIX ? '__Host-access_token' : 'access_token';

// F-004: long-lived refresh token cookie (default 7d). Opaque random
// value, looked up by sha256 hash server-side. Used only by
// POST /api/auth/refresh to mint a new access token.
export const REFRESH_COOKIE_NAME: string =
  USE_HOST_PREFIX ? '__Host-refresh_token' : 'refresh_token';

// F-020/F-004: legacy 7-day JWT cookie name. Kept for backwards compat
// with sessions created before the F-004 migration. Middleware accepts
// tokens from either this OR ACCESS_COOKIE_NAME. Once the existing 7d
// tokens naturally expire, only ACCESS_COOKIE_NAME will be in use.
export const AUTH_COOKIE_NAME: string =
  USE_HOST_PREFIX ? '__Host-auth_token' : 'auth_token';

// Login rate limiter - configured for ~40 teachers logging in during morning rush
// Allows 150 login attempts per 15 minutes (per IP) to handle simultaneous logins
// while still protecting against brute force attacks
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 150, // Increased from 5 to support ~40 concurrent teacher logins
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Please try again in 15 minutes.' },
  skipSuccessfulRequests: true, // Only count failed attempts for rate limiting
  skip: shouldSkipRateLimit,
});

// General POST/API request rate limiter
export const postLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 500, // Increased from 100 to support multiple concurrent users
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again later.' },
  skip: shouldSkipRateLimit,
});

// Read/GET request rate limiter (higher ceiling than write routes)
export const readLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 2000,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again later.' },
  skip: shouldSkipRateLimit,
});

// Invite-code redemption rate limiter (F-008).
// Stricter than postLimiter: invite codes are short (e.g. 12 chars from
// randomUUID) but still guessable. With 10 attempts per 15 min, an attacker
// can try at most ~960/day, which is too slow for practical enumeration.
export const inviteRedeemLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many invite redemption attempts. Please try again in 15 minutes.' },
  skip: shouldSkipRateLimit,
});

export const JWT_SECRET: string = (() => {
  const fromEnv = process.env.JWT_SECRET;
  if (fromEnv && fromEnv.length >= 32) return fromEnv;

  // Production MUST have a configured secret. Throw early.
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET environment variable must be set (>= 32 chars) in production');
  }

  // Test environment: use a stable secret so test runs are reproducible.
  // Generated once per process but constant within a run.
  if (process.env.NODE_ENV === 'test') {
    return 'test-jwt-secret-not-for-production-use-only-32c';
  }

  // Dev fallback: ephemeral random secret. No two restarts share a secret,
  // so any token from a previous dev session is invalidated on restart
  // (forces re-login). This prevents the F-005 risk of a hardcoded dev
  // secret shipping to prod via NODE_ENV misconfiguration.
  const ephemeral = randomBytes(32).toString('hex');
  console.warn(
    '[auth] JWT_SECRET not set. Generated ephemeral dev secret for this process only. ' +
    'Set JWT_SECRET in .env to keep sessions across restarts.',
  );
  return ephemeral;
})();

export interface JwtPayload {
  teacherId: string;
  username: string;
  sessionId?: string;
  schoolId?: string;
}

export type ClassRole = 'administrator' | 'owner' | 'teacher' | 'assistant';

declare module 'express-serve-static-core' {
  interface Request {
    teacherId: string;
    schoolId?: string;
    classRole?: ClassRole;
  }
}

const verifyRequestToken = (req: express.Request): JwtPayload | null => {
  // F-004: prefer the new access_token cookie; fall back to the legacy
  // auth_token cookie for sessions created before the F-004 migration.
  const token = req.cookies?.[ACCESS_COOKIE_NAME] || req.cookies?.[AUTH_COOKIE_NAME];
  if (!token) return null;
  try {
    return jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as JwtPayload;
  } catch {
    return null;
  }
};

export const getTeacherId = (req: express.Request): string | null => {
  const decoded = verifyRequestToken(req);
  return decoded ? decoded.teacherId : null;
};

// F-011: requireAdmin middleware — defense-in-depth for admin endpoints.
// MUST be chained AFTER requireAuth (which populates req.teacherId).
// Looks up the teacher record and verifies is_admin=1; returns 403
// otherwise. Replaces the per-handler `caller = await teacherService.
// getById(...)` pattern that was duplicated in 14 admin handlers.
//
// Performance: admin operations are infrequent (metrics, profiling,
// database backup) so the per-request teacher lookup is acceptable.
// For very high-traffic admin paths, consider caching by teacherId.
export const requireAdmin: RequestHandler = async (req, res, next) => {
  if (!req.teacherId) {
    const teacherId = getTeacherId(req);
    if (!teacherId) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    req.teacherId = teacherId;
  }
  try {
    const caller = await svc.teacherService.getById(req.teacherId) as
      | (Teacher & { is_admin?: number | boolean })
      | null;
    if (!caller || !caller.is_admin) {
      return res.status(403).json({ error: 'Administrator access required' });
    }
    // Expose the admin teacher record on the request for handlers
    // that want to log/audit who triggered the action.
    (req as express.Request & { adminTeacher?: Teacher }).adminTeacher = caller as Teacher;
    return next();
  } catch (error) {
    console.error('[admin] Failed to verify admin status:', error);
    return res.status(503).json({ error: 'Authentication service unavailable' });
  }
};

export const requireSystemAdmin: RequestHandler = async (req, res, next) => {
  try {
    const callerSchoolId = await resolveCallerSchoolId(req);
    if (callerSchoolId !== svc.DEFAULT_SCHOOL_ID) {
      return res.status(403).json({ error: 'System administrator access required' });
    }
    return next();
  } catch (error) {
    console.error('[admin] Failed to verify system admin school:', error);
    return res.status(503).json({ error: 'Authentication service unavailable' });
  }
};

export const requireLocalhost: RequestHandler = (req, res, next) => {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) {
    return res.status(403).json({ error: 'This action is only allowed from the host computer (localhost)' });
  }
  return next();
};

const SESSION_ACTIVITY_THROTTLE_MS = 60_000;
const SESSION_ACTIVITY_MAX_ENTRIES = 1000;
const sessionActivityLastUpdated = new Map<string, number>();

function pruneSessionActivityCache(now: number): void {
  if (sessionActivityLastUpdated.size <= SESSION_ACTIVITY_MAX_ENTRIES) return;
  for (const [sid, ts] of sessionActivityLastUpdated) {
    if (now - ts >= SESSION_ACTIVITY_THROTTLE_MS) {
      sessionActivityLastUpdated.delete(sid);
    }
  }
  while (sessionActivityLastUpdated.size > SESSION_ACTIVITY_MAX_ENTRIES) {
    const oldestKey = sessionActivityLastUpdated.keys().next().value;
    if (!oldestKey) break;
    sessionActivityLastUpdated.delete(oldestKey);
  }
}

async function verifyAndPopulateTeacher(req: express.Request, res: express.Response): Promise<string | null> {
  const decoded = verifyRequestToken(req);
  if (!decoded || !decoded.teacherId) {
    res.status(401).json({ error: 'Authentication required' });
    return null;
  }

  if (decoded.sessionId) {
    try {
      const session = await svc.sessionService.get(decoded.sessionId) as (Session & { is_revoked: number; expires_at: string }) | null | undefined;
      if (!session || session.is_revoked === 1 || new Date(session.expires_at) < new Date()) {
        sessionActivityLastUpdated.delete(decoded.sessionId);
        res.clearCookie(ACCESS_COOKIE_NAME);
        res.clearCookie(REFRESH_COOKIE_NAME);
        res.clearCookie(AUTH_COOKIE_NAME);
        res.status(401).json({ error: 'Session expired or revoked' });
        return null;
      }
      const now = Date.now();
      const lastUpdated = sessionActivityLastUpdated.get(decoded.sessionId) ?? 0;
      if (now - lastUpdated >= SESSION_ACTIVITY_THROTTLE_MS) {
        sessionActivityLastUpdated.set(decoded.sessionId, now);
        pruneSessionActivityCache(now);
        try { await svc.sessionService.updateActivity(decoded.sessionId); } catch (e) {
          console.warn('[auth] Failed to update session activity:', (e as Error).message);
        }
      }
    } catch (error) {
      if (error instanceof Error && !error.message.includes('jwt')) {
        res.status(503).json({ error: 'Authentication service unavailable' });
        return null;
      }
      res.clearCookie(ACCESS_COOKIE_NAME);
      res.clearCookie(REFRESH_COOKIE_NAME);
      res.clearCookie(AUTH_COOKIE_NAME);
      res.status(401).json({ error: 'Invalid or expired token' });
      return null;
    }
  }

  req.teacherId = decoded.teacherId;
  if (decoded.schoolId) {
    req.schoolId = decoded.schoolId;
  }
  return decoded.teacherId;
}

export async function resolveCallerSchoolId(req: express.Request): Promise<string> {
  if (req.schoolId) return req.schoolId;
  if (!req.teacherId) return svc.DEFAULT_SCHOOL_ID;
  const caller = await svc.teacherService.getById(req.teacherId);
  const schoolId = caller?.school_id || svc.DEFAULT_SCHOOL_ID;
  req.schoolId = schoolId;
  return schoolId;
}

async function isAdminAllowedForClass(req: express.Request, classId: string): Promise<boolean> {
  const callerSchoolId = await resolveCallerSchoolId(req);
  const cls = await svc.classService.getExistingById(classId);
  if (!cls) {
    return callerSchoolId === svc.DEFAULT_SCHOOL_ID;
  }
  return (cls.school_id || svc.DEFAULT_SCHOOL_ID) === callerSchoolId;
}

export const requireAuth: RequestHandler = async (req, res, next) => {
  const teacherId = await verifyAndPopulateTeacher(req, res);
  if (!teacherId) return;
  return next();
};

export const requireClassAccess = (paramName: string = 'classId'): RequestHandler => {
  return async (req, res, next) => {
    if (!req.teacherId) {
      const teacherId = await verifyAndPopulateTeacher(req, res);
      if (!teacherId) return;
    }
    const teacherId = req.teacherId;
    const classId = getRouteParam(req, paramName);

    if (!classId) {
      return res.status(400).json({ error: 'Class ID is required' });
    }

    const isGlobalAdmin = await svc.teacherService.getIsAdmin(teacherId);
    if (isGlobalAdmin) {
      if (!(await isAdminAllowedForClass(req, classId))) {
        return res.status(404).json({ error: 'Class not found or access denied' });
      }
      req.classRole = 'administrator';
      return next();
    }

    const access = await svc.classService.isClassTeacher(classId, teacherId) as ClassTeacher | null | undefined;
    if (!access) {
      return res.status(404).json({ error: 'Class not found or access denied' });
    }

    req.classRole = access.role as ClassRole;
    next();
  };
};

export const requireClassOwner = (paramName: string = 'classId'): RequestHandler => {
  return async (req, res, next) => {
    if (!req.teacherId) {
      const teacherId = await verifyAndPopulateTeacher(req, res);
      if (!teacherId) return;
    }
    const teacherId = req.teacherId;
    const classId = getRouteParam(req, paramName);

    if (!classId) {
      return res.status(400).json({ error: 'Class ID is required' });
    }

    const isGlobalAdmin = await svc.teacherService.getIsAdmin(teacherId);
    if (isGlobalAdmin) {
      if (!(await isAdminAllowedForClass(req, classId))) {
        return res.status(404).json({ error: 'Class not found or access denied' });
      }
      return next();
    }

    const access = await svc.classService.isClassTeacher(classId, teacherId) as ClassTeacher | null | undefined;
    if (!access || access.role !== 'owner') {
      return res.status(403).json({ error: 'Only the Homeroom Teacher can perform this action' });
    }

    next();
  };
};

export const ROLE_HIERARCHY: Record<string, number> = { administrator: 5, owner: 4, teacher: 2, assistant: 1 };

export function getRouteParam(req: express.Request, name: string): string {
  const value = req.params[name];
  return Array.isArray(value) ? value.join('/') : (value ?? '');
}

export const requireRole = (paramName: string = 'classId', minRole: string = 'teacher'): RequestHandler => {
  return async (req, res, next) => {
    if (!req.teacherId) {
      const teacherId = await verifyAndPopulateTeacher(req, res);
      if (!teacherId) return;
    }
    const teacherId = req.teacherId;
    const classId = getRouteParam(req, paramName);

    if (!classId) {
      return res.status(400).json({ error: 'Class ID is required' });
    }

    const isGlobalAdmin = await svc.teacherService.getIsAdmin(teacherId);
    if (isGlobalAdmin) {
      if (!(await isAdminAllowedForClass(req, classId))) {
        return res.status(404).json({ error: 'Class not found or access denied' });
      }
      req.classRole = 'administrator';
      return next();
    }

    const access = await svc.classService.isClassTeacher(classId, teacherId) as ClassTeacher | null | undefined;
    if (!access) {
      return res.status(404).json({ error: 'Class not found or access denied' });
    }

    const userLevel = ROLE_HIERARCHY[access.role] || 0;
    const requiredLevel = ROLE_HIERARCHY[minRole] || 0;

    if (userLevel < requiredLevel) {
      return res.status(403).json({ error: `Role '${minRole}' or higher required` });
    }

    req.classRole = access.role as ClassRole;
    next();
  };
};

export type WriteHandler = (req: express.Request, res: express.Response) => void;

export const withWriteQueue = (handler: WriteHandler): RequestHandler => {
  return async (req, res) => {
    try {
      await db.enqueueWrite(() => handler(req, res));
    } catch (_error) {
      if (!res.headersSent) {
        res.status(503).json({ error: 'Database write queue error' });
      }
    }
  };
};

/**
 * Result of verifying a Socket.IO handshake (cookie-based JWT auth).
 * Returned by `verifySocketAuth`.
 */
export interface SocketAuthContext {
  teacherId: string;
  sessionId?: string;
  schoolId?: string;
}

/**
 * Parse `auth_token` value out of a raw Cookie header.
 * No external dep — only handles the simple `name=value; name2=value2` format
 * used by browsers for httpOnly cookies. Decodes percent-encoded values.
 *
 * Accepts an optional `cookieName` (defaults to AUTH_COOKIE_NAME) so callers
 * can target the production __Host- prefix or the dev plain name.
 */
export function parseAuthTokenCookie(
  cookieHeader: string | undefined,
  cookieName: string = AUTH_COOKIE_NAME,
): string | null {
  if (!cookieHeader) return null;
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) continue;
    const name = pair.slice(0, eqIdx).trim();
    if (name !== cookieName) continue;
    const raw = pair.slice(eqIdx + 1).trim();
    if (!raw) return null;
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

/**
 * Verify a Socket.IO handshake using the same JWT cookie flow as HTTP.
 *
 * - Reads `auth_token` from the Cookie header on the upgrade request
 * - Verifies the JWT signature + expiry (HS256 pinned, see F-021)
 * - If the token carries a sessionId, verifies the session is not revoked
 *   and has not expired server-side (matches `requireAuth` semantics)
 *
 * Returns the authenticated teacher context, or null if the handshake
 * is invalid. Callers (e.g. `io.use(...)` middleware) should reject the
 * connection when this returns null.
 *
 * F-001: Socket.IO previously accepted any client without authentication.
 */
export async function verifySocketAuth(headers: { cookie?: string } | undefined): Promise<SocketAuthContext | null> {
  const token = parseAuthTokenCookie(headers?.cookie, ACCESS_COOKIE_NAME)
           || parseAuthTokenCookie(headers?.cookie, AUTH_COOKIE_NAME);
  if (!token) return null;

  let decoded: JwtPayload;
  try {
    decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as JwtPayload;
  } catch {
    return null;
  }
  if (!decoded.teacherId) return null;

  if (decoded.sessionId) {
    const session = await svc.sessionService.get(decoded.sessionId) as (Session & { is_revoked: number; expires_at: string }) | null | undefined;
    if (!session || session.is_revoked === 1 || new Date(session.expires_at) < new Date()) {
      return null;
    }
    try {
      await svc.sessionService.updateActivity(decoded.sessionId);
    } catch (e) {
      console.warn('[socket-auth] Failed to update session activity:', (e as Error).message);
    }
  }

  return { teacherId: decoded.teacherId, sessionId: decoded.sessionId, schoolId: decoded.schoolId };
}
