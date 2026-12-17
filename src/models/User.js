import mongoose from "mongoose";

const { Schema } = mongoose;

const userSchema = new Schema(
  {
    name: { type: String, required: true },
    phone: { type: String, required: true, unique: true, index: true },
    pinHash: { type: String }, // hashed app PIN
    // Set on OTP verification; allows a PIN reset shortly after proving
    // phone ownership (so a stolen JWT alone can't change the PIN)
    pinResetAllowedUntil: { type: Date },
    avatar: { type: String },
    joinedDate: { type: Date, default: Date.now },

    // KYC - verified via Didit.me (see services/didit.service.js)
    kyc: {
      provider: { type: String }, // "didit" | "didit-sim"
      sessionId: { type: String, index: true }, // Didit session id
      firstName: { type: String }, // verified first name (used as display name)
      fullName: { type: String },
      dateOfBirth: { type: Date },
      documentNumber: { type: String }, // NRC / passport number
      documentType: { type: String },
      nrcNumber: { type: String }, // legacy manual-entry field
      photoUrl: { type: String }, // legacy manual-entry field
      decisionAt: { type: Date },
      // Set true for accounts created via app signup - these must complete KYC
      // before entering the app (hard gate). Users seeded/added directly (no
      // flag) keep full access and only get the soft verification nudge.
      // Deprecated: KYC is now just-in-time, so nothing reads this. Kept so
      // existing documents validate without a migration.
      onboardingRequired: { type: Boolean },
      status: {
        type: String,
        enum: ["incomplete", "pending", "verified", "rejected"],
        default: "incomplete",
      },
    },

    // Preferred payout/payment wallet (must be in account holder's name)
    preferredPayment: {
      method: {
        type: String,
        enum: [
          "MTN MoMo",
          "Airtel Money",
          "Zamtel Kwacha",
          "Bank Transfer",
          "Cash",
        ],
        default: "Airtel Money",
      },
      accountName: { type: String },
      accountNumber: { type: String }, // wallet number or bank account
    },

    // Chuma Plan (Google Play subscription via RevenueCat). Mirrors RevenueCat's
    // view of the "group" entitlement - written only by billing.service.js
    // from RevenueCat's own API, never from what the app reports.
    plan: {
      groupLimit: { type: Number, default: 0 }, // 0 = no active plan
      basePlanId: { type: String }, // "groups-1" | "groups-3" | "groups-5"
      productId: { type: String },
      store: { type: String }, // "PLAY_STORE"
      expiresAt: { type: Date },
      willRenew: { type: Boolean },
      // Set when the plan won't renew so reminders can say so.
      unsubscribedAt: { type: Date },
      syncedAt: { type: Date },
    },

    // Trust score is computed, but we cache the last value
    trustScore: { type: Number, default: 70 },

    // Expo push tokens for the devices this account is signed in on (see
    // push.service.js). One per device; a token moves to whichever account
    // registered it last, so a shared phone only gets the current user's
    // alerts. Hidden by default so it never rides along in /auth/me.
    pushTokens: {
      type: [
        {
          _id: false,
          token: { type: String, required: true },
          platform: { type: String }, // "android" | "ios"
          updatedAt: { type: Date, default: Date.now },
        },
      ],
      select: false,
    },
  },
  { timestamps: true }
);

// Finding (and evicting) a token's previous owner when it re-registers
userSchema.index({ "pushTokens.token": 1 }, { sparse: true });

export const User = mongoose.model("User", userSchema);
export default User;
