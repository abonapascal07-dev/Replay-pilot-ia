const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { google } = require('googleapis');
const { createClient } = require('@supabase/supabase-js');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const app = express();
const PORT = process.env.PORT || 3000;

const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://zsrkyikjyrfxbdkipnhu.supabase.co').trim();
const SUPABASE_SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const PADDLE_WEBHOOK_SECRET = (process.env.PADDLE_WEBHOOK_SECRET || '').trim();
const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const GOOGLE_CLIENT_SECRET = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
const GOOGLE_REDIRECT_URI = (
  process.env.GOOGLE_REDIRECT_URI || 'https://replay-pilot-ia-2.onrender.com/auth/google/callback'
).trim();

const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false }
});

const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
const processedMessageIds = new Set();

function createOAuth2Client() {
  return new google.auth.OAuth2(
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    GOOGLE_REDIRECT_URI
  );
}

app.post('/api/paddle-webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const signatureHeader = req.headers['paddle-signature'];
    const rawBody = req.body.toString('utf8');

    if (PADDLE_WEBHOOK_SECRET && signatureHeader) {
      const parts = signatureHeader.split(';').reduce((acc, part) => {
        const [k, v] = part.split('=');
        if (k && v) acc[k.trim()] = v.trim();
        return acc;
      }, {});

      if (parts.ts && parts.h1) {
        const signedPayload = `${parts.ts}:${rawBody}`;
        const expectedSig = crypto
          .createHmac('sha256', PADDLE_WEBHOOK_SECRET)
          .update(signedPayload)
          .digest('hex');

        if (expectedSig !== parts.h1) {
          return res.status(401).send('Invalid signature');
        }
      }
    }

    const event = JSON.parse(rawBody);
    const eventType = event.event_type;
    const data = event.data || {};
    const customData = data.custom_data || {};
    const userId = customData.user_id || customData.userId;

    if (userId) {
      if (
        eventType === 'subscription.created' ||
        eventType === 'subscription.activated' ||
        eventType === 'subscription.updated' ||
        eventType === 'transaction.completed'
      ) {
        const subStatus = data.status === 'canceled' ? 'canceled' : 'active';
        await supabaseAdmin
          .from('subscriptions')
          .upsert(
            {
              user_id: userId,
              status: subStatus,
              paddle_subscription_id: data.id || null,
              paddle_customer_id: data.customer_id || null,
              updated_at: new Date().toISOString()
            },
            { onConflict: 'user_id' }
          );
      } else if (eventType === 'subscription.canceled' || eventType === 'subscription.past_due') {
        await supabaseAdmin
          .from('subscriptions')
          .update({
            status: 'canceled',
            updated_at: new Date().toISOString()
          })
          .eq('user_id', userId);
      }
    }

    res.status(200).json({ received: true });
  } catch (err) {
    console.error('Erreur Webhook Paddle:', err);
    res.status(500).json({ error: 'Webhook processing error' });
  }
});

app.use(express.json());
app.use(express.static(__dirname));

// 1. Connexion Google OAuth avec lecture + envoi automatique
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
        'https://www.googleapis.com/auth/gmail.modify',
        'https://www.googleapis.com/auth/gmail.send'
      ]
    });
    res.redirect(authUrl);
  } catch (err) {
    res.status(500).send('Erreur démarrage OAuth Google: ' + err.message);
  }
});

// 2. Callback : sauvegarde définitive dans Supabase et activation immédiate de l'auto-répondeur
app.get('/auth/google/callback', async (req, res) => {
  try {
    const code = req.query.code;
    if (!code) return res.status(400).send('Code OAuth manquant.');

    const oauth2Client = createOAuth2Client();
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);

    const oauth2 = google.oauth2({ version: 'v2', auth: oauth2Client });
    const { data: profile } = await oauth2.userinfo.get();
    const userEmail = profile && profile.email ? profile.email.toLowerCase() : '';

    if (userEmail) {
      const payload = {
        email: userEmail,
        access_token: tokens.access_token || null,
        expiry_date: tokens.expiry_date || null,
        auto_reply_enabled: true,
        updated_at: new Date().toISOString()
      };
      if (tokens.refresh_token) {
        payload.refresh_token = tokens.refresh_token;
      }

      await supabaseAdmin
        .from('gmail_connections')
        .upsert(payload, { onConflict: 'email' });
    }

    res.redirect('/app?gmail_connected=1&auto_reply=active&email=' + encodeURIComponent(userEmail));
  } catch (err) {
    res.status(500).send('Erreur callback OAuth Google: ' + err.message);
  }
});

