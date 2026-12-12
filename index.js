/**
 * AWH Subscription Backend — Firebase Edition
 *
 * Setup:
 *   cp .env.example .env
 *   # Fill in all env vars (see .env.example)
 *   node seed-plans.js   ← creates plans in Razorpay and writes IDs to .env
 *   node server.js
 *
 * Firebase collections:
 *   subscribers/{email}          — one doc per donor (upserted on activation)
 *   subscriptions/{sub_id}       — one doc per Razorpay subscription
 *   payments/{payment_id}        — one doc per charged payment (idempotency key)
 *   fundraisers/{id}             — campaign goal + raised totals
 *   fundraiser_donors/{id}       — donor name/email/contact stored before payment
 *   donations/{order_id}         — one-time Razorpay order for a campaign
 *   general_donations/{order_id} — one-time Razorpay order, no campaign attached
 *   custom_plans/{amountPaise}   — reused Razorpay plan id per custom monthly amount
 *   paltu_animals/{id}           — animals listed for adoption on paltu.html
 *   paltu_camps/{id}             — upcoming / recurring adoption camps
 *   Paltu photos are uploaded through image-store.js (Cloudinary).
 *   Firestore keeps the image link in `image`.
 *   ofu_settings/main            — On-Field Unit emergency phone + join form
 *   ofu_rescues/{id}             — daily rescue updates, before/after links
 *   ofu_stats/{id}               — week or month rescue numbers
 *   ofu_testimonials/{id}        — rescue stories from people
 *   ofu_reports/{id}             — animal reports and bills
 *   ofu_help/{id}                — offers to drive, lend a vehicle, or join
 *   catalog_events/{id}          — events for the website, What's New, and other sites
 *   catalog_virtual_adoption/{id}— virtual adoption cards on the Paltu page
 */

"use strict";

require("dotenv").config();
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const Razorpay = require("razorpay");
const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { uploadImage, deleteImageByUrl } = require("./image-store");
let serviceAccount;
try {
  serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
} catch (e) {
  try {
    serviceAccount = require("./serviceAccountKey.json");
  } catch (err) {
    console.error("❌ Failed to parse FIREBASE_SERVICE_ACCOUNT from env or load serviceAccountKey.json:", err.message);
    process.exit(1);
  }
}

/* ── Validate critical env vars on startup ─────────────────────────── */
const REQUIRED_ENV = [
  "RAZORPAY_KEY_ID",
  "RAZORPAY_KEY_SECRET",
  "RAZORPAY_WEBHOOK_SECRET",
];
const missing = REQUIRED_ENV.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`❌ Missing required env vars: ${missing.join(", ")}`);
  process.exit(1);
}

/* ── Firebase Admin ────────────────────────────────────────────────── */
initializeApp({
  credential: cert(serviceAccount),
});
const db = getFirestore();

/* ── Razorpay client ───────────────────────────────────────────────── */
const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

/* ── Express app ───────────────────────────────────────────────────── */
const app = express();
const PORT = process.env.PORT || 3001;

app.use(
  cors({
    origin: process.env.ALLOWED_ORIGIN || "*",
    methods: ["GET", "POST"],
  })
);

// Raw body MUST come before express.json() — required for webhook HMAC
app.use("/webhook", express.raw({ type: "application/json" }));
// Paltu admin sends a compressed photo inside JSON. The handler uploads it
// through image-store.js and writes only the Cloudinary link to Firestore.
// Scoped to /paltu so payment routes keep Express's default 100kb body limit.
app.use("/paltu", express.json({ limit: "2mb" }));
// A rescue can include a before photo and an after photo.
app.use("/ofu", express.json({ limit: "4mb" }));
app.use(express.json());

/* ── Plan catalogue ────────────────────────────────────────────────── */
// Abstract keys are the only thing exposed to the frontend.
// Real Razorpay plan IDs live in .env as PLAN_ID_<KEY>.
const PREDEFINED_PLANS = [
  {
    key: "ally",
    label: "Virtual Feeder",
    amount: 109900,   // ₹1099 
    description: "Help feed a rescued animal every month",
    perks: ["Feed 1 rescued animal/month", "Monthly impact email", "Digital gratitude card"],
    emoji: "🐾",
  },
  {
    key: "virtualAdoptor",
    label: "Virtual Adoptor",
    amount: 209900,   // ₹2099 
    description: "Virtually Adopt a rescued animal every month",
    perks: ["Virtually Adopt a rescued animal/month", "Monthly impact email", "Digital gratitude card", "Virtual Adoptor certificate"],
    emoji: "🐱",
  },
  {
    key: "supporter",
    label: "Virtual Guardian",
    amount: 509900,   // ₹5099
    description: "Sponsor a sterilisation + vaccination of a animal every month",
    perks: ["Emergency care", "Rescue update stories", "Name in monthly credits"],
    emoji: "🚑",
    popular: true,
  },
  // {
  //   key: "guardian",
  //   label: "Guardian",
  //   amount: 1099900,  // ₹10999
  //   description: "Sponsor a sterilisation + vaccination drive",
  //   perks: ["Sponsor 1 sterilisation/month", "Featured on AWH social", "Guardian certificate"],
  //   emoji: "🛡️",
  // },

];

const PLAN_MAP = Object.fromEntries(PREDEFINED_PLANS.map((p) => [p.key, p]));

/* Custom monthly autopay: multiples of ₹500. One Razorpay plan per amount, reused. */
const CUSTOM_AUTOPAY = {
  minInr: 500,
  stepInr: 500,
  maxInr: 20000,
};

/* ── One-time fundraiser catalogue (goal tracker, like Razorpay Payment Pages) ── */
const FUNDRAISERS = {
  lalita: {
    id: "lalita",
    title: "Help Lalita Walk Again",
    goalPaise: 4500000, // ₹45,000
    minDonationPaise: 100, // ₹1 — Razorpay's technical floor, no extra lower limit
    maxDonationPaise: 20000000, // ₹2,00,000 per donation
    suggestedAmountsInr: [500, 1000, 2100, 5000],
  },
};

/* ── Helper: resolve Razorpay plan ID ──────────────────────────────── */
async function getPlanId(planKey) {
  const envVar = `PLAN_ID_${planKey.toUpperCase()}`;
  const planId = process.env[envVar];
  console.log("envVar", envVar);
  console.log("planId", planId);
  if (!planId) {
    throw new Error(
      `Razorpay plan ID not configured. Run seed-plans.js and set ${envVar} in .env`
    );
  }
  return planId;
}

function validateCustomAmountInr(amountInr) {
  const amountRupees = Number(amountInr);
  if (!Number.isFinite(amountRupees) || !Number.isInteger(amountRupees)) {
    return { ok: false, error: "Custom amount must be a whole number in rupees" };
  }
  if (amountRupees < CUSTOM_AUTOPAY.minInr) {
    return { ok: false, error: `Minimum custom amount is ₹${CUSTOM_AUTOPAY.minInr}` };
  }
  if (amountRupees > CUSTOM_AUTOPAY.maxInr) {
    return { ok: false, error: `Maximum custom amount is ₹${CUSTOM_AUTOPAY.maxInr.toLocaleString("en-IN")}` };
  }
  if (amountRupees % CUSTOM_AUTOPAY.stepInr !== 0) {
    return { ok: false, error: `Custom amount must be a multiple of ₹${CUSTOM_AUTOPAY.stepInr}` };
  }
  return { ok: true, amountRupees, amountPaise: amountRupees * 100 };
}

/**
 * Reuse a Razorpay plan for this exact custom amount.
 * Creates one only if Firestore has no plan_id for that amount yet.
 * Plans cannot be deleted in Razorpay, so we never create a second one on purpose.
 */
async function getOrCreateCustomPlan(amountPaise, amountInr) {
  const ref = db.collection("custom_plans").doc(String(amountPaise));
  const existing = await ref.get();
  if (existing.exists && existing.data().razorpayPlanId) {
    return { planId: existing.data().razorpayPlanId, created: false };
  }

  const plan = await razorpay.plans.create({
    period: "monthly",
    interval: 1,
    item: {
      name: `AWH Monthly – Custom ₹${amountInr}`,
      amount: amountPaise,
      currency: "INR",
      description: `Custom monthly support of ₹${amountInr}`,
    },
    notes: {
      org: "Animals With Humanity",
      plan_key: "custom",
      amount_inr: String(amountInr),
    },
  });

  try {
    await ref.create({
      amountPaise,
      amountInr,
      razorpayPlanId: plan.id,
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (_err) {
    // Concurrent first request already saved a plan for this amount — reuse that one
    const raced = await ref.get();
    if (raced.exists && raced.data().razorpayPlanId) {
      return { planId: raced.data().razorpayPlanId, created: false };
    }
  }

  return { planId: plan.id, created: true };
}

/* ── Helper: safe log (no PII in prod) ─────────────────────────────── */
function log(level, msg, meta = {}) {
  const entry = { level, msg, ts: new Date().toISOString(), ...meta };
  if (process.env.NODE_ENV === "production") {
    // In production, scrub PII fields before logging
    delete entry.email;
    delete entry.name;
    delete entry.contact;
  }
  console[level === "error" ? "error" : "log"](JSON.stringify(entry));
}

/* ══════════════════════════════════════════════════════════════════════
   ROUTES
══════════════════════════════════════════════════════════════════════ */

/* GET /health ─────────────────────────────────────────────────────── */
app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    org: "Animals With Humanity",
    timestamp: new Date().toISOString(),
    razorpay_configured: !!(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET),
    firebase_configured: !!process.env.FIREBASE_PROJECT_ID,
  });
});



/* GET /plans ──────────────────────────────────────────────────────── */
app.get("/plans", (_req, res) => {
  res.json({
    success: true,
    custom_enabled: true,
    custom: {
      min_inr: CUSTOM_AUTOPAY.minInr,
      step_inr: CUSTOM_AUTOPAY.stepInr,
      max_inr: CUSTOM_AUTOPAY.maxInr,
    },
    plans: PREDEFINED_PLANS.map(({ key, label, amount, description, perks, emoji, popular }) => ({
      key,
      label,
      amount_paise: amount,
      amount_inr: amount / 100,
      description,
      perks,
      emoji,
      popular: !!popular,
      // ✅ Real Razorpay plan IDs are NEVER sent to the frontend
    })),
  });
});

/* POST /create-subscription ───────────────────────────────────────── */
/**
 * Idempotency strategy:
 *   Before creating a new Razorpay subscription, we check Firestore for an
 *   existing subscription for this (email, planKey) pair that is in a
 *   "created" or "authenticated" state.  If one exists and was created
 *   less than 30 minutes ago, we return it instead of creating a new one.
 *   This covers the case where the user's network dropped after the
 *   subscription was created but before the Razorpay checkout loaded.
 */
