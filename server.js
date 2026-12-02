
const express = require("express");
const path = require("path");
const crypto = require("crypto");
const whatsapp = require("./whatsapp");

const app = express();
const PORT = process.env.PORT || 3000;

// ==========================================
// CONFIGURATION
// ==========================================

const SUPABASE_URL = process.env.SUPABASE_URL;

const SUPABASE_KEY =
  process.env.SUPABASE_PUBLISHABLE_KEY ||
  process.env.SUPABASE_ANON_KEY;

const SUPABASE_SERVICE_ROLE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY;

const PADDLE_API_KEY = process.env.PADDLE_API_KEY;
const PADDLE_WEBHOOK_SECRET = process.env.PADDLE_WEBHOOK_SECRET;
const PADDLE_ENV = process.env.PADDLE_ENV || "production";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL =
  process.env.GEMINI_MODEL || "gemini-3.8-flash";

const META_GRAPH_VERSION =
  process.env.META_GRAPH_VERSION || "v21.0";

const PUBLIC_DIR = path.join(__dirname, "public");

const PLANS = {
  starter: "pri_01m7w1jr9hr6bp5pbr63mvpnem",
  pro: "pri_01m7yspafm8vk7fpyjjr5nv3dg",
  enterprise: "pri_01m7w1pwtfn424ymzbm99dedjv"
};

// ==========================================
// ENCRYPT WHATSAPP TOKENS
// ==========================================

function encryptToken(token) {
  const keyHex = process.env.TOKEN_ENCRYPTION_KEY;

  if (!keyHex || !/^[0-9a-fA-F]{64}$/.test(keyHex)) {
    throw new Error(
      "TOKEN_ENCRYPTION_KEY must contain 64 hexadecimal characters."
    );
  }

  const key = Buffer.from(keyHex, "hex");
  const iv = crypto.randomBytes(12);

  const cipher = crypto.createCipheriv(
    "aes-256-gcm",
    key,
    iv
  );

  const encrypted = Buffer.concat([
    cipher.update(token, "utf8"),
    cipher.final()
  ]);

  const tag = cipher.getAuthTag();

  return [
    "v1",
    iv.toString("hex"),
    tag.toString("hex"),
    encrypted.toString("hex")
  ].join(":");
}

// ==========================================
// PADDLE WEBHOOK
// ==========================================

app.post(
  ["/webhook", "/api/paddle/webhook"],
  express.raw({ type: "application/json" }),
  async (req, res) => {
    try {
      const signature = req.headers["paddle-signature"];

      if (!PADDLE_WEBHOOK_SECRET || !signature) {
        return res.status(400).send("Missing webhook signature");
      }

      const parts = Object.fromEntries(
        signature.split(";").map(part => {
          const index = part.indexOf("=");

          return [
            part.slice(0, index),
            part.slice(index + 1)
          ];
        })
      );

      const timestamp = parts.ts;
      const receivedSignature = parts.h1;

      if (!timestamp || !receivedSignature) {
        return res.status(400).send("Invalid signature");
      }

      if (
        Math.abs(Date.now() / 1000 - Number(timestamp)) > 300
      ) {
        return res.status(400).send("Expired webhook");
      }

      const signedPayload =
        timestamp + ":" + req.body.toString("utf8");

      const expectedSignature = crypto
        .createHmac("sha256", PADDLE_WEBHOOK_SECRET)
        .update(signedPayload)
        .digest("hex");

      const received = Buffer.from(receivedSignature, "hex");
      const expected = Buffer.from(expectedSignature, "hex");

      if (
        received.length !== expected.length ||
        !crypto.timingSafeEqual(received, expected)
      ) {
        return res.status(401).send("Invalid signature");
      }

      const event = JSON.parse(req.body.toString("utf8"));

      console.log("Verified Paddle event:", event.event_type);

      const data = event.data || {};
      const userId = data.custom_data?.supabase_user_id;
      const plan = data.custom_data?.plan || null;
      const status = data.status;

      if (status && userId) {
        if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
          console.error("Supabase service configuration missing.");
          return res.status(500).json({
            error: "Subscription database configuration missing."
          });
        }

        const headers = {
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          "Content-Type": "application/json"
        };

        const lookupUrl = new URL(
          `${SUPABASE_URL}/rest/v1/subscriptions`
        );

        lookupUrl.searchParams.set("user_id", `eq.${userId}`);
        lookupUrl.searchParams.set("select", "user_id");

        const lookupResponse = await fetch(lookupUrl, {
          headers
        });

        if (!lookupResponse.ok) {
          console.error(
            "Subscription lookup failed:",
            await lookupResponse.text()
          );

          return res.status(502).json({
            error: "Could not check subscription."
          });
        }

        const existing = await lookupResponse.json();

        let saveResponse;

        if (existing.length > 0) {
          const updateUrl = new URL(
            `${SUPABASE_URL}/rest/v1/subscriptions`
          );

          updateUrl.searchParams.set(
            "user_id",
            `eq.${userId}`
          );

          saveResponse = await fetch(updateUrl, {
            method: "PATCH",
            headers: {
              ...headers,
              Prefer: "return=minimal"
            },
            body: JSON.stringify({ plan, status })
          });
        } else {
          saveResponse = await fetch(
            `${SUPABASE_URL}/rest/v1/subscriptions`,
            {
              method: "POST",
              headers: {
                ...headers,
                Prefer: "return=minimal"
              },
              body: JSON.stringify({
                user_id: userId,
                plan,
                status
              })
            }
          );
        }

        if (!saveResponse.ok) {
          console.error(
            "Subscription save failed:",
            await saveResponse.text()
          );

          return res.status(502).json({
            error: "Could not save subscription."
          });
        }

        console.log("Subscription updated:", userId, status);
      }

      return res.status(200).json({ received: true });

    } catch (error) {
      console.error("Paddle webhook error:", error.message);

      return res.status(400).json({
        error: "Webhook failed"
      });
    }
  }
);

