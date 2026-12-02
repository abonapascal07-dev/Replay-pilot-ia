      return res.status(500).json({ error: 'Clé GEMINI_API_KEY manquante sur Render.' });
    }

    const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash-lite' });

    const prompt = `You are ABONAVA AI, an expert customer support and sales conversion assistant for e-commerce stores.
Store Name: ${storeName || 'Our Online Store'}
Desired Tone: ${tone || 'Professional, empathetic, and persuasive'}
Response Language: ${language || 'English'}
Store Policies / Context: ${policyContext || 'Standard 30-day return policy, tracked shipping within 2-5 business days.'}

Customer Message:
"""
${customerMessage}
"""

Write a clear, ready-to-send reply to the customer that solves their issue, builds trust, and encourages repeat purchases. Do not include placeholders like [Your Name] unless necessary—keep it natural and complete.`;

    const result = await model.generateContent(prompt);
    const replyText = result.response.text();

    res.json({
      reply: replyText,
      subscription: access
    });
  } catch (err) {
    console.error('Erreur /api/generate-reply:', err);
    res.status(500).json({ error: `Erreur IA : ${err.message || 'Erreur inconnue'}` });
  }
});

// --- ROUTE ENVOI DE RÉPONSE CLIENT PAR API GMAIL (HTTPS) ---
app.post('/api/send-support-reply', async (req, res) => {
  try {
    const { customerEmail, subject, replyText, senderEmail } = req.body;

    if (!customerEmail || !replyText) {
      return res.status(400).json({ error: 'Adresse e-mail client ou texte de réponse manquant.' });
    }

    let tokens = null;
    if (senderEmail && gmailTokensStore.has(senderEmail.toLowerCase())) {
      tokens = gmailTokensStore.get(senderEmail.toLowerCase());
    } else if (gmailTokensStore.has('default')) {
      tokens = gmailTokensStore.get('default').tokens;
    }

    if (!tokens) {
      return res.status(401).json({
        error: 'Boîte Gmail non autorisée pour l’envoi. Cliquez sur le bouton de connexion Google (/auth/google) pour autoriser Gmail.'
      });
    }

    const oauth2Client = createOAuth2Client();
    oauth2Client.setCredentials(tokens);

    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
    const emailSubject = subject || 'Re: Your Store Support Request';

    const rawMessage = [
      `To: ${customerEmail.trim()}`,
      `Subject: =?UTF-8?B?${Buffer.from(emailSubject).toString('base64')}?=`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset="UTF-8"',
      '',
      replyText
    ].join('\r\n');

    const encodedMessage = Buffer.from(rawMessage)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    await gmail.users.messages.send({
      userId: 'me',
      requestBody: { raw: encodedMessage }
    });

    res.json({ success: true, message: 'E-mail envoyé avec succès via l’API Gmail !' });
  } catch (err) {
    console.error('Erreur envoi Gmail API:', err);
    res.status(500).json({ error: `Erreur envoi Gmail : ${err.message}` });
  }
});

// --- ROUTES PAGES HTML ---
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get(['/app', '/app.html'], (req, res) => {
  const files = fs.readdirSync(__dirname);
  const appFile = files.find(f => f.trim() === 'app.html');
  if (appFile) {
    return res.sendFile(path.join(__dirname, appFile));
  }
  res.status(404).send('Fichiers présents sur Render : ' + files.join(', '));
});

app.listen(PORT, () => {
  console.log(`ABONAVA AI server running on port ${PORT}`);
});
