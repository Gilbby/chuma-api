import express from "express";
import mongoose from "mongoose";
import { Penalty } from "../models/Penalty.js";
import { Group } from "../models/Group.js";
import { Transaction } from "../models/Transaction.js";
import { Notification } from "../models/Notification.js";
import { Loan } from "../models/Loan.js";
import { asyncHandler } from "../middleware/error.js";
import { requireAuth } from "../middleware/auth.js";
import {
  requireGroupMember,
  requireGroupAdmin,
  isGroupAdmin,
  ADMIN_ROLES,
} from "../middleware/groupAuth.js";
import { paymentLimiter } from "../middleware/rateLimits.js";
import { generateReceiptId } from "../utils/helpers.js";
import {
  computePenaltyAmount,
  getRepaymentRate,
  getDefaults,
  getDefaultRate,
  getLoansIssuedThisQuarter,
  getMemberConsistency,
  getSavingsGrowth,
  isProjectFundGroup,
} from "../services/logic.service.js";
import {
  initiateDeposit,
  resendTransfers,
  providerFromPhone,
} from "../services/pawapay.service.js";
import { issuePenalty } from "../services/penalty.service.js";
import { raiseCashReceipt } from "../services/cashReceipt.service.js";
import {
  registerPushToken,
  unregisterPushToken,
  isExpoPushToken,
} from "../services/push.service.js";
import { confirmManualPayout } from "../services/manualPayout.service.js";
import {
  rejectIfMobileMoneyHeld,
  isMobileMoneyOnHold,
} from "../utils/paymentHold.js";
import {
  settleCompletedTransaction,
  handleFailedTransaction,
} from "../services/settlement.service.js";
import { priceContribution, pricePayout } from "../services/pricing.service.js";
import { buildStatement, withDescriptions } from "../services/statement.service.js";
import { config } from "../config/index.js";

const router = express.Router();

/**
 * Reconstruct a per-group savings trend from real contribution transactions.
 * Returns the trailing `months` calendar months as a cumulative running total
 * of contributions, matching the frontend chart shape: [{ label, value }].
 * `value` is the raw kwacha cumulative savings for that month (the chart
 * scales itself). New/no-history groups yield a flat zero series of the right
 * length with correct trailing month labels - never mock data.
 */
async function buildSavingsTrend(groupId, months = 6) {
  const txns = await Transaction.find({ groupId, type: "contribution" })
    .sort({ date: 1 })
    .lean();

  const now = new Date();
  // Trailing `months` buckets ending at the current calendar month.
  const buckets = [];
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    buckets.push({
      year: d.getFullYear(),
      month: d.getMonth(),
      label: d.toLocaleString("en-US", { month: "short" }),
      value: 0,
    });
  }

  const windowStart = new Date(buckets[0].year, buckets[0].month, 1);

  // Contributions before the window seed the opening cumulative total so the
  // first visible month reflects true accumulated savings, not just its own.
  let cumulative = 0;
  const monthlyTotals = new Map(); // "year-month" -> contributions in that month
  for (const t of txns) {
    const td = new Date(t.date);
    const amt = Math.abs(t.amount || 0); // contributions are inflows
    if (td < windowStart) {
      cumulative += amt;
    } else {
      const key = `${td.getFullYear()}-${td.getMonth()}`;
      monthlyTotals.set(key, (monthlyTotals.get(key) || 0) + amt);
    }
  }

  // Running cumulative across the displayed window.
  for (const b of buckets) {
    cumulative += monthlyTotals.get(`${b.year}-${b.month}`) || 0;
    b.value = cumulative;
  }

  return buckets.map((b) => ({ label: b.label, value: b.value }));
}

// ─── PENALTIES ──────────────────────────────────────────────────────────────

/** GET /api/penalties?mine=true|groupId=... (auth)
 *  Group-scoped requires membership; otherwise only the caller's own. */
router.get(
  "/penalties",
  requireAuth,
  asyncHandler(async (req, res) => {
    const filter = {};
    if (req.query.groupId) {
      const g = await Group.findById(String(req.query.groupId))
        .select("members.userId members.status")
        .lean();
      const isMember = g?.members.some(
        (m) => String(m.userId) === String(req.userId) && m.status === "active"
      );
      if (!isMember)
        return res.status(403).json({ error: "Not a member of this group" });
      filter.groupId = req.query.groupId;
      if (req.query.mine === "true") filter.memberId = req.userId;
    } else {
      filter.memberId = req.userId;
    }
    const penalties = await Penalty.find(filter).sort({ createdAt: -1 }).lean();
    res.json({ penalties });
  })
);

