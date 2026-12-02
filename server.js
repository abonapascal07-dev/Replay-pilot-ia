require("dotenv").config();
const express = require("express");
const path = require("path");
const fs = require("fs");

const app = express();
const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = __dirname;

// Middlewares essentiels
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(PUBLIC_DIR, { index: false }));

// ==========================================
// 1. ROUTE DE SANTÉ (HEALTH CHECK)
// ==========================================
app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok", service: "ABONAVA AI" });
});

// ==========================================
// 2. ROUTES DES PAGES HTML (ABONAVA AI)
// ==========================================
function sendPage(res, names) {
  for (const name of names) {
    const file = path.join(__dirname, name);
    if (fs.existsSync(file)) {
      return res.sendFile(file);
    }
  }
  return res.status(404).send("Page introuvable : " + names.join(" ou "));
}

// Accueil ABONAVA AI
app.get(["/", "/landing.html", "/index.html"], (req, res) => {
  sendPage(res, ["landing.html", "index.html"]);
});

// Application & Chat
app.get(["/app", "/app.html"], (req, res) => {
  sendPage(res, ["app.html", "chat.html"]);
});

app.get(["/chat", "/chat.html"], (req, res) => {
  sendPage(res, ["chat.html", "app.html"]);
});

// Tarifs & Paiement
app.get(["/pricing", "/pricing.html"], (req, res) => {
  sendPage(res, ["pricing.html"]);
});

app.get(["/checkout", "/checkout.html"], (req, res) => {
  sendPage(res, ["checkout.html"]);
});

// Pages légales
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
// 3. INTÉGRATION GEMINI AI (QUIZ & ASSISTANT)
// ==========================================
let aiClient = null;
try {
  const { GoogleGenAI } = require("@google/genai");
  if (process.env.GEMINI_API_KEY) {
    aiClient = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  }
} catch (err) {
  console.warn("Module @google/genai non initialisé :", err.message);
}

// Route de génération de Quiz Gemini (compatible avec plusieurs noms d'endpoints)
app.post(["/api/quiz", "/api/generate-quiz", "/quiz"], async (req, res) => {
  try {
    if (!aiClient) {
      return res.status(500).json({ error: "GEMINI_API_KEY manquante sur Render." });
    }

    const { topic, subject, level, count = 5, language = "English" } = req.body;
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
  model: "gemini-3.5-flash-lite",
  contents: prompt,
});
    });

    const rawText = response.text.replace(/```json|```/g, "").trim();
    const quizData = JSON.parse(rawText);

    return res.json(quizData);
  } catch (error) {
    console.error("Erreur Quiz Gemini :", error);
    return res.status(500).json({ error: "Erreur lors de la génération du quiz : " + error.message });
  }
});

// Route de Chat / Réponse client IA
app.post(["/api/chat", "/api/reply"], async (req, res) => {
  try {
    if (!aiClient) {
      return res.status(500).json({ error: "GEMINI_API_KEY manquante sur Render." });
    }

    const { message, prompt: userPrompt, context } = req.body;
    const input = message || userPrompt;

    if (!input) {
      return res.status(400).json({ error: "Message vide." });
    }

    const fullPrompt = context
      ? `Context: ${context}\n\nCustomer message: ${input}\n\nWrite a helpful, professional response:`
      : input;

    const response = await aiClient.models.generateContent({
      model: "model: "gemini-3.5-flash-lite",
      contents: fullPrompt,
    });

    return res.json({ reply: response.text, response: response.text });
  } catch (error) {
    console.error("Erreur Chat Gemini :", error);
    return res.status(500).json({ error: error.message });
  }
});

// ==========================================
// 4. PAIEMENT PADDLE (/api/checkout)
// ==========================================
app.post("/api/checkout", async (req, res) => {
  try {
    const { Paddle, Environment } = require("@paddle/paddle-node-sdk");
    const apiKey = process.env.PADDLE_API_KEY;

    if (!apiKey) {
      return res.status(500).json({ error: "PADDLE_API_KEY manquante dans Render." });
    }

    const paddle = new Paddle(apiKey, {
      environment: process.env.PADDLE_ENV === "production" ? Environment.production : Environment.sandbox,
    });

    const { plan } = req.body;
    const priceMap = {
      starter: process.env.PADDLE_PRICE_STARTER,
      pro: process.env.PADDLE_PRICE_PRO,
      enterprise: process.env.PADDLE_PRICE_ENTERPRISE,
    };

    const priceId = priceMap[plan];
    if (!priceId) {
      return res.status(400).json({ error: `Identifiant de prix Paddle non configuré pour le plan : ${plan}` });
    }

    const transaction = await paddle.transactions.create({
      items: [{ priceId, quantity: 1 }],
    });

    const checkoutUrl = transaction?.checkout?.url;
    if (!checkoutUrl) {
      return res.status(500).json({ error: "Impossible de générer l'URL de paiement Paddle." });
    }

    return res.json({ checkoutUrl });
  } catch (error) {
    console.error("Erreur Paddle :", error);
    return res.status(500).json({ error: error.message });
  }
});

// ==========================================
// 5. CHARGEMENT SÉCURISÉ DE WHATSAPP.JS
// ==========================================
try {
  const whatsappPath = path.join(__dirname, "whatsapp.js");
  if (fs.existsSync(whatsappPath)) {
    const whatsappModule = require("./whatsapp.js");
    if (typeof whatsappModule === "function") {
      whatsappModule(app);
    } else if (whatsappModule && whatsappModule.router) {
      app.use("/api/whatsapp", whatsappModule.router);
    }
  }
} catch (err) {
  console.warn("whatsapp.js chargé en mode passif :", err.message);
}

// ==========================================
// DÉMARRAGE DU SERVEUR
// ==========================================
app.listen(PORT, "0.0.0.0", () => {
  console.log(`ABONAVA AI serveur démarré avec succès sur le port ${PORT}`);
});
  