// ==========================================
// WHATSAPP WEBHOOK
// ==========================================

app.post(
  "/api/whatsapp/webhook",
  express.raw({ type: "application/json" }),
  whatsapp.handleWebhook
);

// ==========================================
// JSON MIDDLEWARE
// ==========================================

app.use(express.json({ limit: "1mb" }));

// ==========================================
// WEBSITE PAGES
// ==========================================

// Prevent public/index.html from overriding the homepage route.
app.use(express.static(PUBLIC_DIR, { index: false }));

// ABONAVA AI homepage
app.get("/", (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "landing.html"));
});

app.get("/landing.html", (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "landing.html"));
});

// Existing application
app.get("/app.html", (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "app.html"));
});

app.get("/app", (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "app.html"));
});

// Pricing
app.get(["/pricing", "/pricing.html"], (req, res) => {
  res.sendFile(path.join(__dirname, "pricing.html"));
});

// Checkout
app.get(["/checkout", "/checkout.html"], (req, res) => {
  res.sendFile(path.join(__dirname, "checkout.html"));
});

// Legal pages
app.get("/terms.html", (req, res) => {
  res.sendFile(path.join(__dirname, "terms.html"));
});

app.get("/privacy.html", (req, res) => {
  res.sendFile(path.join(__dirname, "privacy.html"));
});

app.get("/refund.html", (req, res) => {
  res.sendFile(path.join(__dirname, "refund.html"));
});

// Health check
app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    service: "ABONAVA AI"
  });
});

// ==========================================
// SUPABASE AUTHENTICATION
// ==========================================

async function requireAuth(req, res, next) {
  try {
    const token = req.headers.authorization?.replace(
      /^Bearer\s+/i,
      ""
    );

    if (!token) {
      return res.status(401).json({
        error: "Please sign in."
      });
    }

    if (!SUPABASE_URL || !SUPABASE_KEY) {
      return res.status(500).json({
        error: "Supabase server configuration is missing."
      });
    }

    const response = await fetch(
      `${SUPABASE_URL}/auth/v1/user`,
      {
        headers: {
          apikey: SUPABASE_KEY,
          Authorization: `Bearer ${token}`
        }
      }
    );

    if (!response.ok) {
      return res.status(401).json({
        error: "Invalid session. Please sign in again."
      });
    }

    req.user = await response.json();

    return next();

  } catch (error) {
    console.error("Authentication error:", error.message);

    return res.status(500).json({
      error: "Authentication failed."
    });
  }
}

// ==========================================
// WHATSAPP CONNECTION
// ==========================================