/**
 * POST /api/penalties  (auth, admin) - manually record a violation.
 * For offenses the system can't detect from data (missed meetings,
 * misconduct, …). Creates the penalty + member notification via the same
 * issuePenalty path as automatic detection. Never deduped (no dueContext).
 * Body: { groupId, memberId, violationType, reason, amount }
 */
router.post(
  "/penalties",
  requireAuth,
  requireGroupAdmin("groupId"),
  asyncHandler(async (req, res) => {
    const group = req.group;
    const { memberId, violationType, reason } = req.body;

    // Project-fund groups have no obligations to breach: nothing is due, so
    // nothing can be late, missed or fined.
    if (isProjectFundGroup(group))
      return res
        .status(400)
        .json({ error: "This group type does not use penalties" });

    const validTypes = Penalty.schema.path("violationType").enumValues;
    if (!validTypes.includes(violationType))
      return res.status(400).json({ error: "Invalid violation type" });

    const member = group.members.find(
      (m) => String(m.userId) === String(memberId) && m.status === "active"
    );
    if (!member)
      return res.status(404).json({ error: "Member not found in this group" });

    const amount = Math.round(Number(req.body.amount));
    if (!Number.isFinite(amount) || amount <= 0)
      return res.status(400).json({ error: "Amount must be greater than zero" });

    const trimmedReason = String(reason || "").trim();
    if (!trimmedReason)
      return res.status(400).json({ error: "Reason is required" });

    const penalty = await issuePenalty({
      group,
      member,
      violationType,
      reason: trimmedReason,
      amount,
      issuedBy: req.user,
    });

    res.status(201).json({ penalty });
  })
);

/**
 * POST /api/penalties/detect/:groupId  (auth, admin)
 * Runs violation detection for a group and creates penalty entries +
 * notifications. In production this is also run by a scheduled job.
 * Body: { overdueMemberIds?, missedMeetingMemberIds?, lateRepaymentLoanIds?,
 *         daysLate? }
 */
router.post(
  "/penalties/detect/:groupId",
  requireAuth,
  requireGroupAdmin("groupId"),
  asyncHandler(async (req, res) => {
    const group = req.group;
    const c = group.constitution;
    if (!c) return res.json({ created: [] });
    // Nothing to detect: no schedule to be late against, no loans to default on.
    if (isProjectFundGroup(group)) return res.json({ created: [] });

    const daysLate = req.body.daysLate || 1;
    const created = [];

    const make = async (member, type, reason, amount) => {
      const p = await issuePenalty({
        group,
        member,
        violationType: type,
        reason,
        amount,
      });
      if (p) created.push(p);
    };

    // Late contribution
    if (c.penaltyRules?.lateContribution?.enabled) {
      for (const id of req.body.overdueMemberIds || []) {
        const m = group.members.find((x) => String(x.userId) === String(id));
        if (!m) continue;
        const amt = computePenaltyAmount(
          c.penaltyRules.lateContribution,
          group.contributionAmount,
          daysLate
        );
        await make(m, "lateContribution", "Late contribution", amt);
      }
    }
    // Missing meeting
    if (c.penaltyRules?.missingMeeting?.enabled) {
      for (const id of req.body.missedMeetingMemberIds || []) {
        const m = group.members.find((x) => String(x.userId) === String(id));
        if (!m) continue;
        const amt = computePenaltyAmount(c.penaltyRules.missingMeeting, 0, daysLate);
        await make(m, "missingMeeting", "Missing meeting", amt);
      }
    }
    // Late repayment
    if (c.penaltyRules?.lateRepayment?.enabled) {
      for (const loanId of req.body.lateRepaymentLoanIds || []) {
        const loan = await Loan.findById(loanId);
        if (!loan) continue;
        const m = group.members.find(
          (x) => String(x.userId) === String(loan.memberId)
        );
        if (!m) continue;
        const amt = computePenaltyAmount(
          c.penaltyRules.lateRepayment,
          loan.outstanding,
          daysLate
        );
        await make(m, "lateRepayment", "Late loan repayment", amt);
      }
    }

    res.json({ created });
  })
);

/**
 * POST /api/penalties/:id/pay  (auth) - pay a penalty.
 * Collects via PawaPay; routes funds per the group constitution.
 */