app.post("/create-subscription", async (req, res) => {
  try {
    const { planKey, name, email, contact, amountInr } = req.body;
    const isCustom = planKey === "custom";

    /* ── Input validation ─────────────────────────────────────────── */
    if (!planKey || !name || !email || !contact) {
      return res.status(400).json({ success: false, error: "Missing required fields: planKey, name, email, contact" });
    }
    if (!isCustom && !PLAN_MAP[planKey]) {
      return res.status(400).json({ success: false, error: "Invalid planKey" });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: "Invalid email address" });
    }
    const normalizedContact = contact.replace(/\D/g, "");
    if (!/^[6-9]\d{9}$/.test(normalizedContact)) {
      return res.status(400).json({ success: false, error: "Invalid contact number (must be 10-digit Indian mobile)" });
    }
    if (typeof name !== "string" || name.trim().length < 2 || name.trim().length > 100) {
      return res.status(400).json({ success: false, error: "Invalid name" });
    }

    let amountPaise;
    let planLabel;
    let storedPlanKey = planKey;
    if (isCustom) {
      const customCheck = validateCustomAmountInr(amountInr);
      if (!customCheck.ok) {
        return res.status(400).json({ success: false, error: customCheck.error });
      }
      amountPaise = customCheck.amountPaise;
      planLabel = `Custom ₹${customCheck.amountRupees.toLocaleString("en-IN")}`;
      // Same query shape as named plans (email + planKey) — no extra Firestore index
      storedPlanKey = `custom_${customCheck.amountRupees}`;
    } else {
      amountPaise = PLAN_MAP[planKey].amount;
      planLabel = PLAN_MAP[planKey].label;
    }

    /* ── Idempotency check: already have a pending sub for this user? ── */
    const thirtyMinsAgo = new Date(Date.now() - 30 * 60 * 1000);
    const existingSnap = await db.collection("subscriptions")
      .where("email", "==", email.toLowerCase())
      .where("planKey", "==", storedPlanKey)
      .where("status", "in", ["created", "authenticated"])
      .where("createdAt", ">=", thirtyMinsAgo)
      .limit(1)
      .get();

    if (!existingSnap.empty) {
      const existing = existingSnap.docs[0].data();
      log("info", "Returning existing pending subscription", { subId: existing.subscriptionId });
      return res.json({
        success: true,
        subscription_id: existing.subscriptionId,
        planKey,
        amount_inr: amountPaise / 100,
        razorpay_key: process.env.RAZORPAY_KEY_ID,
        prefill: { name, email, contact: normalizedContact },
        reused: true,
      });
    }

    /* ── Also block if user already has an ACTIVE subscription for this plan ── */
    const activeSnap = await db.collection("subscriptions")
      .where("email", "==", email.toLowerCase())
      .where("planKey", "==", storedPlanKey)
      .where("status", "==", "active")
      .limit(1)
      .get();

    if (!activeSnap.empty) {
      return res.status(409).json({
        success: false,
        error: "You already have an active subscription for this plan.",
      });
    }

    /* ── Resolve Razorpay plan (named from .env, custom reused from Firestore) ── */
    let planId;
    if (isCustom) {
      const customPlan = await getOrCreateCustomPlan(amountPaise, amountPaise / 100);
      planId = customPlan.planId;
      log("info", "Custom plan resolved", { amountPaise, planId, created: customPlan.created });
    } else {
      console.log("planKey", planKey);
      planId = await getPlanId(planKey);
      console.log("planId", planId);
    }

    const subscription = await razorpay.subscriptions.create({
      plan_id: planId,
      customer_notify: 1,
      quantity: 1,
      // Razorpay requires a finite count; 120 = 10 years — effectively perpetual
      total_count: 120,
      notes: {
        donor_name: name.trim(),
        donor_email: email.toLowerCase(),
        donor_contact: normalizedContact,
        org: "Animals With Humanity",
        plan_key: storedPlanKey,
      },
    });

    /* ── Persist to Firestore ─────────────────────────────────────── */
    await db.collection("subscriptions").doc(subscription.id).set({
      subscriptionId: subscription.id,
      planKey: storedPlanKey,
      planLabel,
      amountPaise,
      name: name.trim(),
      email: email.toLowerCase(),
      contact: normalizedContact,
      status: "created",   // Razorpay initial state
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    log("info", "Subscription created", { subId: subscription.id, planKey: storedPlanKey });

    res.json({
      success: true,
      subscription_id: subscription.id,
      planKey,
      amount_inr: amountPaise / 100,
      razorpay_key: process.env.RAZORPAY_KEY_ID,
      prefill: { name: name.trim(), email: email.toLowerCase(), contact: normalizedContact },
    });
  } catch (err) {
    log("error", "create-subscription error", { message: err.message });
    res.status(500).json({ success: false, error: "Failed to create subscription. Please try again." });
  }
});

/* POST /verify-subscription ───────────────────────────────────────── */
/**
 * Called by the frontend after Razorpay checkout success.
 * Verifies the HMAC signature, then marks the subscription as "authenticated"
 * in Firestore.  The webhook (subscription.activated / subscription.charged)
 * is the authoritative source of truth for "active" status.
 *
 * Idempotency: if the payment_id already exists in /payments, we return
 * success without writing again (covers double-submit from frontend).
 */
