// ==========================================
// WEBSITE PAGES
// ==========================================

// Sert la première page trouvée parmi les noms donnés,
// d'abord dans public/, puis à la racine du dépôt.
function sendPage(res, names) {
  for (const name of names) {
    for (const base of [PUBLIC_DIR, __dirname]) {
      const file = path.join(base, name);
      if (require("fs").existsSync(file)) {
        return res.sendFile(file);
      }
    }
  }
  return res.status(404).send("Page introuvable : " + names.join(" ou "));
}

app.use(express.static(PUBLIC_DIR, { index: false }));

// Accueil ABONAVA AI
// Essaie landing.html, puis index.html si landing.html n'existe pas.
app.get(["/", "/landing.html"], (req, res) => {
  sendPage(res, ["landing.html", "index.html"]);
});

// Application
// Essaie app.html, puis chat.html si app.html n'existe pas.
app.get(["/app", "/app.html"], (req, res) => {
  sendPage(res, ["app.html", "chat.html"]);
});

app.get(["/pricing", "/pricing.html"], (req, res) => {
  sendPage(res, ["pricing.html"]);
});

app.get(["/checkout", "/checkout.html"], (req, res) => {
  sendPage(res, ["checkout.html"]);
});

app.get("/terms.html", (req, res) => {
  sendPage(res, ["terms.html"]);
});

app.get("/privacy.html", (req, res) => {
  sendPage(res, ["privacy.html"]);
});

app.get("/refund.html", (req, res) => {
  sendPage(res, ["refund.html"]);
});
