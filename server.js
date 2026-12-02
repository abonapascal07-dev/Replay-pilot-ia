app.get('/auth/google', (req, res) => {
  try {
    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
      return res.status(500).send('GOOGLE_CLIENT_ID ou GOOGLE_CLIENT_SECRET manquant sur Render.');
    }
    const oauth2Client = createOAuth2Client();
    const authUrl = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: [
        'https://www.googleapis.com/auth/userinfo.email',
        'https://www.googleapis.com/auth/userinfo.profile',
        'https://www.googleapis.com/auth/gmail.send'
      ]
    });
    res.redirect(authUrl);
  } catch (err) {
    res.status(500).send('Erreur démarrage OAuth Google: ' + err.message);
  }
});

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