router.post(
  "/penalties/:id/pay",
  requireAuth,
  paymentLimiter,
  asyncHandler(async (req, res) => {
    const penalty = await Penalty.findById(req.params.id);
    if (!penalty) return res.status(404).json({ error: "Penalty not found" });
    if (penalty.status === "paid")
      return res.status(400).json({ error: "Already paid" });

    // Only the penalised member (or a group admin recording it) can pay
    if (String(penalty.memberId) !== String(req.userId)) {
      const g = await Group.findById(penalty.groupId).lean();
      if (!g || !isGroupAdmin(g, req.userId))
        return res.status(403).json({ error: "Not your penalty" });
    }

    const phone = req.body.payerPhone || req.user.phone;
    const isCash = req.body.paymentMethod === "Cash";
    // Mobile money is on hold for member money - penalties are paid in cash.
    const held = rejectIfMobileMoneyHeld(req.body.paymentMethod);
    if (held) return res.status(held.status).json(held.body);

    // Validate the full transaction against the model BEFORE initiating the
    // deposit - PawaPay must never move money for a request we would reject.
    const txn = new Transaction({
      groupId: penalty.groupId,
      groupName: penalty.groupName,
      memberId: req.userId,
      memberName: req.user.name,
      type: "penalty",
      amount: -penalty.amount,
      paymentMethod: req.body.paymentMethod,
      status: "pending",
      note: `Penalty: ${penalty.reason}`,
      receiptId: generateReceiptId("CHM"),
      meta: { penaltyId: penalty._id },
    });
    await txn.validate(); // ValidationError → 400 via the error middleware

    // Cash: the penalty stays unpaid until an admin confirms the money reached
    // them, exactly as a cash contribution does.
    if (isCash) {
      const group = await Group.findById(penalty.groupId).lean();
      if (!group) return res.status(404).json({ error: "Group not found" });
      await txn.save();
      const approval = await raiseCashReceipt({
        group,
        txn,
        payerName: req.user.name,
      });
      return res.json({
        message: "Recorded. Awaiting an admin's confirmation of the cash",
        penalty,
        transaction: txn,
        approval,
      });
    }

    const deposit = await initiateDeposit({
      amount: penalty.amount,
      phone,
      provider: providerFromPhone(phone),
      statementDescription: "Chuma penalty",
    });
    if (deposit.status === "REJECTED")
      return res.status(402).json({ error: "Payment rejected" });

    // Penalty is only marked paid (and funds routed) by the settlement
    // service once the payment reaches COMPLETED - inline below for simulated.
    txn.pawapay = { depositId: deposit.id, status: deposit.status };
    if (deposit.simulated) txn.status = "completed";
    await txn.save();

    if (txn.status === "completed") {
      await settleCompletedTransaction(txn);
      const paid = await Penalty.findById(penalty._id);
      return res.json({ message: "Penalty paid", penalty: paid });
    }

    res.json({
      message: "Penalty payment processing. Confirm on your phone",
      penalty,
      transaction: txn,
    });
  })
);

/**
 * POST /api/penalties/pay  (auth) - pay SEVERAL penalties in ONE deposit.
 *
 * The member picks penalties on the payment screen and pays the total once, so
 * they get a single PawaPay prompt and are charged a single transaction fee.
 * Settlement marks every penalty paid and routes each per its own
 * fundsDestination - see the "penalty" branch of settlement.service.js.
 *
 * All penalties must belong to the SAME group: one deposit produces one
 * transaction, and a transaction belongs to one group.
 */
