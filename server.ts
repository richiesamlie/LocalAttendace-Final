import './src/lib/ensure-env';
import express from "express";
import compression from "compression";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import { createServer as createHttpServer } from "http";
import { Server as SocketIOServer } from "socket.io";
import path from "path";
import fs from "fs";
import os from "os";
import crypto from "crypto";
import apiRoutes from "./routes";
import { errorHandler } from "./src/lib/errorHandler";
import { performanceMonitor } from "./src/middleware/performance";
import { verifySocketAuth } from "./src/routes/middleware";
import { classService, teacherService, sessionService, refreshTokenService, DEFAULT_SCHOOL_ID } from "./services";
import { checkpointWal, closeDatabase, openDatabase } from "./src/db/connection";
import { initSchema } from "./src/db/schema";
import { initStatements } from "./src/db/statements";
import { isLoopbackAddress } from "./src/lib/updater";
import { resolveAllowedOrigins, isSameHostNetworkOrigin } from "./src/lib/networkOrigins";

// Singleton Socket.io instance — exported so routes.ts can emit events
export let io: SocketIOServer;
let activeHttpServer: ReturnType<typeof createHttpServer> | null = null;
let isNetworkMode = false;

// Get allowed origins from environment or default to localhost (+ LAN IPv4s in --network mode)
const getAllowedOrigins = () =>
  resolveAllowedOrigins({
    allowedOriginsEnv: process.env.ALLOWED_ORIGINS,
    isNetworkMode,
    port: 3000,
  });

// Auto-detect and configure database
async function configureDatabase() {
  const DATABASE_URL = process.env.DATABASE_URL;
  const DB_TYPE = process.env.DB_TYPE;
  
  // If explicitly set to sqlite, use SQLite
  if (DB_TYPE === 'sqlite') {
    console.log('[db] Using SQLite (DB_TYPE=sqlite)');
    return;
  }
  
  // If DATABASE_URL is set, try PostgreSQL
  if (DATABASE_URL) {
    try {
      const { Pool } = await import('pg');
      const pool = new Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 2000 });
      await pool.query('SELECT 1');
      await pool.end();
      
      process.env.DB_TYPE = 'postgres';
      console.log('[db] PostgreSQL connected successfully - using PostgreSQL');
      
      // Auto-migrate from SQLite if PostgreSQL is empty
      try {
        const { autoMigrateIfNeeded } = await import('./src/db/auto-migrate');
        await autoMigrateIfNeeded();
      } catch (migrateErr) {
        console.warn('[db] Auto-migration check failed:', (migrateErr as Error).message);
        // Continue anyway — schema will be created by initSchema()
      }
      
      return;
    } catch (err) {
      console.warn('[db] PostgreSQL connection failed, falling back to SQLite:', (err as Error).message);
      process.env.DB_TYPE = 'sqlite';
      openDatabase();
      initSchema();
      initStatements();
      return;
    }
  }
  
  // Default to SQLite
  console.log('[db] Using SQLite (no DATABASE_URL set)');
}

