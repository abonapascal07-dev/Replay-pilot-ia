
// Static website files
const publicDir = path.join(__dirname, "public");

app.use(express.static(publicDir));

// ABONAVA AI homepage
app.get("/", (req, res) => {
  res.sendFile(path.join(publicDir, "landing.html"));
});

app.get("/landing.html", (req, res) => {
  res.sendFile(path.join(publicDir, "landing.html"));
});

// Existing application
app.get("/app.html", (req, res) => {
  res.sendFile(path.join(publicDir, "app.html"));
});

app.get("/app", (req, res) => {
  res.sendFile(path.join(publicDir, "app.html"));
});

// Pricing
app.get(["/pricing", "/pricing.html"], (req, res) => {
  res.sendFile(path.join(__dirname, "pricing.html"));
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

app.get("/health", (req, res) => {
  res.json({ status: "ok", service: "ABONAVA AI" });
});