router.post(
  "/penalties/pay",
  requireAuth,
  paymentLimiter,
  asyncHandler(async (req, res) => {
    const ids = Array.isArray(req.body.penaltyIds) ? req.body.penaltyIds : [];
    if (!ids.length)
      return res.status(400).json({ error: "penaltyIds must be a non-empty array" });
    // Bound the batch: the deposit, the notification and the settlement loop all
    // scale with this, and no member legitimately owes hundreds at once.
    if (ids.length > 20)
      return res.status(400).json({ error: "Cannot pay more than 20 penalties at once" });

    const penalties = await Penalty.find({ _id: { $in: ids } });
    if (penalties.length !== ids.length)
      return res.status(404).json({ error: "One or more penalties not found" });
    if (penalties.some((p) => p.status === "paid"))
      return res.status(400).json({ error: "One or more penalties are already paid" });

    const groupIds = [...new Set(penalties.map((p) => String(p.groupId)))];
    if (groupIds.length > 1)
      return res
        .status(400)
        .json({ error: "All penalties must belong to the same group" });

    // Only the penalised member (or a group admin recording it) can pay. Checked
    // per penalty: a batch must never smuggle in someone else's debt.
    const notMine = penalties.filter((p) => String(p.memberId) !== String(req.userId));
    if (notMine.length) {
      const g = await Group.findById(groupIds[0]).lean();
      if (!g || !isGroupAdmin(g, req.userId))
        return res.status(403).json({ error: "Not your penalty" });
    }

    const total = penalties.reduce((sum, p) => sum + p.amount, 0);
    if (!(total > 0))
      return res.status(400).json({ error: "Nothing to pay" });

    const phone = req.body.payerPhone || req.user.phone;
    const first = penalties[0];
    const isCash = req.body.paymentMethod === "Cash";
    // Mobile money is on hold for member money - penalties are paid in cash.
    const held = rejectIfMobileMoneyHeld(req.body.paymentMethod);
    if (held) return res.status(held.status).json(held.body);

    // Validate the full transaction against the model BEFORE initiating the
    // deposit - PawaPay must never move money for a request we would reject.
    const txn = new Transaction({
      groupId: first.groupId,
      groupName: first.groupName,
      memberId: req.userId,
      memberName: req.user.name,
      type: "penalty",
      amount: -total,
      paymentMethod: req.body.paymentMethod,
      status: "pending",
      note:
        penalties.length === 1
          ? `Penalty: ${first.reason}`
          : `${penalties.length} penalties`,
      receiptId: generateReceiptId("CHM"),
      meta: { penaltyIds: penalties.map((p) => p._id) },
    });
    await txn.validate(); // ValidationError → 400 via the error middleware

    // Cash: nothing is marked paid until an admin confirms the money reached
    // them - one receipt for the whole batch, like the unified checkout.
    if (isCash) {
      const group = await Group.findById(first.groupId).lean();
      if (!group) return res.status(404).json({ error: "Group not found" });
      await txn.save();
      const approval = await raiseCashReceipt({
        group,
        txn,
        payerName: req.user.name,
      });
      return res.json({
        message: "Recorded. Awaiting an admin's confirmation of the cash",
        transaction: txn,
        approval,
      });
    }

    const deposit = await initiateDeposit({
      amount: total,
      phone,
      provider: providerFromPhone(phone),
      statementDescription: "Chuma penalty",
    });
    if (deposit.status === "REJECTED")
      return res.status(402).json({ error: "Payment rejected" });

    // Penalties are only marked paid (and funds routed) by the settlement
    // service once the payment reaches COMPLETED - inline below for simulated.
    txn.pawapay = { depositId: deposit.id, status: deposit.status };
    if (deposit.simulated) txn.status = "completed";
    await txn.save();

    if (txn.status === "completed") {
      await settleCompletedTransaction(txn);
      const paid = await Penalty.find({ _id: { $in: ids } }).lean();
      return res.json({ message: "Penalties paid", penalties: paid, transaction: txn });
    }

    res.json({
      message: "Penalty payment processing. Confirm on your phone",
      penalties,
      transaction: txn,
    });
  })
);

// ─── NOTIFICATIONS ──────────────────────────────────────────────────────────

/** GET /api/notifications (auth) */
router.get(
  "/notifications",
  requireAuth,
  asyncHandler(async (req, res) => {
    const items = await Notification.find({ userId: req.userId })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    res.json({ notifications: items });
  })
);

/** PATCH /api/notifications/:id/read (auth) */
router.patch(
  "/notifications/:id/read",
  requireAuth,
  asyncHandler(async (req, res) => {
    await Notification.findOneAndUpdate(
      { _id: req.params.id, userId: req.userId },
      { read: true }
    );
    res.json({ message: "Marked read" });
  })
);

/** PATCH /api/notifications/read-all (auth) */
router.patch(
  "/notifications/read-all",
  requireAuth,
  asyncHandler(async (req, res) => {
    await Notification.updateMany(
      { userId: req.userId, read: false },
      { read: true }
    );
    res.json({ message: "All marked read" });
  })
);

/**
 * POST /api/notifications/push-token (auth) { token, platform }
 * Registers this device for push. Called by the app on every launch, so it
 * also refreshes a token the OS has rotated.
 */