app.post("/verify-subscription", async (req, res) => {
  try {
    const { razorpay_payment_id, razorpay_subscription_id, razorpay_signature } = req.body;

    if (!razorpay_payment_id || !razorpay_subscription_id || !razorpay_signature) {
      return res.status(400).json({ success: false, error: "Missing payment verification fields" });
    }

    /* ── HMAC verification ────────────────────────────────────────── */
    const generatedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_payment_id}|${razorpay_subscription_id}`)
      .digest("hex");

    // Use timingSafeEqual to prevent timing attacks
    const sigBuffer = Buffer.from(generatedSignature, "hex");
    const receivedBuffer = Buffer.from(razorpay_signature || "", "hex");
    const sigValid =
      sigBuffer.length === receivedBuffer.length &&
      crypto.timingSafeEqual(sigBuffer, receivedBuffer);

    if (!sigValid) {
      log("error", "Signature mismatch", { paymentId: razorpay_payment_id });
      return res.status(400).json({ success: false, error: "Payment verification failed" });
    }

    /* ── Idempotency: skip if already recorded ────────────────────── */
    const paymentRef = db.collection("payments").doc(razorpay_payment_id);
    const paymentSnap = await paymentRef.get();
    if (paymentSnap.exists) {
      log("info", "Duplicate verify-subscription call ignored", { paymentId: razorpay_payment_id });
      return res.json({ success: true, message: "Payment already verified" });
    }

    /* ── Write payment record + update subscription ──────────────── */
    const batch = db.batch();

    batch.set(paymentRef, {
      paymentId: razorpay_payment_id,
      subscriptionId: razorpay_subscription_id,
      source: "checkout_verify",
      verifiedAt: FieldValue.serverTimestamp(),
    });

    const subRef = db.collection("subscriptions").doc(razorpay_subscription_id);
    batch.update(subRef, {
      status: "authenticated",
      firstPaymentId: razorpay_payment_id,
      firstPaymentAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    await batch.commit();

    log("info", "Payment verified", { paymentId: razorpay_payment_id, subId: razorpay_subscription_id });
    res.json({ success: true, message: "Payment verified" });
  } catch (err) {
    log("error", "verify-subscription error", { message: err.message });
    res.status(500).json({ success: false, error: "Verification failed" });
  }
});

/* ── Fundraiser helpers ────────────────────────────────────────────── */
async function ensureFundraiserDoc(campaign) {
  const ref = db.collection("fundraisers").doc(campaign.id);
  const snap = await ref.get();
  if (!snap.exists) {
    try {
      await ref.create({
        campaignId: campaign.id,
        title: campaign.title,
        goalPaise: campaign.goalPaise,
        raisedPaise: 0,
        donorCount: 0,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    } catch (_err) {
      // Concurrent first request already created the doc — safe to continue
    }
  }
  return ref;
}

function formatFundraiser(campaign, data) {
  const goalPaise = Number(data?.goalPaise || campaign.goalPaise || 0);
  const raisedPaise = Number(data?.raisedPaise || 0);
  const remainingPaise = Math.max(0, goalPaise - raisedPaise);
  const percent = goalPaise > 0 ? Math.min(100, Math.round((raisedPaise / goalPaise) * 1000) / 10) : 0;
  return {
    id: campaign.id,
    title: campaign.title,
    goal_inr: goalPaise / 100,
    raised_inr: raisedPaise / 100,
    remaining_inr: remainingPaise / 100,
    percent,
    donor_count: Number(data?.donorCount || 0),
    min_donation_inr: campaign.minDonationPaise / 100,
    suggested_amounts: campaign.suggestedAmountsInr,
  };
}

/**
 * Records a captured fundraiser payment once.
 * payments/{paymentId} is the idempotency key so checkout verify and
 * payment.captured webhook cannot double-count the same donation.
 */
async function recordFundraiserCapture({ paymentId, orderId, amountPaise, source }) {
  const paymentRef = db.collection("payments").doc(paymentId);
  const donationRef = db.collection("donations").doc(orderId);

  return db.runTransaction(async (tx) => {
    const paymentSnap = await tx.get(paymentRef);
    if (paymentSnap.exists) {
      return { alreadyRecorded: true };
    }

    const donationSnap = await tx.get(donationRef);
    if (!donationSnap.exists) {
      return { notADonation: true };
    }

    const donation = donationSnap.data();
    const campaignId = donation.campaignId;
    const incrementPaise = Number(donation.amountPaise || amountPaise || 0);
    const fundraiserRef = db.collection("fundraisers").doc(campaignId);
    const fundraiserSnap = await tx.get(fundraiserRef);

    tx.set(paymentRef, {
      paymentId,
      orderId,
      campaignId,
      amount: incrementPaise,
      currency: "INR",
      source,
      verifiedAt: FieldValue.serverTimestamp(),
    });

    if (donation.status === "captured") {
      return { alreadyRecorded: true, campaignId };
    }

    tx.update(donationRef, {
      status: "captured",
      paymentId,
      capturedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    if (fundraiserSnap.exists) {
      tx.update(fundraiserRef, {
        raisedPaise: FieldValue.increment(incrementPaise),
        donorCount: FieldValue.increment(1),
        updatedAt: FieldValue.serverTimestamp(),
      });
    } else {
      const campaign = FUNDRAISERS[campaignId];
      tx.set(fundraiserRef, {
        campaignId,
        title: campaign?.title || campaignId,
        goalPaise: campaign?.goalPaise || 0,
        raisedPaise: incrementPaise,
        donorCount: 1,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }

    if (donation.donorDocId) {
      tx.set(
        db.collection("fundraiser_donors").doc(donation.donorDocId),
        {
          status: "paid",
          paymentId,
          orderId,
          paidAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    return { alreadyRecorded: false, campaignId };
  });
}

/**
 * If checkout saved the donor but the donation doc is missing, rebuild it
 * from Razorpay payment notes so webhooks still count the payment.
 */
async function seedDonationFromPaymentNotes(orderId, paymentEntity) {
  const donationRef = db.collection("donations").doc(orderId);
  const snap = await donationRef.get();
  if (snap.exists) return true;

  const notes = paymentEntity?.notes || {};
  const campaignId = notes.campaign;
  if (!campaignId || !FUNDRAISERS[campaignId]) return false;

  await donationRef.set({
    orderId,
    campaignId,
    donorDocId: notes.donor_doc_id || "",
    amountPaise: Number(paymentEntity?.amount || 0),
    name: notes.donor_name || "",
    email: notes.donor_email || "",
    contact: notes.donor_contact || "",
    status: "created",
    source: "webhook_seeded",
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  return true;
}

async function captureFundraiserFromWebhook(paymentEntity, source) {
  const orderId = paymentEntity?.order_id;
  const paymentId = paymentEntity?.id;
  if (!orderId || !paymentId) return { skipped: true };

  await seedDonationFromPaymentNotes(orderId, paymentEntity);
  return recordFundraiserCapture({
    paymentId,
    orderId,
    amountPaise: paymentEntity?.amount,
    source,
  });
}

/* GET /fundraiser/:id ─────────────────────────────────────────────── */
app.get("/fundraiser/:id", async (req, res) => {
  try {
    const campaign = FUNDRAISERS[req.params.id];
    if (!campaign) {
      return res.status(404).json({ success: false, error: "Fundraiser not found" });
    }

    const ref = await ensureFundraiserDoc(campaign);
    const snap = await ref.get();

    res.json({
      success: true,
      campaign: formatFundraiser(campaign, snap.data()),
    });
  } catch (err) {
    log("error", "get-fundraiser error", { message: err.message });
    res.status(500).json({ success: false, error: "Failed to load fundraiser" });
  }
});

/* POST /fundraiser/:id/donate ─────────────────────────────────────── */
/**
 * Stores donor name/email/contact in Firebase FIRST, then creates a
 * Razorpay order. Checkout happens only after this succeeds.
 */
app.post("/fundraiser/:id/donate", async (req, res) => {
  try {
    const campaign = FUNDRAISERS[req.params.id];
    if (!campaign) {
      return res.status(404).json({ success: false, error: "Fundraiser not found" });
    }

    const { name, email, contact, amountInr } = req.body;

    if (!name || !email || !contact || amountInr === undefined || amountInr === null) {
      return res.status(400).json({ success: false, error: "Missing required fields: name, email, contact, amountInr" });
    }
    if (typeof name !== "string" || name.trim().length < 2 || name.trim().length > 100) {
      return res.status(400).json({ success: false, error: "Invalid name" });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: "Invalid email address" });
    }
    const normalizedContact = String(contact).replace(/\D/g, "");
    if (!/^[6-9]\d{9}$/.test(normalizedContact)) {
      return res.status(400).json({ success: false, error: "Invalid contact number (must be 10-digit Indian mobile)" });
    }

    const amountRupees = Number(amountInr);
    if (!Number.isFinite(amountRupees) || !Number.isInteger(amountRupees)) {
      return res.status(400).json({ success: false, error: "Amount must be a whole number in rupees" });
    }
    const amountPaise = amountRupees * 100;
    if (amountPaise < campaign.minDonationPaise) {
      return res.status(400).json({
        success: false,
        error: `Minimum donation is ₹${campaign.minDonationPaise / 100}`,
      });
    }
    if (amountPaise > campaign.maxDonationPaise) {
      return res.status(400).json({
        success: false,
        error: `Maximum donation is ₹${(campaign.maxDonationPaise / 100).toLocaleString("en-IN")}`,
      });
    }

    await ensureFundraiserDoc(campaign);

    /* ── Store donor details BEFORE creating the Razorpay order ───── */
    const donorRef = db.collection("fundraiser_donors").doc();
    await donorRef.set({
      campaignId: campaign.id,
      name: name.trim(),
      email: email.toLowerCase().trim(),
      contact: normalizedContact,
      amountPaise,
      status: "intent",
      createdAt: FieldValue.serverTimestamp(),
    });

    const receipt = `lalita_${Date.now()}`.slice(0, 40);
    const order = await razorpay.orders.create({
      amount: amountPaise,
      currency: "INR",
      receipt,
      notes: {
        campaign: campaign.id,
        donor_name: name.trim(),
        donor_email: email.toLowerCase().trim(),
        donor_contact: normalizedContact,
        donor_doc_id: donorRef.id,
        org: "Animals With Humanity",
      },
    });

    await db.collection("donations").doc(order.id).set({
      orderId: order.id,
      campaignId: campaign.id,
      donorDocId: donorRef.id,
      amountPaise,
      name: name.trim(),
      email: email.toLowerCase().trim(),
      contact: normalizedContact,
      status: "created",
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    await donorRef.update({
      orderId: order.id,
      updatedAt: FieldValue.serverTimestamp(),
    });

    log("info", "Fundraiser donation intent stored", { campaignId: campaign.id, orderId: order.id });

    res.json({
      success: true,
      order_id: order.id,
      amount_paise: amountPaise,
      amount_inr: amountRupees,
      razorpay_key: process.env.RAZORPAY_KEY_ID,
      prefill: {
        name: name.trim(),
        email: email.toLowerCase().trim(),
        contact: normalizedContact,
      },
    });
  } catch (err) {
    log("error", "create-donation error", { message: err.message });
    res.status(500).json({ success: false, error: "Failed to start donation. Please try again." });
  }
});

/* POST /verify-donation ───────────────────────────────────────────── */
app.post("/verify-donation", async (req, res) => {
  try {
    const { razorpay_payment_id, razorpay_order_id, razorpay_signature } = req.body;

    if (!razorpay_payment_id || !razorpay_order_id || !razorpay_signature) {
      return res.status(400).json({ success: false, error: "Missing payment verification fields" });
    }

    const generatedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    const sigBuffer = Buffer.from(generatedSignature, "hex");
    const receivedBuffer = Buffer.from(razorpay_signature || "", "hex");
    const sigValid =
      sigBuffer.length === receivedBuffer.length &&
      crypto.timingSafeEqual(sigBuffer, receivedBuffer);

    if (!sigValid) {
      log("error", "Donation signature mismatch", { paymentId: razorpay_payment_id });
      return res.status(400).json({ success: false, error: "Payment verification failed" });
    }

    const donationSnap = await db.collection("donations").doc(razorpay_order_id).get();
    if (!donationSnap.exists) {
      return res.status(404).json({ success: false, error: "Donation order not found" });
    }

    const result = await recordFundraiserCapture({
      paymentId: razorpay_payment_id,
      orderId: razorpay_order_id,
      amountPaise: donationSnap.data().amountPaise,
      source: "checkout_verify",
    });

    log("info", "Donation verified", {
      paymentId: razorpay_payment_id,
      orderId: razorpay_order_id,
      reused: !!result.alreadyRecorded,
    });

    res.json({ success: true, message: result.alreadyRecorded ? "Payment already verified" : "Payment verified" });
  } catch (err) {
    log("error", "verify-donation error", { message: err.message });
    res.status(500).json({ success: false, error: "Verification failed" });
  }
});

/* ══════════════════════════════════════════════════════════════════════
   GENERAL ONE-TIME DONATION (Razorpay: UPI / cards / netbanking / wallets)

   Kept completely separate from the fundraiser flow above: no campaign,
   no goal tracker, its own `general_donations` collection. Nothing in the
   subscription or fundraiser paths changes.

   DUPLICATE PROTECTION (three independent layers):
     1. Deterministic document IDs — general_donations/{orderId} and
        payments/{paymentId}. A replayed write overwrites the same doc
        instead of creating a second one.
     2. A single Firestore transaction keyed on payments/{paymentId}.
        Checkout verify, payment.captured and order.paid all race for the
        same key; the first one wins and the rest become no-ops. This is
        what stops "multiple success responses" from double-counting.
     3. Webhook-level event dedupe on webhook_events/{eventId} (below).
══════════════════════════════════════════════════════════════════════ */

const GENERAL_DONATION = {
  minPaise: 100,        // ₹1 — Razorpay's technical floor, no extra lower limit
  suggestedAmountsInr: [500, 1000, 2500, 5000],
};

/* GET /donation-config ────────────────────────────────────────────── */
app.get("/donation-config", (_req, res) => {
  res.json({
    success: true,
    min_inr: GENERAL_DONATION.minPaise / 100,
    suggested_amounts: GENERAL_DONATION.suggestedAmountsInr,
  });
});

/**
 * Records a captured one-time donation exactly once.
 * payments/{paymentId} is the idempotency key, so checkout verify and the
 * payment.captured / order.paid webhooks cannot each write their own entry.
 */
async function recordGeneralDonationCapture({ paymentId, orderId, amountPaise, method, source }) {
  const paymentRef = db.collection("payments").doc(paymentId);
  const donationRef = db.collection("general_donations").doc(orderId);

  return db.runTransaction(async (tx) => {
    const paymentSnap = await tx.get(paymentRef);
    if (paymentSnap.exists) {
      // Another caller (webhook or verify) already booked this payment
      return { alreadyRecorded: true };
    }

    const donationSnap = await tx.get(donationRef);
    if (!donationSnap.exists) {
      return { notAGeneralDonation: true };
    }

    const donation = donationSnap.data();
    // Trust the amount stored at order time; fall back to the webhook amount
    const capturedPaise = Number(donation.amountPaise || amountPaise || 0);

    tx.set(paymentRef, {
      paymentId,
      orderId,
      donationType: "general",
      amount: capturedPaise,
      currency: "INR",
      source,
      verifiedAt: FieldValue.serverTimestamp(),
    });

    // Defensive: payment doc missing but donation already captured (e.g. a
    // manual cleanup). Book the payment key, never re-run the side effects.
    if (donation.status === "captured") {
      return { alreadyRecorded: true };
    }

    tx.update(donationRef, {
      status: "captured",
      paymentId,
      method: method || donation.method || "",
      capturedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    return { alreadyRecorded: false };
  });
}

/**
 * If the order was created at Razorpay but the Firestore write did not land,
 * rebuild the donation doc from the payment notes so the webhook can still
 * record the money. Returns false for payments that are not general donations.
 */
async function seedGeneralDonationFromPaymentNotes(orderId, paymentEntity) {
  const donationRef = db.collection("general_donations").doc(orderId);
  const snap = await donationRef.get();
  if (snap.exists) return true;

  const notes = paymentEntity?.notes || {};
  if (notes.donation_type !== "general") return false;

  try {
    await donationRef.create({
      orderId,
      amountPaise: Number(paymentEntity?.amount || 0),
      name: notes.donor_name || "",
      email: notes.donor_email || "",
      contact: notes.donor_contact || "",
      status: "created",
      source: "webhook_seeded",
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  } catch (_err) {
    // A concurrent webhook delivery already seeded it — safe to continue
  }
  return true;
}

async function captureGeneralDonationFromWebhook(paymentEntity, source) {
  const orderId = paymentEntity?.order_id;
  const paymentId = paymentEntity?.id;
  if (!orderId || !paymentId) return { skipped: true };

  const seeded = await seedGeneralDonationFromPaymentNotes(orderId, paymentEntity);
  if (!seeded) return { notAGeneralDonation: true };

  return recordGeneralDonationCapture({
    paymentId,
    orderId,
    amountPaise: paymentEntity?.amount,
    method: paymentEntity?.method,
    source,
  });
}

async function markGeneralDonationFailed(orderId, paymentEntity) {
  const ref = db.collection("general_donations").doc(orderId);
  const snap = await ref.get();
  if (!snap.exists) return;
  // Webhooks can arrive out of order — never downgrade a captured donation
  if (snap.data().status === "captured") return;

  await ref.update({
    status: "failed",
    failureReason: paymentEntity?.error_description || "Payment failed",
    updatedAt: FieldValue.serverTimestamp(),
  });
}

/* POST /donate ────────────────────────────────────────────────────── */
/**
 * Creates a Razorpay order for a general one-time donation and stores the
 * donor details under general_donations/{orderId} before checkout opens.
 * No payment method is restricted, so Razorpay offers UPI, cards,
 * net banking and wallets.
 */
app.post("/donate", async (req, res) => {
  try {
    const { name, email, contact, amountInr } = req.body;

    if (!name || !email || !contact || amountInr === undefined || amountInr === null) {
      return res.status(400).json({ success: false, error: "Missing required fields: name, email, contact, amountInr" });
    }
    if (typeof name !== "string" || name.trim().length < 2 || name.trim().length > 100) {
      return res.status(400).json({ success: false, error: "Invalid name" });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: "Invalid email address" });
    }
    const normalizedContact = String(contact).replace(/\D/g, "");
    if (!/^[6-9]\d{9}$/.test(normalizedContact)) {
      return res.status(400).json({ success: false, error: "Invalid contact number (must be 10-digit Indian mobile)" });
    }

    const amountRupees = Number(amountInr);
    if (!Number.isFinite(amountRupees) || !Number.isInteger(amountRupees)) {
      return res.status(400).json({ success: false, error: "Amount must be a whole number in rupees" });
    }
    const amountPaise = amountRupees * 100;
    if (amountPaise < GENERAL_DONATION.minPaise) {
      return res.status(400).json({
        success: false,
        error: `Minimum donation is ₹${(GENERAL_DONATION.minPaise / 100).toLocaleString("en-IN")}`,
      });
    }

    const receipt = `awh_${Date.now()}`.slice(0, 40);
    const order = await razorpay.orders.create({
      amount: amountPaise,
      currency: "INR",
      receipt,
      notes: {
        donation_type: "general",
        donor_name: name.trim(),
        donor_email: email.toLowerCase().trim(),
        donor_contact: normalizedContact,
        org: "Animals With Humanity",
      },
    });

    // Doc ID is the Razorpay order ID — a retry can never create a second doc
    await db.collection("general_donations").doc(order.id).set({
      orderId: order.id,
      amountPaise,
      name: name.trim(),
      email: email.toLowerCase().trim(),
      contact: normalizedContact,
      status: "created",
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    log("info", "General donation intent stored", { orderId: order.id });

    res.json({
      success: true,
      order_id: order.id,
      amount_paise: amountPaise,
      amount_inr: amountRupees,
      razorpay_key: process.env.RAZORPAY_KEY_ID,
      prefill: {
        name: name.trim(),
        email: email.toLowerCase().trim(),
        contact: normalizedContact,
      },
    });
  } catch (err) {
    log("error", "create-general-donation error", { message: err.message });
    res.status(500).json({ success: false, error: "Failed to start donation. Please try again." });
  }
});

/* POST /verify-general-donation ───────────────────────────────────── */
/**
 * Called by the frontend right after Razorpay checkout succeeds.
 * The webhook is the authoritative backup; both funnel through the same
 * payments/{paymentId} transaction, so whichever lands second is a no-op.
 */
app.post("/verify-general-donation", async (req, res) => {
  try {
    const { razorpay_payment_id, razorpay_order_id, razorpay_signature } = req.body;

    if (!razorpay_payment_id || !razorpay_order_id || !razorpay_signature) {
      return res.status(400).json({ success: false, error: "Missing payment verification fields" });
    }

    const generatedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    const sigBuffer = Buffer.from(generatedSignature, "hex");
    const receivedBuffer = Buffer.from(razorpay_signature || "", "hex");
    const sigValid =
      sigBuffer.length === receivedBuffer.length &&
      crypto.timingSafeEqual(sigBuffer, receivedBuffer);

    if (!sigValid) {
      log("error", "General donation signature mismatch", { paymentId: razorpay_payment_id });
      return res.status(400).json({ success: false, error: "Payment verification failed" });
    }

    const donationSnap = await db.collection("general_donations").doc(razorpay_order_id).get();
    if (!donationSnap.exists) {
      return res.status(404).json({ success: false, error: "Donation order not found" });
    }

    const result = await recordGeneralDonationCapture({
      paymentId: razorpay_payment_id,
      orderId: razorpay_order_id,
      amountPaise: donationSnap.data().amountPaise,
      source: "checkout_verify",
    });

    log("info", "General donation verified", {
      paymentId: razorpay_payment_id,
      orderId: razorpay_order_id,
      reused: !!result.alreadyRecorded,
    });

    res.json({ success: true, message: result.alreadyRecorded ? "Payment already verified" : "Payment verified" });
  } catch (err) {
    log("error", "verify-general-donation error", { message: err.message });
    res.status(500).json({ success: false, error: "Verification failed" });
  }
});

/* POST /webhook ───────────────────────────────────────────────────── */
/**
 * Razorpay sends webhooks for all subscription lifecycle events.
 * This is the authoritative source for updating subscription status.
 *
 * Security: webhook secret is REQUIRED — the server refuses to start
 * without RAZORPAY_WEBHOOK_SECRET (validated at boot above).
 *
 * Idempotency: each webhook event is stored in /webhook_events/{eventId}.
 * Razorpay can retry events; we skip processing if the event_id is already
 * recorded.
 */
app.post("/webhook", async (req, res) => {
  try {
    const signature = req.headers["x-razorpay-signature"];
    if (!signature) {
      return res.status(400).json({ error: "Missing webhook signature" });
    }

    /* ── Verify webhook HMAC ──────────────────────────────────────── */
    const expectedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
      .update(req.body)           // req.body is raw Buffer here
      .digest("hex");

    const expected = Buffer.from(expectedSignature, "hex");
    const received = Buffer.from(signature, "hex");
    const valid =
      expected.length === received.length &&
      crypto.timingSafeEqual(expected, received);

    if (!valid) {
      log("error", "Invalid webhook signature");
      return res.status(400).json({ error: "Invalid webhook signature" });
    }

    const payload = JSON.parse(req.body.toString("utf8"));
    const { event, payload: data } = payload;

    /* ── Idempotency: use Razorpay's event ID ─────────────────────── */
    const eventId = payload.id || `${event}_${Date.now()}`;
    const eventRef = db.collection("webhook_events").doc(eventId);

    // create() fails atomically when the doc already exists. The previous
    // get()-then-set() left a window where two concurrent deliveries of the
    // same event (Razorpay retries while the first is still processing) both
    // passed the check and processed the payload twice.
    try {
      await eventRef.create({
        eventId,
        event,
        receivedAt: FieldValue.serverTimestamp(),
        processed: false,
      });
    } catch (createErr) {
      const alreadyExists =
        createErr?.code === 6 || /ALREADY_EXISTS/i.test(createErr?.message || "");
      if (!alreadyExists) throw createErr;
      log("info", "Duplicate webhook event ignored", { eventId, event });
      return res.json({ received: true }); // Always 200 to Razorpay
    }

    /* ── Process event ────────────────────────────────────────────── */
    await processWebhookEvent(event, data, eventRef);

    res.json({ received: true });
  } catch (err) {
    log("error", "webhook error", { message: err.message });
    // Return 200 anyway — returning 5xx causes Razorpay to retry endlessly
    // The event is already recorded so the retry will be deduplicated
    res.json({ received: true, warning: "Processing error logged" });
  }
});

async function processWebhookEvent(event, data, eventRef) {
  const subEntity = data?.subscription?.entity;
  const paymentEntity = data?.payment?.entity;
  const subId = subEntity?.id;
  const paymentId = paymentEntity?.id;

  try {
    switch (event) {

      case "subscription.activated": {
        if (!subId) break;
        const subRef = db.collection("subscriptions").doc(subId);
        const subSnap = await subRef.get();

        if (!subSnap.exists) {
          // Subscription created outside this server — seed a record
          log("info", "Creating subscription record from webhook", { subId });
          await subRef.set({
            subscriptionId: subId,
            status: "active",
            activatedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
            source: "webhook_seeded",
          });
        } else {
          await subRef.update({
            status: "active",
            activatedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }

        // Upsert subscriber record (one doc per donor email)
        const subData = subSnap.exists ? subSnap.data() : {};
        const donorEmail = subData.email || subEntity?.notes?.donor_email;
        if (donorEmail) {
          await db.collection("subscribers").doc(donorEmail).set(
            {
              email: donorEmail,
              name: subData.name || subEntity?.notes?.donor_name || "",
              contact: subData.contact || subEntity?.notes?.donor_contact || "",
              activeSubscriptions: FieldValue.increment(1),
              firstActivatedAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }

        log("info", "Subscription activated", { subId });
        // TODO: Send welcome email via SendGrid / AWS SES
        break;
      }

      case "subscription.charged": {
        if (!paymentId || !subId) break;

        // Idempotency: skip if this payment was already recorded
        const paymentRef = db.collection("payments").doc(paymentId);
        const paymentSnap = await paymentRef.get();
        if (paymentSnap.exists) {
          log("info", "Duplicate subscription.charged ignored", { paymentId });
          break;
        }

        await paymentRef.set({
          paymentId,
          subscriptionId: subId,
          amount: paymentEntity?.amount,
          currency: paymentEntity?.currency || "INR",
          source: "webhook_charged",
          chargedAt: FieldValue.serverTimestamp(),
        });

        await db.collection("subscriptions").doc(subId).update({
          lastPaymentId: paymentId,
          lastPaymentAt: FieldValue.serverTimestamp(),
          totalPayments: FieldValue.increment(1),
          updatedAt: FieldValue.serverTimestamp(),
        });

        log("info", "Subscription charged", { paymentId, subId });
        // TODO: Issue receipt email
        break;
      }

      case "subscription.cancelled": {
        if (!subId) break;
        await db.collection("subscriptions").doc(subId).update({
          status: "cancelled",
          cancelledAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });

        // Decrement active count on subscriber doc
        const subSnap = await db.collection("subscriptions").doc(subId).get();
        const donorEmail = subSnap.data()?.email;
        if (donorEmail) {
          await db.collection("subscribers").doc(donorEmail).update({
            activeSubscriptions: FieldValue.increment(-1),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }

        log("info", "Subscription cancelled", { subId });
        // TODO: Send farewell email
        break;
      }

      case "subscription.halted": {
        if (!subId) break;
        await db.collection("subscriptions").doc(subId).update({
          status: "halted",
          haltedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        log("info", "Subscription halted", { subId });
        // TODO: Notify donor to update payment method
        break;
      }

      case "subscription.paused": {
        if (!subId) break;
        await db.collection("subscriptions").doc(subId).update({
          status: "paused",
          pausedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        break;
      }

      case "subscription.resumed": {
        if (!subId) break;
        await db.collection("subscriptions").doc(subId).update({
          status: "active",
          resumedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        break;
      }

      case "payment.captured":
      case "order.paid": {
        // Ticket-booking pattern: webhook is the backup for checkout verify.
        // order.paid and payment.captured both mean money was captured.
        // Subscription charges also emit these; capture no-ops unless notes.campaign
        // or a donations/{orderId} doc identifies a fundraiser payment.
        const orderEntity = data?.order?.entity;
        const capturePayment = paymentEntity || null;
        const orderId = capturePayment?.order_id || orderEntity?.id;
        const capturePaymentId = capturePayment?.id || paymentId;
        if (!capturePaymentId || !orderId) break;

        const captureEntity =
          capturePayment || { id: capturePaymentId, order_id: orderId, amount: orderEntity?.amount_paid, notes: orderEntity?.notes };
        const captureSource = event === "order.paid" ? "webhook_order_paid" : "webhook_captured";

        const result = await captureFundraiserFromWebhook(captureEntity, captureSource);
        if (result.notADonation || result.skipped) {
          // Not a campaign donation — try the one-time donation ledger before
          // giving up. Shares the same payments/{paymentId} idempotency key, so
          // order.paid and payment.captured for one payment book it only once.
          const generalResult = await captureGeneralDonationFromWebhook(captureEntity, captureSource);
          if (generalResult.notAGeneralDonation || generalResult.skipped) {
            log("info", `${event} ignored (not a tracked donation order)`, { paymentId: capturePaymentId, orderId });
          } else {
            log("info", "General donation captured", {
              paymentId: capturePaymentId,
              orderId,
              event,
              reused: !!generalResult.alreadyRecorded,
            });
          }
        } else {
          log("info", "Fundraiser payment captured", {
            paymentId: capturePaymentId,
            orderId,
            event,
            reused: !!result.alreadyRecorded,
          });
        }
        break;
      }

      case "payment.failed": {
        const orderId = paymentEntity?.order_id;
        if (!orderId) break;
        const donationRef = db.collection("donations").doc(orderId);
        const donationSnap = await donationRef.get();
        if (!donationSnap.exists) {
          // Not a campaign order — it may be a general one-time donation
          await markGeneralDonationFailed(orderId, paymentEntity);
          break;
        }
        if (donationSnap.data().status === "captured") break;
        await donationRef.update({
          status: "failed",
          failureReason: paymentEntity?.error_description || "Payment failed",
          updatedAt: FieldValue.serverTimestamp(),
        });
        log("info", "Fundraiser payment failed", { orderId, paymentId });
        break;
      }

      default:
        log("info", "Unhandled webhook event", { event });
    }

    // Mark event as processed
    await eventRef.update({ processed: true, processedAt: FieldValue.serverTimestamp() });
  } catch (err) {
    log("error", "processWebhookEvent error", { event, message: err.message });
    await eventRef.update({ processingError: err.message });
    throw err; // Let the caller handle the 200 response
  }
}

/* ══════════════════════════════════════════════════════════════════════
   PALTU CMS — animals for adoption + adoption camps

   Isolated from payments: new collections only, GET+POST only, no change
   to subscription / donation / webhook behaviour.

   Public reads (no password):
     GET  /paltu/animals
     GET  /paltu/camps

   Admin writes (header X-Paltu-Admin = PALTU_ADMIN_PASSWORD):
     POST /paltu/admin/login
     GET  /paltu/admin/animals
     GET  /paltu/admin/camps
     POST /paltu/admin/animals
     POST /paltu/admin/animals/:id/update
     POST /paltu/admin/animals/:id/delete
     POST /paltu/admin/camps
     POST /paltu/admin/camps/:id/update
     POST /paltu/admin/camps/:id/delete
══════════════════════════════════════════════════════════════════════ */

const PALTU_ANIMALS = "paltu_animals";
const PALTU_CAMPS = "paltu_camps";
const PALTU_IMAGE_MAX = 1.5 * 1024 * 1024; // 1.5MB after client compression

const PALTU_SEED_ANIMALS = [

];

const PALTU_SEED_CAMPS = [
  
];

function paltuAdminConfigured() {
  return typeof process.env.PALTU_ADMIN_PASSWORD === "string" && process.env.PALTU_ADMIN_PASSWORD.length > 0;
}

function paltuPasswordOk(provided) {
  const configured = process.env.PALTU_ADMIN_PASSWORD || "";
  const a = Buffer.from(String(configured));
  const b = Buffer.from(String(provided || ""));
  // WHY: timingSafeEqual throws if lengths differ — check first, then compare.
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function requirePaltuAdmin(req, res, next) {
  if (!paltuAdminConfigured()) {
    return res.status(503).json({
      success: false,
      error: "Admin is not set up yet. Ask the tech volunteer to add PALTU_ADMIN_PASSWORD on the server.",
    });
  }
  if (!paltuPasswordOk(req.get("X-Paltu-Admin"))) {
    return res.status(401).json({ success: false, error: "Wrong password. Try again." });
  }
  next();
}

function clipText(value, max, fallback = "") {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, max);
}

function asBool(value) {
  return value === true || value === "true" || value === "yes" || value === "on";
}

function validPaltuImage(image) {
  if (image == null || image === "") return { ok: true, image: "" };
  if (typeof image !== "string") return { ok: false, error: "Photo could not be saved. Try a smaller JPG or PNG." };
  const trimmed = image.trim();
  if (!trimmed) return { ok: true, image: "" };
  if (trimmed.length > PALTU_IMAGE_MAX) {
    return { ok: false, error: "That photo is too large. Please pick a smaller picture." };
  }
  const isData = /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(trimmed);
  const isHttp = /^https?:\/\//i.test(trimmed);
  const isLocal = /^assets\/[A-Za-z0-9._\-\/]+$/i.test(trimmed);
  if (!isData && !isHttp && !isLocal) {
    return { ok: false, error: "Please use a JPG, PNG, or WEBP photo." };
  }
  return { ok: true, image: trimmed };
}

function monthFromIso(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return "";
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const m = Number(iso.slice(5, 7));
  return months[m - 1] || "";
}

function dayFromIso(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return "";
  return String(Number(iso.slice(8, 10)));
}

function normalizeAnimal(body, existing) {
  const name = clipText(body.name, 80);
  if (!name) return { ok: false, error: "Please add the animal's name." };

  const type = clipText(body.type || body.species, 40, "Dog").toLowerCase();
  const isCat = type.includes("cat");
  const breed = clipText(body.breed, 40, "Indie");
  const species = clipText(body.species, 60, `${isCat ? "Cat" : "Dog"} · ${breed}`);

  const genderRaw = clipText(body.gender, 20, "Male");
  const gender = /female/i.test(genderRaw) ? "Female" : "Male";

  const imageCheck = validPaltuImage(body.image !== undefined ? body.image : existing?.image);
  if (!imageCheck.ok) return imageCheck;

  return {
    ok: true,
    data: {
      name,
      species,
      type: isCat ? "Cat" : "Dog",
      breed,
      age: clipText(body.age, 40, existing?.age || ""),
      gender,
      temperament: clipText(body.temperament, 240, existing?.temperament || ""),
      image: imageCheck.image,
      vaccinated: asBool(body.vaccinated),
      sterilized: asBool(body.sterilized),
      notes: clipText(body.notes, 500, ""),
      adopted: asBool(body.adopted),
    },
  };
}

function normalizeCamp(body, existing) {
  const title = clipText(body.title, 120);
  if (!title) return { ok: false, error: "Please add a name for the camp." };

  const dateType = clipText(body.dateType, 20, existing?.dateType || "once") === "recurring" ? "recurring" : "once";
  const date = clipText(body.date, 20, "");
  let month = clipText(body.month, 20, "");
  let day = clipText(body.day, 20, "");
  if (dateType === "once" && date) {
    month = month || monthFromIso(date);
    day = day || dayFromIso(date);
  }
  if (!month || !day) {
    return { ok: false, error: "Please say when the camp is (a date, or something like Every / 3rd Sun)." };
  }

  const location = clipText(body.location, 160);
  if (!location) return { ok: false, error: "Please add where the camp will be." };

  const description = clipText(body.description, 400);
  if (!description) return { ok: false, error: "Please add a short description of the camp." };

  const link = clipText(body.link, 300, "");
  if (link && !/^https?:\/\//i.test(link)) {
    return { ok: false, error: "The details link should start with https://" };
  }

  const imageCheck = validPaltuImage(body.image !== undefined ? body.image : existing?.image);
  if (!imageCheck.ok) return imageCheck;

  return {
    ok: true,
    data: {
      title,
      organizer: clipText(body.organizer, 80, "AWH — Paltu"),
      dateType,
      date,
      month,
      day,
      location,
      description,
      link,
      image: imageCheck.image,
      hidden: asBool(body.hidden),
    },
  };
}

function serializeTimestamp(value) {
  if (!value) return null;
  if (typeof value.toDate === "function") return value.toDate().toISOString();
  return value;
}

function serializeDoc(doc) {
  const data = doc.data() || {};
  const out = { id: doc.id, ...data };
  if (out.createdAt) out.createdAt = serializeTimestamp(out.createdAt);
  if (out.updatedAt) out.updatedAt = serializeTimestamp(out.updatedAt);
  return out;
}

function isPastOnceCamp(camp) {
  if (camp.dateType === "recurring") return false;
  if (!camp.date || !/^\d{4}-\d{2}-\d{2}$/.test(camp.date)) return false;
  const today = new Date();
  const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  return camp.date < ymd;
}

async function seedPaltuIfEmpty() {
  // WHY: create() is atomic — two first-time page loads cannot both seed
  // and duplicate Bruno / camp listings.
  const seedLock = db.collection("paltu_meta").doc("seed");
  try {
    await seedLock.create({ startedAt: FieldValue.serverTimestamp() });
  } catch (_err) {
    return;
  }

  try {
    const [animalsSnap, campsSnap] = await Promise.all([
      db.collection(PALTU_ANIMALS).limit(1).get(),
      db.collection(PALTU_CAMPS).limit(1).get(),
    ]);

    if (animalsSnap.empty) {
      const batch = db.batch();
      PALTU_SEED_ANIMALS.forEach((animal, i) => {
        const ref = db.collection(PALTU_ANIMALS).doc();
        batch.set(ref, {
          ...animal,
          sortOrder: i,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      });
      await batch.commit();
    }

    if (campsSnap.empty) {
      const batch = db.batch();
      PALTU_SEED_CAMPS.forEach((camp, i) => {
        const ref = db.collection(PALTU_CAMPS).doc();
        batch.set(ref, {
          ...camp,
          sortOrder: i,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      });
      await batch.commit();
    }
  } catch (err) {
    // WHY: if seeding fails, drop the lock so a later request can retry.
    await seedLock.delete().catch(() => {});
    throw err;
  }
}

function sortAnimals(list) {
  return list.sort((a, b) => {
    if (!!a.adopted !== !!b.adopted) return a.adopted ? 1 : -1;
    return (a.sortOrder || 0) - (b.sortOrder || 0) || String(a.name || "").localeCompare(String(b.name || ""));
  });
}

function sortCamps(list) {
  return list.sort((a, b) => {
    const aPast = isPastOnceCamp(a);
    const bPast = isPastOnceCamp(b);
    if (aPast !== bPast) return aPast ? 1 : -1;
    if (a.date && b.date) return String(a.date).localeCompare(String(b.date));
    return (a.sortOrder || 0) - (b.sortOrder || 0);
  });
}

/* POST /paltu/admin/login ─────────────────────────────────────────── */
app.post("/paltu/admin/login", (req, res) => {
  if (!paltuAdminConfigured()) {
    return res.status(503).json({
      success: false,
      error: "Admin is not set up yet. Ask the tech volunteer to add PALTU_ADMIN_PASSWORD on the server.",
    });
  }
  const password = req.body?.password || req.get("X-Paltu-Admin") || "";
  if (!paltuPasswordOk(password)) {
    return res.status(401).json({ success: false, error: "Wrong password. Try again." });
  }
  res.json({ success: true });
});

/* GET /paltu/history ──────────────────────────────────────────────── */
app.get("/paltu/history", async (_req, res) => {
  try {
    const snap = await db.collection("paltu_meta").doc("impact").get();
    const historicalAdoptions = snap.exists ? asCount(snap.data().historicalAdoptions) : 0;
    res.json({ success: true, historicalAdoptions });
  } catch (err) {
    log("error", "paltu-history error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not load the older adoption count." });
  }
});

/* POST /paltu/admin/history ───────────────────────────────────────── */
app.post("/paltu/admin/history", requirePaltuAdmin, async (req, res) => {
  try {
    const historicalAdoptions = asCount(req.body && req.body.historicalAdoptions);
    await db.collection("paltu_meta").doc("impact").set({
      historicalAdoptions,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    res.json({ success: true, historicalAdoptions });
  } catch (err) {
    log("error", "paltu-history-save error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not save the older adoption count." });
  }
});

/* GET /paltu/animals ──────────────────────────────────────────────── */
app.get("/paltu/animals", async (_req, res) => {
  try {
    await seedPaltuIfEmpty();
    const snap = await db.collection(PALTU_ANIMALS).get();
    const allAnimals = sortAnimals(snap.docs.map(serializeDoc));
    const animals = allAnimals.filter((a) => !a.adopted);
    res.json({
      success: true,
      animals,
      availableCount: animals.length,
      adoptedCount: allAnimals.filter((a) => a.adopted).length,
    });
  } catch (err) {
    log("error", "paltu-animals error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not load animals right now." });
  }
});

/* GET /paltu/camps ────────────────────────────────────────────────── */
app.get("/paltu/camps", async (_req, res) => {
  try {
    await seedPaltuIfEmpty();
    const snap = await db.collection(PALTU_CAMPS).get();
    const camps = sortCamps(snap.docs.map(serializeDoc)).filter((c) => !c.hidden && !isPastOnceCamp(c));
    res.json({ success: true, camps });
  } catch (err) {
    log("error", "paltu-camps error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not load camps right now." });
  }
});

/* GET /paltu/admin/animals ────────────────────────────────────────── */
app.get("/paltu/admin/animals", requirePaltuAdmin, async (_req, res) => {
  try {
    await seedPaltuIfEmpty();
    const snap = await db.collection(PALTU_ANIMALS).get();
    res.json({ success: true, animals: sortAnimals(snap.docs.map(serializeDoc)) });
  } catch (err) {
    log("error", "paltu-admin-animals error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not load animals right now." });
  }
});

/* GET /paltu/admin/camps ──────────────────────────────────────────── */
app.get("/paltu/admin/camps", requirePaltuAdmin, async (_req, res) => {
  try {
    await seedPaltuIfEmpty();
    const snap = await db.collection(PALTU_CAMPS).get();
    res.json({ success: true, camps: sortCamps(snap.docs.map(serializeDoc)) });
  } catch (err) {
    log("error", "paltu-admin-camps error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not load camps right now." });
  }
});

async function storePaltuPhoto(image, folder) {
  if (!image || !/^data:/i.test(image)) return { ok: true, image: image || "" };
  const uploaded = await uploadImage({ dataUrl: image, folder });
  if (!uploaded.ok) {
    log("error", "paltu-image-upload error", { message: uploaded.detail || uploaded.error });
    return { ok: false, status: uploaded.status || 500, error: uploaded.error };
  }
  return { ok: true, image: uploaded.url, uploaded: true };
}

async function removePaltuPhoto(url) {
  if (!url) return;
  const removed = await deleteImageByUrl(url, { prefix: "paltu/" });
  if (removed && removed.ok === false) {
    log("error", "paltu-image-delete error", { message: removed.error || "delete failed" });
  }
}

/* POST /paltu/admin/animals ───────────────────────────────────────── */
app.post("/paltu/admin/animals", requirePaltuAdmin, async (req, res) => {
  try {
    const parsed = normalizeAnimal(req.body || {}, null);
    if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });

    const ref = db.collection(PALTU_ANIMALS).doc();
    const photo = await storePaltuPhoto(parsed.data.image, "paltu/animals");
    if (!photo.ok) return res.status(photo.status).json({ success: false, error: photo.error });

    try {
      await ref.set({
        ...parsed.data,
        image: photo.image,
        sortOrder: Date.now(),
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    } catch (err) {
      if (photo.uploaded) await removePaltuPhoto(photo.image);
      throw err;
    }

    const snap = await ref.get();
    log("info", "Paltu animal created", { id: ref.id });
    res.json({ success: true, animal: serializeDoc(snap) });
  } catch (err) {
    log("error", "paltu-create-animal error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not save the animal. Please try again." });
  }
});

/* POST /paltu/admin/animals/:id/update ────────────────────────────── */
app.post("/paltu/admin/animals/:id/update", requirePaltuAdmin, async (req, res) => {
  try {
    const ref = db.collection(PALTU_ANIMALS).doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: "That animal was not found." });

    const parsed = normalizeAnimal(req.body || {}, snap.data());
    if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });

    const previousImage = snap.data().image || "";
    const photo = await storePaltuPhoto(parsed.data.image, "paltu/animals");
    if (!photo.ok) return res.status(photo.status).json({ success: false, error: photo.error });

    try {
      await ref.update({
        ...parsed.data,
        image: photo.image,
        updatedAt: FieldValue.serverTimestamp(),
      });
    } catch (err) {
      if (photo.uploaded) await removePaltuPhoto(photo.image);
      throw err;
    }
    if (previousImage !== photo.image) await removePaltuPhoto(previousImage);

    const updated = await ref.get();
    log("info", "Paltu animal updated", { id: ref.id });
    res.json({ success: true, animal: serializeDoc(updated) });
  } catch (err) {
    log("error", "paltu-update-animal error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not update the animal. Please try again." });
  }
});

/* POST /paltu/admin/animals/:id/delete ────────────────────────────── */
app.post("/paltu/admin/animals/:id/delete", requirePaltuAdmin, async (req, res) => {
  try {
    const ref = db.collection(PALTU_ANIMALS).doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: "That animal was not found." });
    const previousImage = snap.data().image || "";
    await ref.delete();
    await removePaltuPhoto(previousImage);
    log("info", "Paltu animal deleted", { id: ref.id });
    res.json({ success: true });
  } catch (err) {
    log("error", "paltu-delete-animal error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not remove the animal. Please try again." });
  }
});

/* POST /paltu/admin/camps ─────────────────────────────────────────── */
app.post("/paltu/admin/camps", requirePaltuAdmin, async (req, res) => {
  try {
    const parsed = normalizeCamp(req.body || {}, null);
    if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });

    const ref = db.collection(PALTU_CAMPS).doc();
    const photo = await storePaltuPhoto(parsed.data.image, "paltu/camps");
    if (!photo.ok) return res.status(photo.status).json({ success: false, error: photo.error });

    try {
      await ref.set({
        ...parsed.data,
        image: photo.image,
        sortOrder: Date.now(),
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    } catch (err) {
      if (photo.uploaded) await removePaltuPhoto(photo.image);
      throw err;
    }

    const snap = await ref.get();
    log("info", "Paltu camp created", { id: ref.id });
    res.json({ success: true, camp: serializeDoc(snap) });
  } catch (err) {
    log("error", "paltu-create-camp error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not save the camp. Please try again." });
  }
});

/* POST /paltu/admin/camps/:id/update ──────────────────────────────── */
app.post("/paltu/admin/camps/:id/update", requirePaltuAdmin, async (req, res) => {
  try {
    const ref = db.collection(PALTU_CAMPS).doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: "That camp was not found." });

    const parsed = normalizeCamp(req.body || {}, snap.data());
    if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });

    const previousImage = snap.data().image || "";
    const photo = await storePaltuPhoto(parsed.data.image, "paltu/camps");
    if (!photo.ok) return res.status(photo.status).json({ success: false, error: photo.error });

    try {
      await ref.update({
        ...parsed.data,
        image: photo.image,
        updatedAt: FieldValue.serverTimestamp(),
      });
    } catch (err) {
      if (photo.uploaded) await removePaltuPhoto(photo.image);
      throw err;
    }
    if (previousImage !== photo.image) await removePaltuPhoto(previousImage);

    const updated = await ref.get();
    log("info", "Paltu camp updated", { id: ref.id });
    res.json({ success: true, camp: serializeDoc(updated) });
  } catch (err) {
    log("error", "paltu-update-camp error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not update the camp. Please try again." });
  }
});

/* POST /paltu/admin/camps/:id/delete ──────────────────────────────── */
app.post("/paltu/admin/camps/:id/delete", requirePaltuAdmin, async (req, res) => {
  try {
    const ref = db.collection(PALTU_CAMPS).doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: "That camp was not found." });
    const previousImage = snap.data().image || "";
    await ref.delete();
    await removePaltuPhoto(previousImage);
    log("info", "Paltu camp deleted", { id: ref.id });
    res.json({ success: true });
  } catch (err) {
    log("error", "paltu-delete-camp error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not remove the camp. Please try again." });
  }
});

/* ══════════════════════════════════════════════════════════════════════
   ON-FIELD UNIT — daily rescues, stats, stories, bills, help offers

   Isolated from payments. GET+POST only. Photos go through image-store.js.
   Firestore stores the Cloudinary link.

   Public:
     GET  /ofu/settings
     GET  /ofu/rescues
     GET  /ofu/stats
     GET  /ofu/testimonials
     GET  /ofu/reports
     POST /ofu/help

   Admin (header X-Ofu-Admin = OFU_ADMIN_PASSWORD):
     POST /ofu/admin/login
     GET/POST settings, rescues, stats, testimonials, reports, help
══════════════════════════════════════════════════════════════════════ */

const OFU_SETTINGS = "ofu_settings";
const OFU_RESCUES = "ofu_rescues";
const OFU_STATS = "ofu_stats";
const OFU_TESTIMONIALS = "ofu_testimonials";
const OFU_REPORTS = "ofu_reports";
const OFU_HELP = "ofu_help";
const OFU_JOIN_FORM = "https://docs.google.com/forms/d/e/1FAIpQLSdw9TPtZ4GVAThKbtRScrEdu7NfwyBP6gtl4pspZbHU1brrNQ/viewform";
const OFU_HELP_TYPES = ["vehicle_donate", "vehicle_lend", "drive", "join_rescue"];
const OFU_STATUSES = ["rescued", "treating", "recovered"];

function ofuAdminConfigured() {
  return typeof process.env.OFU_ADMIN_PASSWORD === "string" && process.env.OFU_ADMIN_PASSWORD.length > 0;
}

function ofuPasswordOk(provided) {
  const configured = process.env.OFU_ADMIN_PASSWORD || "";
  const a = Buffer.from(String(configured));
  const b = Buffer.from(String(provided || ""));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function requireOfuAdmin(req, res, next) {
  if (!ofuAdminConfigured()) {
    return res.status(503).json({
      success: false,
      error: "Admin is not set up yet. Ask the tech volunteer to add OFU_ADMIN_PASSWORD on the server.",
    });
  }
  if (!ofuPasswordOk(req.get("X-Ofu-Admin"))) {
    return res.status(401).json({ success: false, error: "Wrong password. Try again." });
  }
  next();
}

function todayInIndia() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
}

function isIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function addDaysIso(iso, days) {
  const parsed = new Date(`${iso}T00:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

function asCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(100000, Math.round(n));
}

function phoneDigits(value) {
  return String(value || "").replace(/\D/g, "").slice(0, 13);
}

async function storeOfuPhoto(image, folder) {
  if (!image || !/^data:/i.test(image)) return { ok: true, image: image || "" };
  const uploaded = await uploadImage({ dataUrl: image, folder });
  if (!uploaded.ok) {
    log("error", "ofu-image-upload error", { message: uploaded.detail || uploaded.error });
    return { ok: false, status: uploaded.status || 500, error: uploaded.error };
  }
  return { ok: true, image: uploaded.url, uploaded: true };
}

async function removeOfuPhoto(url) {
  if (!url) return;
  const removed = await deleteImageByUrl(url, { prefix: "ofu/" });
  if (removed && removed.ok === false) {
    log("error", "ofu-image-delete error", { message: removed.error || "delete failed" });
  }
}

async function ensureOfuSettings() {
  const ref = db.collection(OFU_SETTINGS).doc("main");
  let snap = await ref.get();
  if (!snap.exists) {
    try {
      await ref.create({
        emergencyPhone: "7067322053",
        joinFormUrl: OFU_JOIN_FORM,
        updatedAt: FieldValue.serverTimestamp(),
      });
    } catch (_err) {
      // WHY: two first visits can both try to create the one settings doc.
    }
    snap = await ref.get();
  }
  return { id: "main", ...(snap.data() || {}) };
}

function normalizeRescue(body, existing) {
  const title = clipText(body.title, 120);
  if (!title) return { ok: false, error: "Please add a short title for this rescue." };
  const date = clipText(body.date, 10, "");
  if (!isIsoDate(date)) return { ok: false, error: "Please pick the date of the rescue." };
  const location = clipText(body.location, 120);
  if (!location) return { ok: false, error: "Please add where this happened." };
  const summary = clipText(body.summary, 800);
  if (!summary) return { ok: false, error: "Please write what happened." };
  const status = OFU_STATUSES.includes(body.status) ? body.status : "rescued";
  const beforeCheck = validPaltuImage(body.beforeImage !== undefined ? body.beforeImage : existing?.beforeImage);
  if (!beforeCheck.ok) return beforeCheck;
  const afterCheck = validPaltuImage(body.afterImage !== undefined ? body.afterImage : existing?.afterImage);
  if (!afterCheck.ok) return afterCheck;
  return {
    ok: true,
    data: {
      title,
      date,
      location,
      summary,
      status,
      cruelty: asBool(body.cruelty),
      beforeImage: beforeCheck.image,
      afterImage: afterCheck.image,
      hidden: asBool(body.hidden),
    },
  };
}

function normalizeStat(body) {
  const periodType = body.periodType === "week" ? "week" : body.periodType === "month" ? "month" : "";
  if (!periodType) return { ok: false, error: "Please choose week or month." };
  const label = clipText(body.label, 60);
  if (!label) return { ok: false, error: "Please name this period, for example October 2026 or 6–12 Oct." };
  const startDate = clipText(body.startDate, 10, "");
  if (startDate && !isIsoDate(startDate)) return { ok: false, error: "The start date does not look right." };
  return {
    ok: true,
    data: {
      periodType,
      label,
      startDate,
      rescues: asCount(body.rescues),
      treated: asCount(body.treated),
      recovered: asCount(body.recovered),
      cruelty: asCount(body.cruelty),
      note: clipText(body.note, 240, ""),
      hidden: asBool(body.hidden),
    },
  };
}

function normalizeTestimonial(body, existing) {
  const name = clipText(body.name, 80);
  if (!name) return { ok: false, error: "Please add the person's name." };
  const quote = clipText(body.quote, 600);
  if (!quote) return { ok: false, error: "Please add what they said." };
  const imageCheck = validPaltuImage(body.image !== undefined ? body.image : existing?.image);
  if (!imageCheck.ok) return imageCheck;
  return {
    ok: true,
    data: {
      name,
      role: clipText(body.role, 80, ""),
      quote,
      image: imageCheck.image,
      hidden: asBool(body.hidden),
    },
  };
}

function normalizeReport(body, existing) {
  const title = clipText(body.title, 120);
  if (!title) return { ok: false, error: "Please add a title." };
  const date = clipText(body.date, 10, "");
  if (!isIsoDate(date)) return { ok: false, error: "Please pick the date." };
  const kind = body.kind === "bill" ? "bill" : "report";
  const summary = clipText(body.summary, 800);
  if (!summary) return { ok: false, error: "Please add a short description." };
  const link = clipText(body.link, 300, "");
  if (link && !/^https?:\/\//i.test(link)) return { ok: false, error: "The link should start with https://" };
  const imageCheck = validPaltuImage(body.image !== undefined ? body.image : existing?.image);
  if (!imageCheck.ok) return imageCheck;
  const amountRaw = clipText(String(body.amount ?? ""), 20, "");
  const amount = amountRaw.replace(/[^\d.]/g, "").slice(0, 12);
  return {
    ok: true,
    data: {
      title,
      date,
      kind,
      summary,
      amount,
      link,
      image: imageCheck.image,
      hidden: asBool(body.hidden),
    },
  };
}

function normalizeHelp(body) {
  const name = clipText(body.name, 80);
  if (!name) return { ok: false, error: "Please add your name." };
  const phone = phoneDigits(body.phone);
  if (phone.length < 10) return { ok: false, error: "Please add a phone number we can call." };
  if (!OFU_HELP_TYPES.includes(body.helpType)) {
    return { ok: false, error: "Please choose how you want to help." };
  }
  const scheduleType = ["single", "range", "multiple", "recurring"].includes(body.scheduleType) ? body.scheduleType : "";
  if (!scheduleType) return { ok: false, error: "Please choose the days you can help." };

  const today = todayInIndia();
  const latest = addDaysIso(today, 366);
  const dates = Array.isArray(body.dates) ? body.dates.map((d) => clipText(String(d), 10, "")).filter(isIsoDate) : [];
  const uniqueDates = [...new Set(dates)].sort();
  let startDate = clipText(body.startDate, 10, "");
  let endDate = clipText(body.endDate, 10, "");
  let weekdays = Array.isArray(body.weekdays) ? body.weekdays.map(Number).filter((n) => n >= 0 && n <= 6) : [];
  weekdays = [...new Set(weekdays)].sort((a, b) => a - b);

  function inWindow(iso) {
    return iso >= today && iso <= latest;
  }

  if (scheduleType === "single") {
    if (uniqueDates.length !== 1 || !inWindow(uniqueDates[0])) {
      return { ok: false, error: "Please pick one upcoming day." };
    }
    startDate = "";
    endDate = "";
    weekdays = [];
  } else if (scheduleType === "range") {
    if (!isIsoDate(startDate) || !isIsoDate(endDate) || endDate < startDate) {
      return { ok: false, error: "Please pick a start day and an end day." };
    }
    if (!inWindow(startDate) || !inWindow(endDate) || endDate > addDaysIso(startDate, 62)) {
      return { ok: false, error: "Please choose a range within the next year, up to two months long." };
    }
    weekdays = [];
  } else if (scheduleType === "multiple") {
    if (uniqueDates.length < 1 || uniqueDates.length > 31 || uniqueDates.some((d) => !inWindow(d))) {
      return { ok: false, error: "Please pick up to 31 upcoming days." };
    }
    startDate = "";
    endDate = "";
    weekdays = [];
  } else {
    if (!weekdays.length) return { ok: false, error: "Please choose which days of the week you can help." };
    uniqueDates.length = 0;
    startDate = "";
    endDate = "";
  }

  return {
    ok: true,
    data: {
      name,
      phone,
      helpType: body.helpType,
      scheduleType,
      dates: scheduleType === "single" || scheduleType === "multiple" ? uniqueDates : [],
      startDate: scheduleType === "range" ? startDate : "",
      endDate: scheduleType === "range" ? endDate : "",
      weekdays: scheduleType === "recurring" ? weekdays : [],
      note: clipText(body.note, 500, ""),
      status: "new",
    },
  };
}

function normalizeSettings(body) {
  const phone = phoneDigits(body.emergencyPhone);
  if (phone.length < 10) return { ok: false, error: "Please add the emergency phone number." };
  const joinFormUrl = clipText(body.joinFormUrl, 400, "");
  if (joinFormUrl && !/^https?:\/\//i.test(joinFormUrl)) {
    return { ok: false, error: "The join form link should start with https://" };
  }
  const data = { emergencyPhone: phone, joinFormUrl };
  if (body.historicalRescues !== undefined && body.historicalRescues !== "") {
    data.historicalRescues = asCount(body.historicalRescues);
  }
  return { ok: true, data };
}

async function writeOfuDoc(ref, data, isCreate) {
  const payload = {
    ...data,
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (isCreate) {
    payload.createdAt = FieldValue.serverTimestamp();
    payload.sortOrder = Date.now();
    await ref.set(payload);
  } else {
    await ref.update(payload);
  }
}

/* GET /ofu/settings ───────────────────────────────────────────────── */
app.get("/ofu/settings", async (_req, res) => {
  try {
    const settings = await ensureOfuSettings();
    res.json({
      success: true,
      settings: {
        emergencyPhone: settings.emergencyPhone || "7067322053",
        joinFormUrl: settings.joinFormUrl || "",
      },
    });
  } catch (err) {
    log("error", "ofu-settings error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not load the On-Field Unit right now." });
  }
});

/* GET /ofu/rescues ────────────────────────────────────────────────── */
app.get("/ofu/rescues", async (_req, res) => {
  try {
    const snap = await db.collection(OFU_RESCUES).get();
    const rescues = snap.docs
      .map(serializeDoc)
      .filter((item) => !item.hidden)
      .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
    res.json({ success: true, rescues });
  } catch (err) {
    log("error", "ofu-rescues error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not load rescues right now." });
  }
});

function weekStartMonday(iso) {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  const weekday = date.getUTCDay();
  const offset = weekday === 0 ? -6 : 1 - weekday;
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function monthBounds(iso) {
  const [year, month] = iso.split("-").map(Number);
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const prefix = iso.slice(0, 7);
  return [`${prefix}-01`, `${prefix}-${String(last).padStart(2, "0")}`];
}

function countRescues(rescues, start, end) {
  const rows = rescues.filter((item) => item.date >= start && item.date <= end);
  return {
    rescues: rows.length,
    treated: rows.filter((item) => item.status === "treating").length,
    recovered: rows.filter((item) => item.status === "recovered").length,
    cruelty: rows.filter((item) => item.cruelty === true).length,
  };
}

/* GET /ofu/stats ──────────────────────────────────────────────────── */
/* Counts come from each rescue's date. Week and month are not entered by hand. */
app.get("/ofu/stats", async (_req, res) => {
  try {
    const snap = await db.collection(OFU_RESCUES).get();
    const rescues = snap.docs.map(serializeDoc).filter((item) => !item.hidden && isIsoDate(item.date));
    const today = todayInIndia();
    const weekStart = weekStartMonday(today);
    const weekEnd = addDaysIso(weekStart, 6);
    const [monthStart, monthEnd] = monthBounds(today);
    const note = "Counted from the date on each rescue.";
    const stats = [
      { id: "today", periodType: "day", label: "Today", startDate: today, ...countRescues(rescues, today, today), note },
      { id: "week", periodType: "week", label: "This week", startDate: weekStart, ...countRescues(rescues, weekStart, weekEnd), note },
      { id: "month", periodType: "month", label: "This month", startDate: monthStart, ...countRescues(rescues, monthStart, monthEnd), note },
    ];
    res.json({ success: true, stats });
  } catch (err) {
    log("error", "ofu-stats error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not load the numbers right now." });
  }
});

/* GET /ofu/testimonials ───────────────────────────────────────────── */
app.get("/ofu/testimonials", async (_req, res) => {
  try {
    const snap = await db.collection(OFU_TESTIMONIALS).get();
    const testimonials = snap.docs.map(serializeDoc).filter((item) => !item.hidden);
    res.json({ success: true, testimonials });
  } catch (err) {
    log("error", "ofu-testimonials error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not load stories right now." });
  }
});