app.post(
  "/api/whatsapp/connect",
  requireAuth,
  async (req, res) => {
    try {
      const appId = process.env.META_APP_ID;
      const appSecret = process.env.META_APP_SECRET;

      const code = req.body.code;
      const wabaId = String(req.body.waba_id || "");
      const phoneNumberId = String(
        req.body.phone_number_id || ""
      );

      if (
        !appId ||
        !appSecret ||
        !SUPABASE_SERVICE_ROLE_KEY ||
        !SUPABASE_URL
      ) {
        return res.status(500).json({
          error: "Meta or Supabase configuration is missing."
        });
      }

      if (!code || !wabaId || !phoneNumberId) {
        return res.status(400).json({
          error: "Missing WhatsApp authorization information."
        });
      }

      // Exchange Meta authorization code
      const exchangeUrl = new URL(
        `https://graph.facebook.com/${META_GRAPH_VERSION}/oauth/access_token`
      );

      exchangeUrl.searchParams.set("client_id", appId);
      exchangeUrl.searchParams.set("client_secret", appSecret);
      exchangeUrl.searchParams.set("code", code);

      const tokenResponse = await fetch(exchangeUrl);
      const tokenData = await tokenResponse.json();

      if (!tokenResponse.ok || !tokenData.access_token) {
        console.error("Meta token exchange failed:", tokenData);

        return res.status(502).json({
          error: "Meta could not authorize this WhatsApp account."
        });
      }

      const accessToken = tokenData.access_token;

      // Retrieve phone details
      const phoneUrl = new URL(
        `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(phoneNumberId)}`
      );

      phoneUrl.searchParams.set(
        "fields",
        "display_phone_number,verified_name"
      );

      const phoneResponse = await fetch(phoneUrl, {
        headers: {
          Authorization: `Bearer ${accessToken}`
        }
      });

      const phoneData = await phoneResponse.json();

      if (!phoneResponse.ok) {
        console.error("Meta phone lookup failed:", phoneData);

        return res.status(502).json({
          error: "Could not retrieve WhatsApp phone details."
        });
      }

      // Subscribe WABA to the app
      const subscribeResponse = await fetch(
        `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(wabaId)}/subscribed_apps`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`
          }
        }
      );

      const subscribeData = await subscribeResponse.json();

      if (!subscribeResponse.ok) {
        console.error(
          "Meta WABA subscription failed:",
          subscribeData
        );

        return res.status(502).json({
          error: "WhatsApp webhook subscription failed."
        });
      }

      // Encrypt access token
      const encryptedToken = encryptToken(accessToken);

      const dbHeaders = {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json"
      };

      const connection = {
        user_id: req.user.id,
        waba_id: wabaId,
        phone_number_id: phoneNumberId,
        phone_number: phoneData.display_phone_number || "",
        business_name: phoneData.verified_name || "",
        access_token_encrypted: encryptedToken,
        status: "connected"
      };

      const lookupUrl = new URL(
        `${SUPABASE_URL}/rest/v1/whatsapp_connections`
      );

      lookupUrl.searchParams.set("select", "id");
      lookupUrl.searchParams.set(
        "user_id",
        `eq.${req.user.id}`
      );
      lookupUrl.searchParams.set("waba_id", `eq.${wabaId}`);

      const lookupResponse = await fetch(lookupUrl, {
        headers: dbHeaders
      });

      if (!lookupResponse.ok) {
        console.error(
          "WhatsApp lookup failed:",
          await lookupResponse.text()
        );

        return res.status(502).json({
          error: "Could not check the WhatsApp connection."
        });
      }

      const existingRows = await lookupResponse.json();

      let saveResponse;

      if (existingRows.length > 0) {
        const updateUrl = new URL(
          `${SUPABASE_URL}/rest/v1/whatsapp_connections`
        );

        updateUrl.searchParams.set(
          "user_id",
          `eq.${req.user.id}`
        );
        updateUrl.searchParams.set("waba_id", `eq.${wabaId}`);

        saveResponse = await fetch(updateUrl, {
          method: "PATCH",
          headers: {
            ...dbHeaders,
            Prefer: "return=minimal"
          },
          body: JSON.stringify(connection)
        });
      } else {
        saveResponse = await fetch(
          `${SUPABASE_URL}/rest/v1/whatsapp_connections`,
          {
            method: "POST",
            headers: {
              ...dbHeaders,
              Prefer: "return=minimal"
            },
            body: JSON.stringify(connection)
          }
        );
      }

      if (!saveResponse.ok) {
        console.error(
          "WhatsApp save failed:",
          await saveResponse.text()
        );

        return res.status(502).json({
          error: "WhatsApp connection could not be saved."
        });
      }

      return res.json({
        success: true,
        message: "WhatsApp account connected successfully.",
        connection: {
          phone_number: connection.phone_number,
          business_name: connection.business_name,
          phone_number_id: phoneNumberId,
          status: "connected"
        }
      });

    } catch (error) {
      console.error("WhatsApp connection error:", error.message);

      return res.status(500).json({
        error: "WhatsApp connection failed."
      });
    }
  }
);

// ==========================================
// PADDLE CHECKOUT
// ==========================================

app.post("/api/checkout", requireAuth, async (req, res) => {
  try {
    if (!PADDLE_API_KEY) {
      return res.status(500).json({
        error: "Paddle API key is missing in Render."
      });
    }

    const plan = String(req.body.plan || "").toLowerCase();
    const priceId = PLANS[plan];

    if (!priceId) {
      return res.status(400).json({
        error: "Invalid plan."
      });
    }

    const apiUrl =
      PADDLE_ENV === "sandbox"
        ? "https://sandbox-api.paddle.com"
        : "https://api.paddle.com";

    const transactionResponse = await fetch(
      `${apiUrl}/transactions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PADDLE_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          items: [
            {
              price_id: priceId,
              quantity: 1
            }
          ],
          collection_mode: "automatic",
          custom_data: {
            supabase_user_id: req.user.id,
            plan: plan
          }
        })
      }
    );

    const result = await transactionResponse.json();

    if (!transactionResponse.ok) {
      console.error("Paddle API error:", result);

      return res.status(502).json({
        error:
          result.error?.detail ||
          result.error?.message ||
          "Paddle checkout could not be created."
      });
    }

    const checkoutUrl = result.data?.checkout?.url;

    if (!checkoutUrl) {
      console.error("Paddle returned no checkout URL:", result);

      return res.status(502).json({
        error: "Paddle did not return a checkout URL."
      });
    }

    return res.json({
      checkoutUrl
    });

  } catch (error) {
    console.error("Checkout error:", error.message);

    return res.status(500).json({
      error: "Checkout failed. Please try again."
    });
  }
});