router.post(
  "/notifications/push-token",
  requireAuth,
  asyncHandler(async (req, res) => {
    const { token, platform } = req.body || {};
    if (!isExpoPushToken(token))
      return res.status(400).json({ error: "A valid Expo push token is required" });
    const os = ["android", "ios"].includes(platform) ? platform : undefined;
    await registerPushToken(req.userId, token, os);
    res.json({ message: "Push token registered" });
  })
);

/**
 * DELETE /api/notifications/push-token (auth) { token }
 * Sign-out: this device stops getting this account's alerts.
 */
router.delete(
  "/notifications/push-token",
  requireAuth,
  asyncHandler(async (req, res) => {
    const { token } = req.body || {};
    if (typeof token !== "string" || !token)
      return res.status(400).json({ error: "token is required" });
    await unregisterPushToken(req.userId, token);
    res.json({ message: "Push token removed" });
  })
);

// ─── TRANSACTIONS ───────────────────────────────────────────────────────────

/** GET /api/transactions?groupId=&type=&range= (auth) */
router.get(
  "/transactions",
  requireAuth,
  asyncHandler(async (req, res) => {
    const filter = { memberId: req.userId };
    if (req.query.groupId) filter.groupId = req.query.groupId;
    if (req.query.type && req.query.type !== "all")
      filter.type = req.query.type;

    if (req.query.range && req.query.range !== "all") {
      const now = Date.now();
      const days =
        req.query.range === "week" ? 7 : req.query.range === "month" ? 30 : 90;
      filter.date = { $gte: new Date(now - days * 24 * 60 * 60 * 1000) };
    }

    const transactions = await Transaction.find(filter)
      .sort({ date: -1 })
      .limit(200)
      .lean();
    res.json({ transactions: await withDescriptions(transactions) });
  })
);

/** GET /api/groups/:groupId/transactions?type=&range= (auth)
 *  Group-wide ledger - all members' transactions. Members only. */
router.get(
  "/groups/:groupId/transactions",
  requireAuth,
  requireGroupMember("groupId"),
  asyncHandler(async (req, res) => {
    const filter = { groupId: req.params.groupId };
    if (req.query.type && req.query.type !== "all") filter.type = req.query.type;
    if (req.query.range && req.query.range !== "all") {
      const now = Date.now();
      const days =
        req.query.range === "week" ? 7 : req.query.range === "month" ? 30 : 90;
      filter.date = { $gte: new Date(now - days * 24 * 60 * 60 * 1000) };
    }

    const transactions = await Transaction.find(filter)
      .sort({ date: -1 })
      .limit(500)
      .lean();
    res.json({ transactions: await withDescriptions(transactions) });
  })
);

/**
 * GET /api/statement?groupId=&from=&to=&scope=  (auth)
 * Bank-style account statement: opening/closing savings balance with a running
 * ledger, plus all other activity in the period. `from`/`to` are ISO dates;
 * they default to the current calendar month.
 *
 * `scope=member` (default) is the caller's own account; `groupId` narrows it
 * to one group, and omitted it spans every group they belong to.
 * `scope=group` is the whole group's book - every member's movements in it -
 * which needs a `groupId` and a Chairperson / Treasurer / Secretary role in
 * that group.
 */
router.get(
  "/statement",
  requireAuth,
  asyncHandler(async (req, res) => {
    const now = new Date();
    const from = req.query.from
      ? new Date(req.query.from)
      : new Date(now.getFullYear(), now.getMonth(), 1);
    const to = req.query.to ? new Date(req.query.to) : now;
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()))
      return res.status(400).json({ error: "Invalid from/to date" });
    if (from > to)
      return res.status(400).json({ error: "from must be before to" });

    const { groupId } = req.query;
    // "group" is the officer view: the whole group's book rather than the
    // caller's own account. It needs a group to be about, and a role that is
    // entitled to see what every other member paid.
    const scope = req.query.scope === "group" ? "group" : "member";
    if (scope === "group" && !groupId)
      return res
        .status(400)
        .json({ error: "A group statement needs a groupId" });

    if (groupId) {
      if (!mongoose.isValidObjectId(groupId))
        return res.status(400).json({ error: "Valid groupId required" });
      const group = await Group.findById(groupId).select("members").lean();
      if (!group) return res.status(404).json({ error: "Group not found" });
      const member = group.members.find(
        (m) => String(m.userId) === String(req.userId) && m.status === "active"
      );
      if (!member)
        return res.status(403).json({ error: "Not a member of this group" });
      if (scope === "group" && !ADMIN_ROLES.includes(member.role))
        return res.status(403).json({
          error:
            "Only the Chairperson, Treasurer or Secretary can pull the group statement",
        });
    }

    const statement = await buildStatement({
      user: req.user,
      groupId: groupId || null,
      from,
      to,
      scope,
    });
    res.json({ statement });
  })
);