/* GET /ofu/reports ────────────────────────────────────────────────── */
app.get("/ofu/reports", async (_req, res) => {
  try {
    const snap = await db.collection(OFU_REPORTS).get();
    const reports = snap.docs
      .map(serializeDoc)
      .filter((item) => !item.hidden)
      .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
    res.json({ success: true, reports });
  } catch (err) {
    log("error", "ofu-reports error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not load reports right now." });
  }
});

/* POST /ofu/help ──────────────────────────────────────────────────── */
app.post("/ofu/help", async (req, res) => {
  try {
    const parsed = normalizeHelp(req.body || {});
    if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });
    const ref = db.collection(OFU_HELP).doc();
    await ref.set({
      ...parsed.data,
      createdAt: FieldValue.serverTimestamp(),
    });
    log("info", "OFU help offer", { id: ref.id, helpType: parsed.data.helpType });
    res.json({ success: true });
  } catch (err) {
    log("error", "ofu-help error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not send that just now. Please call us instead." });
  }
});

/* POST /ofu/admin/login ───────────────────────────────────────────── */
app.post("/ofu/admin/login", (req, res) => {
  if (!ofuAdminConfigured()) {
    return res.status(503).json({
      success: false,
      error: "Admin is not set up yet. Ask the tech volunteer to add OFU_ADMIN_PASSWORD on the server.",
    });
  }
  const password = req.body?.password || req.get("X-Ofu-Admin") || "";
  if (!ofuPasswordOk(password)) {
    return res.status(401).json({ success: false, error: "Wrong password. Try again." });
  }
  res.json({ success: true });
});