// ==========================================
// ABONAVA AI CHAT - GEMINI
// ==========================================

app.post("/api/chat", requireAuth, async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(500).json({
        error: "Gemini API key is missing in Render."
      });
    }

    const history = Array.isArray(req.body.history)
      ? req.body.history.slice(-20)
      : [];

    const contents = history
      .map(item => {
        const role =
          item.role === "assistant" || item.role === "model"
            ? "model"
            : "user";

        let text = "";

        if (Array.isArray(item.parts)) {
          text = item.parts
            .map(part => part.text || "")
            .join("\n");
        } else {
          text = item.text || item.content || "";
        }

        text = String(text).trim();

        if (!text) return null;

        return {
          role,
          parts: [{ text }]
        };
      })
      .filter(Boolean);

    // Also accept a direct message from the frontend.
    const currentMessage = String(
      req.body.message || ""
    ).trim();

    const lastMessage = contents[contents.length - 1];

    if (
      currentMessage &&
      !(
        lastMessage &&
        lastMessage.role === "user" &&
        lastMessage.parts[0].text === currentMessage
      )
    ) {
      contents.push({
        role: "user",
        parts: [{ text: currentMessage }]
      });
    }

    if (
      !contents.length ||
      !contents.some(item => item.role === "user")
    ) {
      return res.status(400).json({
        error: "Message cannot be empty."
      });
    }

    const businessName = String(
      req.body.businessName || "the business"
    ).slice(0, 150);

    const businessType = String(
      req.body.businessType || "online business"
    ).slice(0, 150);

    const systemInstruction = `
You are ABONAVA AI, a professional and helpful business assistant.

Business name: ${businessName}
Business type: ${businessType}

Help the business owner answer customers, write professional messages,
handle customer service questions, create useful business content,
and communicate clearly.

Be polite, accurate, practical and concise.
Do not invent company policies, prices, delivery dates or refunds.
If information is missing, ask the business owner for clarification.
`;

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": GEMINI_API_KEY
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: systemInstruction }]
          },
          contents,
          generationConfig: {
            temperature: 0.7,
            maxOutputTokens: 2048
          }
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error("Gemini API error:", data);

      return res.status(502).json({
        error:
          data.error?.message ||
          "Gemini AI request failed. Check the model and API key in Render."
      });
    }

    const answer = (
      data.candidates?.[0]?.content?.parts || []
    )
      .map(part => part.text || "")
      .join("\n")
      .trim();

    if (!answer) {
      console.error("Gemini returned no text:", data);

      return res.status(502).json({
        error: "Gemini returned an empty response."
      });
    }

    return res.json({
      reply: answer
    });

  } catch (error) {
    console.error("Gemini chat error:", error.message);

    return res.status(500).json({
      error: "AI assistant failed."
    });
  }
});

// ==========================================
// WHATSAPP WEBHOOK VERIFICATION
// ==========================================

app.get("/api/whatsapp/webhook", (req, res) => {
  const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN;

  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (
    mode === "subscribe" &&
    verifyToken &&
    token === verifyToken
  ) {
    return res.status(200).send(challenge);
  }

  return res.sendStatus(403);
});

// ==========================================
// UNKNOWN ROUTES
// ==========================================

app.use((req, res) => {
  return res.status(404).json({
    error: "Route not found."
  });
});

// ==========================================
// SERVER START
// ==========================================

app.listen(PORT, "0.0.0.0", () => {
  console.log(`ABONAVA AI running on port ${PORT}`);
});