// What the member sees on their mobile money statement, per payout kind.
const PAYOUT_DESCRIPTIONS = {
  loan: "Chuma loan",
  "share-out": "Chuma share out",
  withdrawal: "Chuma refund",
};

/**
 * POST /api/transactions/:id/confirm-payout  (auth, treasurer/chairperson)
 * Body: { paymentMethod?: "Cash" | "MTN MoMo" | "Airtel Money" | "Zamtel Kwacha" | "Bank Transfer" }
 *
 * Mark a payout the group settled OUTSIDE the app as paid - notes across a
 * table, mobile money sent from the treasurer's own phone, a bank transfer.
 * Settling it is what retires the member's stake AND what sends them their
 * receipt, so until an admin taps this the member is still owed the money and
 * the app says exactly that.
 *
 * The TREASURER does this. They hold the group's money, they are the one who
 * actually pays each member, and they are the only person who can honestly say
 * it left. The chairperson stands in only when the group has no active
 * treasurer - the same fallback raiseCashReceipt uses for money coming in,
 * because a group between treasurers must not have its share-out frozen.
 */
router.post(
  "/transactions/:id/confirm-payout",
  requireAuth,
  paymentLimiter,
  asyncHandler(async (req, res) => {
    const txn = await Transaction.findById(req.params.id);
    if (!txn) return res.status(404).json({ error: "Transaction not found" });

    const group = await Group.findById(txn.groupId).lean();
    if (!group) return res.status(404).json({ error: "Group not found" });
    const me = group.members.find(
      (m) => String(m.userId) === String(req.userId) && m.status === "active"
    );
    const hasTreasurer = group.members.some(
      (m) => m.status === "active" && m.role === "Treasurer"
    );
    const allowed =
      me?.role === "Treasurer" || (me?.role === "Chairperson" && !hasTreasurer);
    if (!allowed)
      return res.status(403).json({
        error: hasTreasurer
          ? "Only the treasurer can mark a member paid"
          : "Only the treasurer or, while the group has none, the chairperson can mark a member paid",
      });

    // How they paid is optional and free-form within the enum: the ledger is
    // better for knowing, but a treasurer who does not say still paid.
    const METHODS = [
      "Cash",
      "Mobile Money",
      "MTN MoMo",
      "Airtel Money",
      "Zamtel Kwacha",
      "Bank Transfer",
    ];
    const paymentMethod = req.body?.paymentMethod;
    if (paymentMethod && !METHODS.includes(paymentMethod))
      return res.status(400).json({ error: "Unknown payment method" });

    const result = await confirmManualPayout({
      txn,
      admin: { userId: req.userId, name: req.user.name },
      paymentMethod,
    });
    if (result.error)
      return res.status(result.status || 400).json({ error: result.error });

    res.json({ transaction: result.transaction });
  })
);

/**
 * POST /api/transactions/:id/retry-payout  (auth, treasurer/chairperson)
 * Re-send a FAILED loan-disbursement, share-out or removal-refund payout. Creates a fresh
 * pending transaction (carrying the original's settlement meta) that settles
 * through the normal webhook/cron path. One retry per failed transaction -
 * claimed atomically so a double-tap can never send the money twice; if the
 * retry itself fails, the NEW failed transaction can be retried in turn.
 */