/* GET /ofu/admin/all ──────────────────────────────────────────────── */
app.get("/ofu/admin/all", requireOfuAdmin, async (_req, res) => {
  try {
    const settings = await ensureOfuSettings();
    const [rescuesSnap, statsSnap, quotesSnap, reportsSnap, helpSnap] = await Promise.all([
      db.collection(OFU_RESCUES).get(),
      db.collection(OFU_STATS).get(),
      db.collection(OFU_TESTIMONIALS).get(),
      db.collection(OFU_REPORTS).get(),
      db.collection(OFU_HELP).get(),
    ]);
    const byDate = (a, b) => String(b.date || b.startDate || "").localeCompare(String(a.date || a.startDate || ""));
    res.json({
      success: true,
      settings: serializeDoc({ id: "main", data: () => settings }),
      rescues: rescuesSnap.docs.map(serializeDoc).sort(byDate),
      stats: statsSnap.docs.map(serializeDoc).sort(byDate),
      testimonials: quotesSnap.docs.map(serializeDoc),
      reports: reportsSnap.docs.map(serializeDoc).sort(byDate),
      help: helpSnap.docs.map(serializeDoc).sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""))),
    });
  } catch (err) {
    log("error", "ofu-admin-all error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not load the admin right now." });
  }
});

/* POST /ofu/admin/settings ────────────────────────────────────────── */
app.post("/ofu/admin/settings", requireOfuAdmin, async (req, res) => {
  try {
    const parsed = normalizeSettings(req.body || {});
    if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });
    await db.collection(OFU_SETTINGS).doc("main").set({
      ...parsed.data,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    res.json({ success: true, settings: parsed.data });
  } catch (err) {
    log("error", "ofu-settings-save error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not save the settings. Please try again." });
  }
});

