require("dotenv").config();

const express = require("express");
const path = require("path");
const fs = require("fs");

const app = express();
const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = __dirname;

// ==========================================
// 1. MIDDLEWARES
// ==========================================

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(PUBLIC_DIR, { index: false }));

// ==========================================
// 2. ROUTE DE SANTÉ
// ==========================================

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    service: "ABONAVA AI"
  });
});

// ==========================================
// 3. ROUTES DES PAGES HTML
// ==========================================

function sendPage(res, names) {
  for (const name of names) {
    const file = path.join(PUBLIC_DIR, name);

    if (fs.existsSync(file)) {
      return res.sendFile(file);
    }
  }

  return res.status(404).send(
    "Page introuvable : " + names.join(" ou ")
  );
}

app.get(["/", "/landing.html", "/index.html"], (req, res) => {
  sendPage(res, ["index.html", "landing.html"]);
});

app.get(["/app", "/app.html"], (req, res) => {
  sendPage(res, ["app.html", "chat.html"]);
});

app.get(["/chat", "/chat.html"], (req, res) => {
  sendPage(res, ["chat.html", "app.html"]);
});

app.get(["/pricing", "/pricing.html"], (req, res) => {
  sendPage(res, ["pricing.html"]);
});

app.get(["/checkout", "/checkout.html"], (req, res) => {
  sendPage(res, ["checkout.html"]);
});

app.get(["/terms", "/terms.html"], (req, res) => {
  sendPage(res, ["terms.html"]);
});

app.get(["/privacy", "/privacy.html"], (req, res) => {
  sendPage(res, ["privacy.html"]);
});

app.get(["/refund", "/refund.html"], (req, res) => {
  sendPage(res, ["refund.html"]);
});

// ==========================================
// 4. INITIALISATION GEMINI AI
// ==========================================

let aiClient = null;

try {
  const { GoogleGenAI } = require("@google/genai");

  if (process.env.GEMINI_API_KEY) {
    aiClient = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY
    });
  }
} catch (err) {
  console.warn(
    "Module Gemini non initialisé :",
    err.message
  );
}

const GEMINI_MODEL = "gemini-2.5-flash";

// ==========================================
// 5. GENERATION DE QUIZ
// ==========================================

app.post(
  ["/api/quiz", "/api/generate-quiz", "/quiz"],
  async (req, res) => {
    try {
      if (!aiClient) {
        return res.status(500).json({
          error: "GEMINI_API_KEY manquante sur Render."
        });
      }

      const {
        topic,
        subject,
        level,
        count = 5,
        language = "English"
      } = req.body;

      const quizTopic = topic || subject || "General Knowledge";

      const prompt = `Generate a ${count}-question multiple-choice quiz about "${quizTopic}" (difficulty: ${level || "intermediate"}) in ${language}.

Return ONLY valid JSON in this exact format without markdown backticks:

{
  "questions": [
    {
      "question": "Question text?",
      "options": ["Option A", "Option B", "Option C", "Option D"],
      "answer": "Option A",
      "explanation": "Short explanation"
    }
  ]
}`;

      const response = await aiClient.models.generateContent({
        model: GEMINI_MODEL,
        contents: prompt
      });

      const rawText = response.text
        .replace(/```json|```/g, "")
        .trim();

      const quizData = JSON.parse(rawText);

      return res.json(quizData);

    } catch (error) {
      console.error("Erreur Quiz Gemini :", error);

      return res.status(500).json({
        error: "Erreur lors de la génération du quiz : " + error.message
      });
    }
  }
);

// ==========================================
// 6. CHAT / ASSISTANT IA
// ==========================================

app.post(["/api/chat", "/api/reply"], async (req, res) => {
  try {
    if (!aiClient) {
      return res.status(500).json({
        error: "GEMINI_API_KEY manquante sur Render."
      });
    }

    const {
      message,
      prompt: userPrompt,
      context,
      businessName,
      businessType,
      history
    } = req.body;

    const input = message || userPrompt;

    if (!input) {
      return res.status(400).json({
        error: "Message vide."
      });
    }

    const businessInfo = [
      context,
      businessName ? `Business name: ${businessName}` : "",
      businessType ? `Business type: ${businessType}` : ""
    ].filter(Boolean).join(" | ");

    const conversationHistory = Array.isArray(history)
      ? history.slice(-20).map(item => {
          const role = item.role || "user";
          const text = item.content || item.parts?.map(part => part.text || "").join(" ") || "";
          return `${role}: ${text}`;
        }).join("\n")
      : "";

    const fullPrompt = `
${businessInfo ? "Business context: " + businessInfo : ""}

${conversationHistory ? "Conversation history:\n" + conversationHistory : ""}

Customer message: ${input}

Write a helpful, professional response:
`;

    const response = await aiClient.models.generateContent({
      model: GEMINI_MODEL,
      contents: fullPrompt
    });

    return res.json({
      reply: response.text,
      response: response.text
    });

  } catch (error) {
    console.error("Erreur Chat Gemini :", error);

    return res.status(500).json({
      error: error.message
    });
  }
});

// ==========================================
// 7. PAIEMENT PADDLE
// ==========================================

app.post("/api/checkout", async (req, res) => {
  try {
    const { Paddle, Environment } = require("@paddle/paddle-node-sdk");

    const apiKey = process.env.PADDLE_API_KEY;

    if (!apiKey) {
      return res.status(500).json({
        error: "PADDLE_API_KEY manquante dans Render."
      });
    }

    const paddle = new Paddle(apiKey, {
      environment:
        process.env.PADDLE_ENV === "production"
          ? Environment.production
          : Environment.sandbox
    });

    const { plan } = req.body;

    const priceMap = {
      starter: process.env.PADDLE_PRICE_STARTER,
      pro: process.env.PADDLE_PRICE_PRO,
      enterprise: process.env.PADDLE_PRICE_ENTERPRISE
    };

    const priceId = priceMap[plan];

    if (!priceId) {
      return res.status(400).json({
        error: `Identifiant de prix Paddle non configuré pour le plan : ${plan}`
      });
    }

    const transaction = await paddle.transactions.create({
      items: [
        {
          priceId,
          quantity: 1
        }
      ]
    });

    const checkoutUrl = transaction?.checkout?.url;

    if (!checkoutUrl) {
      return res.status(500).json({
        error: "Impossible de générer l'URL de paiement Paddle."
      });
    }

    return res.json({
      checkoutUrl
    });

  } catch (error) {
    console.error("Erreur Paddle :", error);

    return res.status(500).json({
      error: error.message
    });
  }
});

// ==========================================
// 8. INTEGRATION WHATSAPP
// ==========================================

try {
  const whatsappPath = path.join(PUBLIC_DIR, "whatsapp.js");

  if (fs.existsSync(whatsappPath)) {
    const whatsappModule = require("./whatsapp.js");

    if (typeof whatsappModule === "function") {
      whatsappModule(app);
    } else if (whatsappModule && whatsappModule.router) {
      app.use("/api/whatsapp", whatsappModule.router);
    }
  }

} catch (err) {
  console.warn(
    "whatsapp.js chargé en mode passif :",
    err.message
  );
}

// ==========================================
// 9. DEMARRAGE DU SERVEUR
// ==========================================

app.listen(PORT, "0.0.0.0", () => {
  console.log(
    `ABONAVA AI serveur démarré avec succès sur le port ${PORT}`
  );
});
        
