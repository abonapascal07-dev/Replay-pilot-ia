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
  process.env.GOOGLE_REDIRECT_URI || 'https://onrender.com'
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
        'https://googleapis.com',
        'https://googleapis.com',
        'https://googleapis.com',
        'https://googleapis.com'
      ]
    });
    res.redirect(authUrl);
  } catch (err) {
    res.status(500).send('Erreur démarrage OAuth Google: ' + err.message);
  }
});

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
        auto_reply_enabled: false,
        updated_at: new Date().toISOString()
      };
      if (tokens.refresh_token) {
        payload.refresh_token = tokens.refresh_token;
      }

      await supabaseAdmin
        .from('gmail_connections')
        .upsert(payload, { onConflict: 'email' });
    }

    res.redirect('/app?gmail_connected=1&email=' + encodeURIComponent(userEmail));
  } catch (err) {
    res.status(500).send('Erreur callback OAuth Google: ' + err.message);
  }
});

app.post('/api/generate-reply', async (req, res) => {
  try {
    const { customerMessage, storeName, policyContext } = req.body;
    if (!customerMessage) {
      return res.status(400).json({ error: 'Message client requis.' });
    }
    if (!GEMINI_API_KEY) {
      return res.status(500).json({ error: 'GEMINI_API_KEY manquante sur Render.' });
    }

    const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });
    const prompt = [
      `You are a helpful, polite customer support assistant for "${storeName || 'Our Store'}".`,
      `Store policy & info: ${policyContext || 'Standard 30-day return policy, tracked shipping within 2-5 business days.'}`,
      `Reply in the exact same language as the customer's message, concisely and clearly, without placeholders.`,
      `Customer message:\n${customerMessage}`
    ].join('\n\n');

    const result = await model.generateContent(prompt);
    const replyText = (result.response.text() || '').trim();
    res.json({ replyText });
  } catch (err) {
    console.error('Erreur génération IA:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/send-support-reply', async (req, res) => {
  try {
    const { customerEmail, subject, replyText, senderEmail } = req.body;
    const fromEmail = (senderEmail || 'abonapascal07@gmail.com').trim().toLowerCase();

    if (!customerEmail || !replyText) {
      return res.status(400).json({ error: 'Email client et texte requis.' });
    }

    const { data: account, error } = await supabaseAdmin
      .from('gmail_connections')
      .select('*')
      .eq('email', fromEmail)
      .single();

    if (error || !account || !account.refresh_token) {
      return res.status(400).json({
        error: 'Compte Gmail non connecté. Ouvre /auth/google d’abord.'
      });
    }

    const oauth2Client = createOAuth2Client();
    oauth2Client.setCredentials({
      access_token: account.access_token,
      refresh_token: account.refresh_token,
      expiry_date: account.expiry_date
    });

    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

    const rawLines = [
      `To: ${customerEmail}`,
      `Subject: ${subject || 'Re: Your Order & Support Inquiry'}`,
      'Content-Type: text/plain; charset="UTF-8"',
      '',
      replyText
    ];

    await gmail.users.messages.send({
      userId: 'me',
      requestBody: {
        raw: encodeBase64Url(rawLines.join('\r\n'))
      }
    });

    res.json({ success: true });
  } catch (err) {
    console.error('Erreur envoi manuel:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auto-reply-settings', async (req, res) => {
  try {
    const { email, autoReplyEnabled, storeName, policyContext } = req.body;
    if (!email) return res.status(400).json({ error: 'E-mail requis.' });

    const { error } = await supabaseAdmin
      .from('gmail_connections')
      .update({
        auto_reply_enabled: autoReplyEnabled === true,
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

async function runAutoReplyWorker() {
  if (!GEMINI_API_KEY || !SUPABASE_SERVICE_ROLE_KEY) return;

  try {
      
