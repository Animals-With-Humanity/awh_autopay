/**
 * Shared photo storage for server features (Paltu, and later Kaaya or others).
 * Browsers never see the Cloudinary secret. A route accepts the photo, then:
 *
 *   const { uploadImage, deleteImageByUrl } = require("./image-store");
 *   const saved = await uploadImage({ dataUrl, folder: "paltu/animals" });
 *   // store saved.url in Firestore
 *   await deleteImageByUrl(saved.url, { prefix: "paltu/" });
 *
 * Env: CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET
 */
"use strict";

const crypto = require("crypto");

const NOT_CONFIGURED =
  "Photo storage is not set up yet. Ask the tech volunteer to add the Cloudinary keys on the server.";

function cloudinaryConfig() {
  const cloudName = String(process.env.CLOUDINARY_CLOUD_NAME || "").trim();
  const apiKey = String(process.env.CLOUDINARY_API_KEY || "").trim();
  const apiSecret = String(process.env.CLOUDINARY_API_SECRET || "").trim();
  if (!/^[a-z0-9_-]+$/i.test(cloudName) || !apiKey || !apiSecret) return null;
  return { cloudName, apiKey, apiSecret };
}

function signParams(params, apiSecret) {
  const payload = Object.keys(params)
    .filter((key) => params[key] !== undefined && params[key] !== "")
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join("&");
  return crypto.createHash("sha1").update(payload + apiSecret).digest("hex");
}

function safeFolder(folder) {
  const cleaned = String(folder || "awh")
    .replace(/[^a-z0-9/_-]/gi, "")
    .replace(/^\/+|\/+$/g, "")
    .slice(0, 80);
  return cleaned || "awh";
}

function deliveryPublicId(url, cloudName) {
  if (!url || !cloudName) return "";
  let parsed;
  try {
    parsed = new URL(url);
  } catch (_err) {
    return "";
  }
  if (parsed.hostname !== "res.cloudinary.com") return "";
  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts[0] !== cloudName || parts[1] !== "image" || parts[2] !== "upload") return "";
  let rest = parts.slice(3);
  if (rest[0] && /^v\d+$/.test(rest[0])) rest = rest.slice(1);
  if (!rest.length) return "";
  const last = rest[rest.length - 1].replace(/\.[a-z0-9]+$/i, "");
  rest[rest.length - 1] = last;
  const publicId = rest.join("/");
  if (!publicId || publicId.includes("..")) return "";
  return publicId;
}

function friendlyUploadError(status, payload) {
  const message = payload && payload.error && payload.error.message ? String(payload.error.message) : "";
  if (status === 401 || /signature|api_key|api secret|cloud_name|unknown customer/i.test(message)) {
    return {
      status: 503,
      error: "Photo storage rejected the server keys. Check the Cloudinary keys on the server.",
    };
  }
  if (/file size|too large/i.test(message)) {
    return { status: 400, error: "That photo is too large. Please pick a smaller picture." };
  }
  return { status: 500, error: "Could not save the photo. Please try again." };
}

async function uploadImage({ dataUrl, folder } = {}) {
  const config = cloudinaryConfig();
  if (!config) return { ok: false, status: 503, error: NOT_CONFIGURED };
  if (typeof dataUrl !== "string" || !/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(dataUrl)) {
    return { ok: false, status: 400, error: "Please use a JPG, PNG, or WEBP photo." };
  }

  const publicId = `${safeFolder(folder)}/${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signParams({ public_id: publicId, timestamp }, config.apiSecret);
  const body = new FormData();
  body.append("file", dataUrl);
  body.append("api_key", config.apiKey);
  body.append("timestamp", String(timestamp));
  body.append("public_id", publicId);
  body.append("signature", signature);

  let response;
  try {
    response = await fetch(`https://api.cloudinary.com/v1_1/${config.cloudName}/image/upload`, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    return { ok: false, status: 500, error: "Could not save the photo. Please try again.", detail: err.message };
  }

  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.secure_url) {
    const friendly = friendlyUploadError(response.status, payload);
    return {
      ok: false,
      status: friendly.status,
      error: friendly.error,
      detail: payload.error && payload.error.message,
    };
  }

  return { ok: true, url: payload.secure_url, publicId: payload.public_id || publicId };
}

async function deleteImageByUrl(url, { prefix } = {}) {
  const config = cloudinaryConfig();
  if (!config || !url) return { ok: true, skipped: true };
  const publicId = deliveryPublicId(url, config.cloudName);
  if (!publicId || (prefix && !publicId.startsWith(prefix))) return { ok: true, skipped: true };

  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signParams({ public_id: publicId, timestamp }, config.apiSecret);
  const body = new FormData();
  body.append("public_id", publicId);
  body.append("api_key", config.apiKey);
  body.append("timestamp", String(timestamp));
  body.append("signature", signature);

  try {
    const response = await fetch(`https://api.cloudinary.com/v1_1/${config.cloudName}/image/destroy`, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(20000),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || (payload.result && payload.result !== "ok" && payload.result !== "not found")) {
      return { ok: false, error: (payload.error && payload.error.message) || "Could not remove the stored photo." };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = {
  uploadImage,
  deleteImageByUrl,
  deliveryPublicId,
};
