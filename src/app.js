import { social } from "./routes/social.js";
import { attachChat } from "./sockets/chat.js";
import express from "express";
import helmet from "helmet";
import session from "express-session";
import { MongoStore } from "connect-mongo";
import { createServer } from "node:http";
import { Server } from "socket.io";
import { fileURLToPath } from "node:url";
import { auth } from "./routes/auth.js";

export function createApp(db, origin, secret) {
  const secure = origin.startsWith("https://");
  const name = secure ? "__Host-backend" : "__backend-host";
  const app = express();
  const server = createServer(app);
  const io = new Server(server, {
    serveClient: false,
    transports: ["websocket"],
    maxHttpBufferSize: 16384,
    allowRequest: (req, done) => done(null, req.headers.origin === origin),
  });
  if (process.env.RENDER === "true" || process.env.FLY_APP_NAME)
    app.set("trust proxy", 1);
  else if (process.env.TRUST_LOOPBACK_PROXY === "true")
    app.set("trust proxy", "loopback");
  app.get("/healthz", (_req, res) =>
    res.sendStatus(db.readyState === 1 ? 200 : 503),
  );
  if (secure)
    app.use((req, res, next) => (req.secure ? next() : res.sendStatus(403)));
  const sessions = session({
    secret,
    name,
    resave: false,
    saveUninitialized: false,
    store: MongoStore.create({ client: db.getClient(), dbName: db.name }),
    cookie: { httpOnly: true, sameSite: "lax", secure, maxAge: 8 * 3600000 },
  });
  io.engine.use(sessions);
  // Cross-origin sockets have no access to the Vercel first-party cookie.
  // This single-instance service only retains each ticket until use or expiry.
  const tickets = new Map();
  io.use((socket, next) => {
    const req = socket.request;
    const { ticket, userId } = socket.handshake.auth || {};
    function authenticate() {
      const session = req.session;
      next(
        session?.uid &&
          (!userId || userId === session.uid) &&
          session.expiresAt > Date.now()
          ? undefined
          : new Error("Unauthorized"),
      );
    }
    if (ticket === undefined) return authenticate();
    const grant = tickets.get(ticket);
    if (!grant || grant.until <= Date.now())
      return next(new Error("Unauthorized"));
    tickets.delete(ticket);
    req.sessionStore.get(grant.sid, (err, value) => {
      if (err || !value) return next(new Error("Unauthorized"));
      req.sessionID = grant.sid;
      req.session = value;
      authenticate();
    });
  });
  io.on("connection", (socket) => {
    const { sessionID, session } = socket.request;
    socket.join(sessionID);
    attachChat(io, socket);
    const timer = setTimeout(
      () => socket.disconnect(true),
      Math.max(0, session.expiresAt - Date.now()),
    );
    socket.once("disconnect", () => clearTimeout(timer));
  });

  app.use(
    helmet(
      secure
        ? {}
        : { strictTransportSecurity: false, contentSecurityPolicy: false },
    ),
  );
  app.use(
    "/api",
    (req, res, next) => {
      res.set("Cache-Control", "no-store");
      if (
        req.method !== "GET" &&
        (req.get("origin") !== origin || !req.is("application/json"))
      ) {
        return res
          .status(403)
          .json({ error: "Request rejected. Check the site address." });
      }
      next();
    },
    sessions,
  );
  app.use(
    "/api/auth",
    express.json({ limit: "4kb" }),
    auth(db, name, (id) => io.in(id).disconnectSockets(true)),
  );
  app.post("/api/auth/socket-ticket", (req, res) => {
    if (!req.session.uid || !(req.session.expiresAt > Date.now()))
      return res.sendStatus(401);
    if (tickets.size >= 5000) return res.sendStatus(429);
    const ticket = crypto.randomUUID();
    tickets.set(ticket, { sid: req.sessionID, until: Date.now() + 30000 });
    setTimeout(() => tickets.delete(ticket), 30000).unref();
    res.json({ ticket });
  });
  app.use("/api/social", social(io));
  app.use("/api", (req, res) => res.sendStatus(404));
  const dist = fileURLToPath(new URL("../../frontend/dist/", import.meta.url));
  app.use(express.static(dist));
  app.get(["/home", "/login"], (req, res) => res.sendFile(dist + "index.html"));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status === 400 || err.status === 413 ? err.status : 500;
    if (status === 500) console.error("Request failed", err.name);
    res.status(status).json({
      error: status === 500 ? "Service unavailable." : "Invalid request.",
    });
  });
  return { server, io };
}