async function saveOfuRecord(req, res, collection, folder, normalize, label) {
  try {
    const isCreate = !req.params.id;
    let existing = null;
    let ref = db.collection(collection).doc();
    if (!isCreate) {
      ref = db.collection(collection).doc(req.params.id);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ success: false, error: `That ${label} was not found.` });
      existing = snap.data();
    }
    const parsed = normalize(req.body || {}, existing);
    if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });

    const photoFields = folder
      ? (Array.isArray(folder) ? folder : [{ field: "image", folder }])
      : [];
    const uploaded = [];
    const next = { ...parsed.data };
    for (const item of photoFields) {
      const photo = await storeOfuPhoto(next[item.field], item.folder);
      if (!photo.ok) {
        for (const done of uploaded) await removeOfuPhoto(done.url);
        return res.status(photo.status).json({ success: false, error: photo.error });
      }
      if (photo.uploaded) uploaded.push({ url: photo.image, previous: existing?.[item.field] || "" });
      next[item.field] = photo.image;
    }

    try {
      await writeOfuDoc(ref, next, isCreate);
    } catch (err) {
      for (const done of uploaded) await removeOfuPhoto(done.url);
      throw err;
    }
    for (const done of uploaded) {
      if (done.previous && done.previous !== done.url) await removeOfuPhoto(done.previous);
    }
    if (!isCreate) {
      for (const item of photoFields) {
        const previous = existing?.[item.field] || "";
        if (previous && previous !== next[item.field] && !uploaded.some((done) => done.previous === previous)) {
          await removeOfuPhoto(previous);
        }
      }
    }

    const saved = await ref.get();
    res.json({ success: true, item: serializeDoc(saved) });
  } catch (err) {
    log("error", "ofu-save error", { message: err.message, collection });
    res.status(500).json({ success: false, error: "Could not save that. Please try again." });
  }
}