async function startServer() {
  const args = process.argv.slice(2);
  const isNetwork = args.includes('--network');
  isNetworkMode = isNetwork;
  const HOST = isNetwork ? '0.0.0.0' : '127.0.0.1';
  
  // Configure database (auto-detect PostgreSQL)
  await configureDatabase();
  
  const app = express();
  const httpServer = createHttpServer(app);
  activeHttpServer = httpServer;
  const PORT = 3000;

  // Initialise Socket.io on the same HTTP server
  io = new SocketIOServer(httpServer, {
    cors: {
      origin: getAllowedOrigins(),
      credentials: true,
    },
    // F-018: custom allowRequest checker. Validates the Origin header
    // against getAllowedOrigins() at handshake time (HTTP CORS only
    // covers regular requests; websocket handshakes need their own
    // check). Combined with the io.use(verifySocketAuth) middleware
    // below, an attacker must present BOTH a valid origin AND a
    // valid JWT cookie or token to establish a connection.
    allowRequest: (req, callback) => {
      try {
        const origin = req.headers.origin;
        const allowed = getAllowedOrigins();
        // No Origin header (server-to-server) is allowed; same-origin
        // requests may omit the header depending on the browser.
        if (!origin || allowed.includes(origin) || isSameHostNetworkOrigin(origin, req.headers.host, { allowedOriginsEnv: process.env.ALLOWED_ORIGINS, isNetworkMode })) {
          return callback(null, true);
        }
        // Origin present but not in allow-list → reject
        return callback('Origin not allowed', false);
      } catch (err) {
        // Never crash the handshake on a config error; log and reject.
        console.error('[ws] allowRequest error:', err);
        return callback('Internal error', false);
      }
    },
    // Use path /ws to avoid conflicts with API routes
    path: '/ws/socket.io',
  });

  // F-001: Reject any Socket.IO handshake that lacks a valid auth_token cookie.
  // This mirrors the requireAuth middleware used by HTTP routes — same JWT
  // secret, same algorithm pinning (HS256), same server-side session check.
  io.use(async (socket, next) => {
    const auth = await verifySocketAuth(socket.handshake.headers);
    if (!auth) {
      const err = new Error('Authentication required');
      // @ts-expect-error attach data for client error surfacing (socket.io convention)
      err.data = { code: 'UNAUTHORIZED' };
      return next(err);
    }
    socket.data.teacherId = auth.teacherId;
    socket.data.sessionId = auth.sessionId;
    socket.data.schoolId = auth.schoolId;
    next();
  });

  // Class rooms — each classId is a separate Socket.io room.
  // On join_class, verify the authenticated teacher has access to the
  // requested class (global admin bypasses; otherwise must be a member
  // of class_teachers for that class). This prevents an authenticated
  // teacher from snooping another teacher's class updates.
  io.on('connection', (socket) => {
    socket.on('join_class', async (classId: string) => {
      const teacherId = socket.data.teacherId as string | undefined;
      if (!teacherId) {
        socket.emit('error', { message: 'Not authenticated' });
        return;
      }
      try {
        const isGlobalAdmin = await teacherService.getIsAdmin(teacherId);
        if (isGlobalAdmin) {
          const callerTeacher = await teacherService.getById(teacherId);
          const callerSchoolId = (socket.data.schoolId as string | undefined) || callerTeacher?.school_id || DEFAULT_SCHOOL_ID;
          const cls = await classService.getExistingById(classId);
          if (!cls || (cls.school_id || DEFAULT_SCHOOL_ID) !== callerSchoolId) {
            socket.emit('error', { message: `Access denied for class ${classId}` });
            return;
          }
        } else {
          const access = await classService.isClassTeacher(classId, teacherId);
          if (!access) {
            socket.emit('error', { message: `Access denied for class ${classId}` });
            return;
          }
        }
        socket.join(classId);
      } catch (e) {
        console.warn('[socket] join_class error:', (e as Error).message);
        socket.emit('error', { message: 'Failed to join class' });
      }
    });
    // Client leaves the room when switching to another class
    socket.on('leave_class', (classId: string) => {
      socket.leave(classId);
    });
  });

  // Security headers
  app.use(helmet({
    contentSecurityPolicy: process.env.NODE_ENV === 'production' ? {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"], // Tailwind requires unsafe-inline
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        fontSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameSrc: ["'none'"],
      },
    } : false, // Disabled in dev because Vite injects inline scripts
    crossOriginEmbedderPolicy: false,
  }));

  // Gzip compression for faster network transfer
  app.use(compression());

  // Performance monitoring and request logging
  app.use(performanceMonitor);

  // F-009: JSON body size limit. Default 100kb is enough for bulk
  // attendance marking and student lists (largest realistic payload is
  // ~30 student records = ~3kb). Override via JSON_BODY_LIMIT env var.
  // Without this limit, an attacker can DoS by sending huge bodies.
  app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || '100kb' }));
  app.use(cookieParser());

  // Loopback-only graceful shutdown hook for the Windows System Tray runner so SQLite WAL
  // flushes cleanly before updates or shutdown. Only mounted when launched by the tray runner.
  if (process.env.SERVER_SHUTDOWN_TOKEN) {
    app.post('/api/_internal/shutdown', (req, res) => {
      if (!isLoopbackAddress(req.socket?.remoteAddress)) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const expected = Buffer.from(process.env.SERVER_SHUTDOWN_TOKEN || '', 'utf8');
      const provided = Buffer.from(String(req.headers['x-tray-shutdown-token'] || ''), 'utf8');
      if (expected.length === 0 || provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      res.status(200).json({ ok: true });
      setImmediate(handleShutdown);
      return;
    });
  }

  // Use separated API routes
  app.use("/api", apiRoutes);

  // Global error handler (must be after routes)
  app.use(errorHandler);

  // Vite middleware for development (only when dist does not exist or explicitly non-production)
  const distExists = fs.existsSync(path.join(process.cwd(), 'dist', 'index.html'));
  const isProduction = process.env.NODE_ENV === "production" || distExists;

  if (!isProduction) {
    try {
      const { createServer: createViteServer } = await import("vite");
      const vite = await createViteServer({
        server: {
          middlewareMode: true,
          // In network mode, allow Vite to accept requests from LAN IPs
          host: isNetwork ? '0.0.0.0' : '127.0.0.1',
          allowedHosts: isNetwork ? true : undefined,
        },
        appType: "spa",
      });
      app.use(vite.middlewares);
    } catch (viteErr) {
      console.warn('[vite] Dev middleware unavailable, serving static dist:', (viteErr as Error).message);
      app.use(express.static('dist'));
      app.get('/{*splat}', (_req, res) => {
        res.sendFile(path.join(process.cwd(), 'dist', 'index.html'));
      });
    }
  } else {
    // Serve static files in production
    app.use(express.static('dist'));
    // SPA fallback: serve index.html for all non-API routes so client-side routing works
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(process.cwd(), 'dist', 'index.html'));
    });
  }

  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    console.error(`\n\x1b[31m[server] Fatal HTTP server error:\x1b[0m`, err.message);
    logServerError('HTTP SERVER ERROR', err);
    const exitTimer = setTimeout(() => process.exit(1), 500);
    exitTimer.unref();
    try {
      errorLogStream.end(() => {
        process.exit(1);
      });
    } catch {
      process.exit(1);
    }
  });

  httpServer.listen(PORT, HOST, () => {
    console.log(`\n========================================`);
    console.log(` Teacher Assistant Server Started`);
    console.log(`========================================`);
    if (isNetwork) {
      const interfaces = os.networkInterfaces();
      const ipList: string[] = [];
      for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name] || []) {
          if (iface.family === 'IPv4' && !iface.internal) {
            ipList.push(`http://${iface.address}:${PORT} (${name})`);
          }
        }
      }
      console.log(`\n 🌍 INTERNAL-SITE MODE ACTIVE`);
      console.log(` -> Local:   http://localhost:${PORT}`);
      if (ipList.length > 0) {
        console.log(` -> Network Interfaces:`);
        ipList.forEach(ip => console.log(`      - ${ip}`));
      } else {
        console.log(` -> Network: http://<YOUR_IP_ADDRESS>:${PORT}`);
      }
      console.log(`\n (You can also type 'ipconfig' in cmd to verify your IP)`);
    } else {
      console.log(`\n 🔒 LOCAL MODE ACTIVE`);
      console.log(` -> Local:   http://127.0.0.1:${PORT}`);
      console.log(`\n (Only this computer can access the app.)`);
      console.log(` (Run with 'npm run dev:network' to share on Wi-Fi)`);
    }
    console.log(`========================================\n`);

    // Periodic session & refresh token cleanup (every 1 hour)
    const cleanupInterval = setInterval(async () => {
      try {
        await sessionService.deleteExpired();
        await refreshTokenService.cleanup();
      } catch (err) {
        console.warn('[janitor] Expired session cleanup failed:', (err as Error).message);
      }
    }, 60 * 60 * 1000);
    cleanupInterval.unref();
  });
}

