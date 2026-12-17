import axios from "axios";
import config from "../config/index.js";
import { User } from "../models/User.js";

/**
 * Push notifications through Expo's push service.
 *
 * The app registers an Expo push token per device (POST
 * /api/notifications/push-token) and this sends to every token a recipient
 * has. Expo relays to FCM (Android) and APNs (iOS), so the API never holds
 * Firebase or Apple credentials - those live in the Expo project.
 *
 * Push is a nudge, like SMS: the Notification row is the source of truth, and
 * a failed push never breaks the action that triggered it. Unlike SMS it is
 * free, so notify() sends one for every notification, not only opted-in ones.
 */

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const CHUNK = 100; // Expo's per-request limit
const TOKEN_RE = /^Expo(nent)?PushToken\[[^\]]+\]$/;

export function isExpoPushToken(token) {
  return typeof token === "string" && TOKEN_RE.test(token);
}

/**
 * Attach a device's token to this user, taking it off any other account first:
 * a token identifies the phone, and only whoever is signed in there now should
 * get its alerts.
 */
export async function registerPushToken(userId, token, platform) {
  await User.updateMany(
    { _id: { $ne: userId }, "pushTokens.token": token },
    { $pull: { pushTokens: { token } } }
  );
  // Refresh in place if this user already has it, else add it.
  const res = await User.updateOne(
    { _id: userId, "pushTokens.token": token },
    { $set: { "pushTokens.$.platform": platform, "pushTokens.$.updatedAt": new Date() } }
  );
  if (res.matchedCount === 0) {
    await User.updateOne(
      { _id: userId },
      { $push: { pushTokens: { token, platform, updatedAt: new Date() } } }
    );
  }
}

export async function unregisterPushToken(userId, token) {
  await User.updateOne({ _id: userId }, { $pull: { pushTokens: { token } } });
}

async function tokensFor(userIds) {
  const ids = [...new Set(userIds.filter(Boolean).map(String))];
  if (!ids.length) return [];
  const users = await User.find({ _id: { $in: ids } })
    .select("+pushTokens")
    .lean();
  return [
    ...new Set(
      users.flatMap((u) => (u.pushTokens || []).map((t) => t.token)).filter(isExpoPushToken)
    ),
  ];
}

/**
 * Send one message to every device of each recipient.
 * @param {Array} userIds recipients
 * @param {{ title: string, body?: string, data?: object }} message
 */
export async function sendPush(userIds, { title, body, data }) {
  if (!config.push.enabled) return;
  try {
    const tokens = await tokensFor(userIds);
    if (!tokens.length) return;

    const headers = { "Content-Type": "application/json", Accept: "application/json" };
    if (config.push.expoAccessToken)
      headers.Authorization = `Bearer ${config.push.expoAccessToken}`;

    const dead = [];
    for (let i = 0; i < tokens.length; i += CHUNK) {
      const batch = tokens.slice(i, i + CHUNK);
      const messages = batch.map((to) => ({
        to,
        title,
        body: body || undefined,
        data: data || {},
        sound: "default",
        priority: "high",
        // Must match the channel the app creates (src/services/push.ts)
        channelId: "default",
      }));
      const res = await axios.post(EXPO_PUSH_URL, messages, { headers, timeout: 10_000 });
      // One ticket per message, in order. A token the device no longer holds
      // (app uninstalled, data cleared) comes back as DeviceNotRegistered:
      // drop it so we stop sending to it.
      (res.data?.data || []).forEach((ticket, idx) => {
        if (ticket.status !== "error") return;
        if (ticket.details?.error === "DeviceNotRegistered") dead.push(batch[idx]);
        else console.warn("[push] ticket error:", ticket.message);
      });
    }

    if (dead.length) {
      await User.updateMany(
        { "pushTokens.token": { $in: dead } },
        { $pull: { pushTokens: { token: { $in: dead } } } }
      );
    }
  } catch (err) {
    console.warn("[push] send failed:", err.response?.data?.errors?.[0]?.message || err.message);
  }
}

export default { sendPush, registerPushToken, unregisterPushToken, isExpoPushToken };