async function deleteOfuRecord(req, res, collection, imageFields) {
  try {
    const ref = db.collection(collection).doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: "That item was not found." });
    const data = snap.data() || {};
    await ref.delete();
    for (const field of imageFields) await removeOfuPhoto(data[field]);
    res.json({ success: true });
  } catch (err) {
    log("error", "ofu-delete error", { message: err.message, collection });
    res.status(500).json({ success: false, error: "Could not remove that. Please try again." });
  }
}

app.post("/ofu/admin/rescues", requireOfuAdmin, (req, res) => saveOfuRecord(
  req, res, OFU_RESCUES,
  [{ field: "beforeImage", folder: "ofu/before" }, { field: "afterImage", folder: "ofu/after" }],
  normalizeRescue,
  "rescue"
));
app.post("/ofu/admin/rescues/:id/update", requireOfuAdmin, (req, res) => saveOfuRecord(
  req, res, OFU_RESCUES,
  [{ field: "beforeImage", folder: "ofu/before" }, { field: "afterImage", folder: "ofu/after" }],
  normalizeRescue,
  "rescue"
));
app.post("/ofu/admin/rescues/:id/delete", requireOfuAdmin, (req, res) => deleteOfuRecord(req, res, OFU_RESCUES, ["beforeImage", "afterImage"]));

