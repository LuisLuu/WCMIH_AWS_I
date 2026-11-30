import express from 'express';
import authRouter from './src/api/routes/auth.js';
import actionsRouter from './src/api/routes/actions.js';
import streamRouter from './src/api/routes/stream.js';
import cors from 'cors';
import verifyToken from './src/api/middlewares/auth.js';
import dotenv from 'dotenv';
import wcm30Router from "./src/api/routes/wcm30.js";
import keyRingRouter from "./src/api/routes/keyRing.js";
import vaultRouter from "./src/api/routes/vault.js";
dotenv.config();

const app = express();
const PORT = Number(process.env.PORT || 3001);
const CLIENT_URL = process.env.CLIENT_URL;

if (!CLIENT_URL || !process.env.JWT_SECRET) {
  throw new Error("Missing CLIENT_URL or JWT_SECRET");
}

// Cho phép React frontend truy cập qua trình duyệt

const allowedOrigins = [
  process.env.CLIENT_URL,
  "http://localhost:5173",
  "http://localhost:5174"
].filter(Boolean);

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error("CORS_NOT_ALLOWED"));
    }
  },
  methods: ["GET", "POST", "PUT", "DELETE"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));

// Xử lý yêu cầu từ Origin không được phép
app.use((err, req, res, next) => {
  if (err.message === "CORS_NOT_ALLOWED") {
    return res.status(403).json({
      error: "Origin not allowed"
    });
  }

  next(err);
});

app.use(express.json({ limit: "100kb" }));

// WCM-30: authenticated local mock execution
app.use("/api/wcm30", verifyToken, wcm30Router);

// WCM-43: Auth & 1-Click Demo Login API
app.use("/api/auth", authRouter);

// Kiểm tra server
app.get("/api/health", (req, res) => {
  res.json({
    status: "OK",
    message: "Project V API is running"
  });
});

// API được bảo vệ bằng JWT
app.get("/api/protected", verifyToken, (req, res) => {
  res.json({
    message: "Authorized",
    userId: req.user.sub
  });
});

app.use('/api/chat/actions', verifyToken, actionsRouter);
app.use('/api/chat/actions', actionsRouter);

// WCM-31: JWT-protected SSE streaming and cancellation
app.use('/api/chat', verifyToken, streamRouter);
// WCM-29: Key Ring API
app.use("/api/keys", keyRingRouter);
// WCM-45: Live Knowledge Vault Ingestion Pipeline
app.use("/api/vault", verifyToken, vaultRouter);

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