router.post(
  "/transactions/:id/retry-payout",
  requireAuth,
  paymentLimiter,
  asyncHandler(async (req, res) => {
    const failed = await Transaction.findById(req.params.id);
    if (
      !failed ||
      !["loan", "share-out", "withdrawal"].includes(failed.type) ||
      !failed.pawapay?.transfers?.length
    )
      return res.status(404).json({ error: "Failed payout not found" });
    if (failed.status !== "failed")
      return res
        .status(400)
        .json({ error: "Only failed payouts can be retried" });

    const group = await Group.findById(failed.groupId).lean();
    if (!group) return res.status(404).json({ error: "Group not found" });
    const me = group.members.find(
      (m) => String(m.userId) === String(req.userId) && m.status === "active"
    );
    if (!me || (me.role !== "Treasurer" && me.role !== "Chairperson"))
      return res
        .status(403)
        .json({ error: "Only the treasurer or chairperson can retry payouts" });

    // A disbursement retry only makes sense while the loan is still waiting.
    if (failed.type === "loan" && failed.meta?.loanId) {
      const loan = await Loan.findById(failed.meta.loanId).lean();
      if (!loan) return res.status(404).json({ error: "Loan not found" });
      if (loan.status !== "pending")
        return res
          .status(400)
          .json({ error: `Loan is already ${loan.status}. Nothing to disburse` });
    }

    const member = group.members.find(
      (m) => String(m.userId) === String(failed.memberId)
    );
    if (!member?.phone)
      return res.status(400).json({ error: "Member has no phone on record" });

    // A payout draws real money from the merchant float - never resend more
    // than the group's wallet actually holds. The wallet is charged the FULL
    // owed (loan principal / share-out share) at settlement, so cover-check
    // against that, not against the net that goes out the door.
    const owed = Math.abs(failed.amount);
    if (owed > (group.walletBalance || 0))
      return res.status(409).json({
        error: `Group wallet only holds K${group.walletBalance || 0}. It cannot cover this K${owed} payout yet.`,
      });

    // Only the transfers that did NOT complete are re-sent. A large payout is
    // split into ≤ceiling chunks; any chunk that already COMPLETED delivered
    // real money we must NEVER send twice. Chunks are already ≤ceiling, so they
    // are not re-split, and NOT re-priced - we resend the exact amounts first
    // sent (re-pricing would deduct fees a second time).
    const toResend = failed.pawapay.transfers.filter((t) => t.status !== "COMPLETED");
    if (!toResend.length)
      return res
        .status(400)
        .json({ error: "All transfers already completed. Nothing to retry" });

    // Claim the payout before sending any money, so a double-tap can't re-send
    // the failed chunks twice.
    const claimed = await Transaction.findOneAndUpdate(
      { _id: failed._id, status: "failed", "meta.retryInProgress": { $ne: true } },
      { $set: { "meta.retryInProgress": true } },
      { new: true }
    );
    if (!claimed)
      return res.status(409).json({ error: "This payout is already being retried" });

    const { transfers: resent } = await resendTransfers({
      amounts: toResend.map((t) => t.amount),
      phone: member.phone,
      provider: providerFromPhone(member.phone),
      statementDescription: PAYOUT_DESCRIPTIONS[failed.type] || "Chuma payout",
      metadata: failed.meta?.loanId
        ? [{ fieldName: "loanId", fieldValue: String(failed.meta.loanId) }]
        : [],
    });

    // Rebuild transfers[] IN PLACE: keep the COMPLETED chunks, swap each
    // non-completed one for its fresh re-sent record (both lists are in the same
    // original order). The parent never settled/booked while it was failed, so
    // when it finally COMPLETES its platform revenue books exactly once (guarded
    // by PlatformRevenue's unique transactionId index) - no new transaction.
    let k = 0;
    const merged = failed.pawapay.transfers.map((t) =>
      t.status === "COMPLETED"
        ? { payoutId: t.payoutId, amount: t.amount, status: "COMPLETED" }
        : resent[k++]
    );
    const FINAL = ["COMPLETED", "FAILED", "REJECTED"];
    const allCompleted = merged.every((t) => t.status === "COMPLETED");
    const anyInFlight = merged.some((t) => !FINAL.includes(t.status));
    const newStatus = allCompleted ? "completed" : anyInFlight ? "pending" : "failed";

    const updated = await Transaction.findOneAndUpdate(
      { _id: failed._id },
      {
        $set: {
          "pawapay.transfers": merged,
          status: newStatus,
          "pawapay.status": allCompleted ? "COMPLETED" : anyInFlight ? "ACCEPTED" : "FAILED",
        },
        $unset: { "meta.retryInProgress": "" },
      },
      { new: true }
    );

    // No transfer left in flight → finalise inline: simulated completes now, or
    // an all-rejected retry has failed again (re-retryable). Otherwise the
    // accepted transfers settle the parent via webhook/cron reconciliation.
    if (newStatus === "completed") await settleCompletedTransaction(updated);
    else if (newStatus === "failed") await handleFailedTransaction(updated);

    res.json({ transaction: updated });
  })
);

/**
 * POST /api/pricing/preview  (auth, member)
 * PURE fee-breakdown calculator - the single source of truth the UI shows
 * BEFORE a member confirms a contribution / share-out / loan. NO side effects:
 * no DB writes, no PawaPay calls, no Transaction. It only runs the same pricing
 * functions the real routes use, with the same config.pricing values, so the
 * preview matches exactly what will be charged.
 * Body: { kind: "contribution" | "payout", amount: number }
 */