// Route pour activer/désactiver ou configurer l'auto-répondeur d'une boutique
app.post('/api/auto-reply-settings', async (req, res) => {
  try {
    const { email, autoReplyEnabled, storeName, policyContext } = req.body;
    if (!email) return res.status(400).json({ error: 'E-mail requis.' });

    const { error } = await supabaseAdmin
      .from('gmail_connections')
      .update({
        auto_reply_enabled: autoReplyEnabled !== false,
        store_name: storeName || 'Our Online Store',
        policy_context: policyContext || 'Standard 30-day return policy, tracked shipping within 2-5 business days.',
        updated_at: new Date().toISOString()
      })
      .eq('email', email.toLowerCase());

    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true, message: 'Paramètres auto-répondeur enregistrés.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Fonction utilitaire pour extraire le texte brut d'un message Gmail
function extractEmailBody(payload) {
  if (!payload) return '';
  if (payload.body && payload.body.data) {
    return Buffer.from(payload.body.data, 'base64').toString('utf8');
  }
  if (payload.parts && Array.isArray(payload.parts)) {
    const plainPart = payload.parts.find(p => p.mimeType === 'text/plain' && p.body && p.body.data);
    if (plainPart) {
      return Buffer.from(plainPart.body.data, 'base64').toString('utf8');
    }
    for (const part of payload.parts) {
      const nested = extractEmailBody(part);
      if (nested) return nested;
    }
  }
  return '';
}

function encodeBase64Url(str) {
  return Buffer.from(str, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

// 3. Moteur automatique qui lit et répond tout seul aux nouveaux e-mails clients
async function runAutoReplyWorker() {
  if (!GEMINI_API_KEY || !SUPABASE_SERVICE_ROLE_KEY) return;

  try {
    const { data: accounts, error } = await supabaseAdmin
      .from('gmail_connections')
      .select('*')
      .eq('auto_reply_enabled', true);

    if (error || !accounts || accounts.length === 0) return;

    const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash-lite' });

    for (const account of accounts) {
      if (!account.refresh_token) continue;

      try {
        const oauth2Client = createOAuth2Client();
        oauth2Client.setCredentials({
          access_token: account.access_token,
          refresh_token: account.refresh_token,
          expiry_date: account.expiry_date
        });

        const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

        const listRes = await gmail.users.messages.list({
          userId: 'me',
          q: 'is:unread in:inbox -category:promotions -category:social',
          maxResults: 5
        });

        const messages = listRes.data.messages || [];
        for (const msg of messages) {
          if (processedMessageIds.has(msg.id)) continue;
          processedMessageIds.add(msg.id);

          const fullMsg = await gmail.users.messages.get({
            userId: 'me',
            id: msg.id,
            format: 'full'
          });

          const headers = (fullMsg.data.payload && fullMsg.data.payload.headers) || [];
          const fromHeader = (headers.find(h => h.name.toLowerCase() === 'from') || {}).value || '';
          const subjectHeader = (headers.find(h => h.name.toLowerCase() === 'subject') || {}).value || 'Your Inquiry';
          const messageIdHeader = (headers.find(h => h.name.toLowerCase() === 'message-id') || {}).value || '';
          const autoSubmitted = (headers.find(h => h.name.toLowerCase() === 'auto-submitted') || {}).value || '';

          const emailMatch = fromHeader.match(/<(.+?)>/);
          const senderEmail = (emailMatch ? emailMatch[1] : fromHeader).trim();

          if (
            !senderEmail ||
            senderEmail.toLowerCase() === account.email.toLowerCase() ||
            /no-?reply|mailer-daemon|postmaster|notifications?@/i.test(senderEmail) ||
            (autoSubmitted && autoSubmitted.toLowerCase() !== 'no')
          ) {
            await gmail.users.messages.modify({
              userId: 'me',
              id: msg.id,
              requestBody: { removeLabelIds: ['UNREAD'] }
            });
            continue;
          }

          const bodyText = extractEmailBody(fullMsg.data.payload) || fullMsg.data.snippet || '';
          const storeName = account.store_name || 'ABONA IA Store';
          const policyContext =
            account.policy_context ||
            'Standard 30-day return policy, tracked shipping within 2-5 business days.';

          const prompt = [
            `You are a helpful, polite customer support assistant for "${storeName}".`,
            `Store policy & info: ${policyContext}`,
            `Reply in the same language as the customer's email, concisely and clearly, without placeholders.`,
            `Customer (${senderEmail}) subject: ${subjectHeader}`,
            `Customer message:\n${bodyText.slice(0, 2000)}`
          ].join('\n\n');

          const aiResult = await model.generateContent(prompt);
          const replyText = (aiResult.response.text() || '').trim();

          if (replyText) {
            const replySubject = /^re:/i.test(subjectHeader)
              ? subjectHeader
              : `Re: ${subjectHeader}`;

            const rawLines = [
              `To: ${senderEmail}`,
              `Subject: ${replySubject}`,
              ...(messageIdHeader ? [`In-Reply-To: ${messageIdHeader}`, `References: ${messageIdHeader}`] : []),
              'Content-Type: text/plain; charset="UTF-8"',
              '',
              replyText
            ];

            await gmail.users.messages.send({
              userId: 'me',
              requestBody: {
                raw: encodeBase64Url(rawLines.join('\r\n')),
                threadId: fullMsg.data.threadId
              }
            });

            await gmail.users.messages.modify({
              userId: 'me',
              id: msg.id,
              requestBody: { removeLabelIds: ['UNREAD'] }
            });

            console.log(`[ABONAVA AUTO-REPLY] Sent reply for ${account.email} to ${senderEmail}`);
          }
        }
      } catch (accountErr) {
        console.error(`[ABONAVA AUTO-REPLY] Error for ${account.email}:`, accountErr.message);
      }
    }
  } catch (err) {
    console.error('[ABONAVA AUTO-REPLY] Worker error:', err.message);
  }
}

setInterval(runAutoReplyWorker, 30000);
setTimeout(runAutoReplyWorker, 5000);

app.get('/debug-oauth', (req, res) => {
  res.json({
    clientIdLength: GOOGLE_CLIENT_ID.length,
    clientId: GOOGLE_CLIENT_ID,
    hasSecret: Boolean(GOOGLE_CLIENT_SECRET),
    secretLength: GOOGLE_CLIENT_SECRET.length,
    redirectUri: GOOGLE_REDIRECT_URI
  });
});

app.get('/app', (req, res) => {
  const appHtmlPath = path.join(__dirname, 'app.html');
  if (fs.existsSync(appHtmlPath)) {
    return res.sendFile(appHtmlPath);
  }
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`ABONA IA server running on port ${PORT}`);
});
