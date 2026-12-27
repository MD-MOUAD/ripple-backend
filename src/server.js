import { Link, Post } from "./models/Social.js";
import { Conversation, Message } from "./models/Chat.js";
import { existsSync } from "node:fs";
import mongoose from "mongoose";
import { createApp } from "./app.js";
import User from "./models/User.js";

if (existsSync(".env")) process.loadEnvFile();
const {
  APP_ORIGIN,
  SESSION_SECRET,
  MONGODB_URI,
  PORT = 3000,
  NODE_ENV,
} = process.env;
if (
  !MONGODB_URI ||
  !APP_ORIGIN ||
  new URL(APP_ORIGIN).origin !== APP_ORIGIN ||
  !/^[a-f0-9]{96}$/i.test(SESSION_SECRET ?? "") ||
  (NODE_ENV === "production" && !APP_ORIGIN.startsWith("https://"))
) {
  throw new Error(
    "Check MongoDB URI, canonical app origin and 48-byte hex session secret",
  );
}
await mongoose.connect(MONGODB_URI);
await Promise.all([
  User.init(),
  Link.init(),
  Post.init(),
  Conversation.init(),
  Message.init(),
]);
// Assign stable handles without changing legacy user IDs.
for await (const u of User.find({ username: { $exists: false } }).cursor()) {
  let username;
  do {
    username = "user_" + crypto.randomUUID().replaceAll("-", "").slice(0, 16);
  } while (await User.exists({ username }));
  await User.updateOne(
    { _id: u._id, username: { $exists: false } },
    { username },
  );
}
const { server, io } = createApp(
  mongoose.connection,
  APP_ORIGIN,
  SESSION_SECRET,
);
server.listen(
  Number(PORT),
  process.env.RENDER === "true" || process.env.FLY_APP_NAME
    ? "0.0.0.0"
    : "127.0.0.1",
  () => console.log("Ripple API listening on port", PORT),
);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => {
    await io.close();
    await mongoose.disconnect();
  });
}