router.post(
  "/pricing/preview",
  requireAuth,
  asyncHandler(async (req, res) => {
    const { kind } = req.body || {};
    const amount = Number(req.body?.amount);
    if (!Number.isFinite(amount) || amount <= 0)
      return res.status(400).json({ error: "amount must be a finite number > 0" });
    if (kind !== "contribution" && kind !== "payout")
      return res
        .status(400)
        .json({ error: 'kind must be "contribution" or "payout"' });

    // Cash moves at face value: no deposit to gross up, no payout to charge
    // for, and no platform fee we could take out of a treasurer's cash box. The
    // preview has to say so, or every screen quotes fees nobody will pay.
    if (isMobileMoneyOnHold())
      return res.json(
        kind === "contribution"
          ? {
              base: amount,
              platformFee: 0,
              depositAmount: amount,
              feesCovered: 0,
              networkFee: 0,
              cashOnly: true,
            }
          : {
              owed: amount,
              platformFee: 0,
              transactionFee: 0,
              totalFees: 0,
              netReceived: amount,
              cashOnly: true,
            }
      );

    if (kind === "contribution") {
      // priceContribution does not throw on small amounts - no tooSmall case.
      const { base, platformFee, depositAmount, feesCovered } = priceContribution(
        {
          base: amount,
          ...config.pricing,
          platformFee: config.pricing.platformFeeFor(amount),
          mnoFee: config.pricing.collectionFeeFor(providerFromPhone(req.user.phone || "")),
          wholeKwachaOnly: config.pricing.contributionWholeKwacha,
        }
      );
      // networkFee = the member's OWN network charge (display-only) for the review tab.
      const networkFee = config.pricing.customerFeeFor(providerFromPhone(req.user.phone || ""))(amount);
      return res.json({ base, platformFee, depositAmount, feesCovered, networkFee });
    }

    // kind === "payout": pricePayout THROWS when fees meet/exceed the amount
    // (tiny payouts). Surface that as a graceful 200 the UI can render, not a 500.
    try {
      const { owed, platformFee, transactionFee, totalFees, netReceived } =
        pricePayout({
          owed: amount,
          ...config.pricing,
          pawapayRate: config.pricing.payoutRateFor(providerFromPhone(req.user.phone || "")),
          mnoFee: config.pricing.payoutLevyFor(providerFromPhone(req.user.phone || "")),
          platformFee: config.pricing.platformFeeFor(amount),
        });
      return res.json({ owed, platformFee, transactionFee, totalFees, netReceived });
    } catch {
      return res.json({ tooSmall: true, reason: "amount too small after fees" });
    }
  })
);

// ─── REPORTS ────────────────────────────────────────────────────────────────

/** GET /api/reports/:groupId (auth, member) - computed analytics for a group */
router.get(
  "/reports/:groupId",
  requireAuth,
  requireGroupMember("groupId"),
  asyncHandler(async (req, res) => {
    const group = req.group.toObject();
    const loans = await Loan.find({ groupId: group._id }).lean();
    const contributions = await Transaction.find({
      groupId: group._id,
      type: "contribution",
    }).lean();

    res.json({
      groupId: group._id,
      groupName: group.name,
      repaymentRate: getRepaymentRate(group, loans),
      defaults: getDefaults(group, loans),
      defaultRate: getDefaultRate(loans),
      loansIssuedThisQuarter: getLoansIssuedThisQuarter(loans),
      memberConsistency: getMemberConsistency(group, contributions),
      savingsGrowth: getSavingsGrowth(group),
      totalSavings: group.totalSavings,
      loanCirculation: group.loanCirculation,
      memberRetention: group.memberRetention ?? null,
      savingsTrend: await buildSavingsTrend(group._id, 6),
    });
  })
);

/** GET /api/groups/:groupId/savings-trend?months=6 (auth, member) -
 *  cumulative savings trend reconstructed from contribution transactions. */
router.get(
  "/groups/:groupId/savings-trend",
  requireAuth,
  requireGroupMember("groupId"),
  asyncHandler(async (req, res) => {
    const months = Math.min(Math.max(parseInt(req.query.months, 10) || 6, 1), 24);
    const trend = await buildSavingsTrend(req.group._id, months);
    res.json({ trend });
  })
);

export default router;