// F-017: open the error log as a write stream ONCE at module init.
// This replaces per-call fs.appendFileSync (which would block the
// event loop under an error storm) with buffered async writes.
// The stream is closed automatically on process exit by Node.js.
const errorLogPath = process.env.SERVER_ERROR_LOG || 'server-error.log';
const errorLogStream = fs.createWriteStream(errorLogPath, { flags: 'a' });
errorLogStream.on('error', (err) => {
  // Last-resort: if the stream itself errors, don't crash the process.
  console.error('[server-error.log] stream error:', err.message);
});

function logServerError(label: string, payload: unknown): void {
  const timestamp = new Date().toISOString();
  const entry = `[${timestamp}] ${label}\n${payload instanceof Error ? `${payload.message}\n${payload.stack ?? ''}` : String(payload)}\n\n`;
  errorLogStream.write(entry);
}

// Handle uncaught errors
process.on('uncaughtException', (err) => {
  const timestamp = new Date().toISOString();
  console.error(`\n\x1b[31m[${timestamp}] UNCAUGHT EXCEPTION:\x1b[0m`, err.message);
  // F-017: async write via stream (no longer blocks event loop)
  logServerError('UNCAUGHT EXCEPTION', err);
});

process.on('unhandledRejection', (reason) => {
  const timestamp = new Date().toISOString();
  console.error(`\n\x1b[31m[${timestamp}] UNHANDLED REJECTION:\x1b[0m`, reason);
  // F-017: async write via stream (no longer blocks event loop)
  logServerError('UNHANDLED REJECTION', reason);
});

let isShuttingDown = false;
const handleShutdown = () => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  const finalize = () => {
    try {
      checkpointWal();
      closeDatabase();
    } catch (_e) {
      void 0;
    }
    process.exit(0);
  };

  const forceExitTimer = setTimeout(finalize, 2000);
  forceExitTimer.unref();

  if (activeHttpServer && activeHttpServer.listening) {
    activeHttpServer.close(finalize);
  } else {
    finalize();
  }
};
process.on('SIGTERM', handleShutdown);
process.on('SIGINT', handleShutdown);

startServer();