app.post("/ofu/admin/stats", requireOfuAdmin, (req, res) => saveOfuRecord(req, res, OFU_STATS, null, normalizeStat, "period"));
app.post("/ofu/admin/stats/:id/update", requireOfuAdmin, (req, res) => saveOfuRecord(req, res, OFU_STATS, null, normalizeStat, "period"));
app.post("/ofu/admin/stats/:id/delete", requireOfuAdmin, (req, res) => deleteOfuRecord(req, res, OFU_STATS, []));

app.post("/ofu/admin/testimonials", requireOfuAdmin, (req, res) => saveOfuRecord(
  req, res, OFU_TESTIMONIALS, [{ field: "image", folder: "ofu/stories" }], normalizeTestimonial, "story"
));
app.post("/ofu/admin/testimonials/:id/update", requireOfuAdmin, (req, res) => saveOfuRecord(
  req, res, OFU_TESTIMONIALS, [{ field: "image", folder: "ofu/stories" }], normalizeTestimonial, "story"
));
app.post("/ofu/admin/testimonials/:id/delete", requireOfuAdmin, (req, res) => deleteOfuRecord(req, res, OFU_TESTIMONIALS, ["image"]));

app.post("/ofu/admin/reports", requireOfuAdmin, (req, res) => saveOfuRecord(
  req, res, OFU_REPORTS, [{ field: "image", folder: "ofu/reports" }], normalizeReport, "report"
));
app.post("/ofu/admin/reports/:id/update", requireOfuAdmin, (req, res) => saveOfuRecord(
  req, res, OFU_REPORTS, [{ field: "image", folder: "ofu/reports" }], normalizeReport, "report"
));
app.post("/ofu/admin/reports/:id/delete", requireOfuAdmin, (req, res) => deleteOfuRecord(req, res, OFU_REPORTS, ["image"]));

app.post("/ofu/admin/help/:id/update", requireOfuAdmin, async (req, res) => {
  try {
    const ref = db.collection(OFU_HELP).doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: "That offer was not found." });
    const status = req.body?.status === "new" ? "new" : "contacted";
    await ref.update({ status, updatedAt: FieldValue.serverTimestamp() });
    const updated = await ref.get();
    res.json({ success: true, item: serializeDoc(updated) });
  } catch (err) {
    log("error", "ofu-help-update error", { message: err.message });
    res.status(500).json({ success: false, error: "Could not update that offer. Please try again." });
  }
});

app.post("/ofu/admin/help/:id/delete", requireOfuAdmin, (req, res) => deleteOfuRecord(req, res, OFU_HELP, []));

// require("./catalog").mount(app, { db, FieldValue, log });

/* ── Start server ──────────────────────────────────────────────────── */
app.listen(PORT, () => {
  log("info", `AWH Subscription Server started`, { port: PORT });
  console.log(`\n🐾 AWH Subscription Server on port ${PORT}`);
  console.log(`   Health: http://localhost:${PORT}/health`);
  console.log(`   Plans:  http://localhost:${PORT}/plans\n`);
});