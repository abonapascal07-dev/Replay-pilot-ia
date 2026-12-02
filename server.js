const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { google } = require('googleapis');
const { createClient } = require('@supabase/supabase-js');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const app = express();
const PORT = process.env.PORT || 3000;

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://zsrkyikjyrfxbdkipnhu.supabase.co';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const PADDLE_WEBHOOK_SECRET = process.env.PADDLE_WEBHOOK_SECRET || '';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || 'https://replay-pilot-ia-2.onrender.com/auth/google/callback';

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
        acc[k] = v;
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

    if (profile && profile.email) {
      const payload = {
        email: profile.email.toLowerCase(),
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

    res.redirect('/app?gmail_connected=1&auto_reply=active&email=' + encodeURIComponent(profile.email || ''));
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

        // Chercher les messages non lus reçus dans la boîte principale (max 5 par cycle)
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

          const headers = fullMsg.data.payload.headers || [];
          const fromHeader = (headers.find(h => h.name.toLowerCase() === 'from') || {}).value || '';
          const subjectHeader = (headers.find(h => h.name.toLowerCase() === 'subject') || {}).value || 'Your Inquiry';
          const messageIdHeader = (headers.find(h => h.name.toLowerCase() === 'message-id') || {}).value || '';
          const autoSubmitted = (headers.find(h => h.name.toLowerCase() === 'auto-submitted') || {}).value || '';

          // Extraire l'adresse e-mail de l'expéditeur
          const emailMatch = fromHeader.match(/<(.+?)>/);
          const senderEmail = (emailMatch ? emailMatch[1] : fromHeader).trim();

          // Sécurités anti-boucle : ne jamais répondre à soi-même ni aux robots/no-reply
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

          const customerText = extractEmailBody(fullMsg.data.payload).trim() || fullMsg.data.snippet || '';
          if (!customerText) continue;

          const prompt = `You are ABONAVA AI, an expert customer support assistant for ${account.store_name || 'our e-commerce store'}.
Store Policies / Context: ${account.policy_context || 'Standard 30-day return policy, tracked shipping within 2-5 business days.'}

Reply automatically to this incoming customer email in the SAME language the customer used. Be helpful, polite, concise, and ready to send without placeholders.

Subject: ${subjectHeader}
Customer Message:
"""
${customerText.slice(0, 3000)}
"""`;

          const aiResult = await model.generateContent(prompt);
          const replyText = aiResult.response.text().trim();

          const replySubject = subjectHeader.toLowerCase().startsWith('re:')
            ? subjectHeader
            : `Re: ${subjectHeader}`;

          const rawLines = [
            `To: ${senderEmail}`,
            `Subject: =?UTF-8?B?${Buffer.from(replySubject).toString('base64')}?=`,
            'MIME-Version: 1.0',
            'Content-Type: text/plain; charset="UTF-8"'
          ];
          if (messageIdHeader) {
            rawLines.push(`In-Reply-To: ${messageIdHeader}`);
            rawLines.push(`References: ${messageIdHeader}`);
          }
          rawLines.push('', replyText);

          const encodedMessage = Buffer.from(rawLines.join('\r\n'))
            .toString('base64')
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/, '');

          // Envoyer la réponse dans le même fil de discussion Gmail
          await gmail.users.messages.send({
            userId: 'me',
            requestBody: {
              raw: encodedMessage,
              threadId: fullMsg.data.threadId
            }
          });

          // Marquer l'e-mail client comme lu pour ne pas le retraiter
          await gmail.users.messages.modify({
            userId: 'me',
            id: msg.id,
            requestBody: { removeLabelIds: ['UNREAD'] }
          });

          console.log(`[ABONAVA AUTO-REPLY] Réponse envoyée automatiquement à ${senderEmail} pour ${account.email}`);
        }
      } catch (accountErr) {
        console.error(`Erreur traitement boîte ${account.email}:`, accountErr.message);
      }
    }
  } catch (err) {
    console.error('Erreur globale Auto-Reply Worker:', err.message);
  }
}

// Lancer la vérification automatique toutes les 30 secondes
setInterval(runAutoReplyWorker, 30 * 1000);

// --- Routes existantes (abonnement, génération manuelle et pages HTML) ---
async function getOrCreateSubscription(user) {
  try {
    const { data: existing, error } = await supabaseAdmin
      .from('subscriptions')
      .select('*')
      .eq('user_id', user.id)
      .maybeSingle();

    if (error || !existing) {
      const trialEndsAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
      if (!existing) {
        const { data: created } = await supabaseAdmin
          .from('subscriptions')
          .insert({
            user_id: user.id,
            email: user.email,
            status: 'trialing',
            trial_ends_at: trialEndsAt
          })
          .select()
          .single();
        if (created) return created;
      }
      return { user_id: user.id, status: 'trialing', trial_ends_at: trialEndsAt };
    }
    return existing;
  } catch (e) {
    const trialEndsAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    return { user_id: user.id, status: 'trialing', trial_ends_at: trialEndsAt };
  }
}

function checkAccess(sub) {
  if (!sub) return { hasAccess: false, reason: 'no_subscription' };
  if (sub.status === 'active') return { hasAccess: true, status: 'active' };
  const now = new Date();
  const trialEnd = sub.trial_ends_at ? new Date(sub.trial_ends_at) : null;
  if (sub.status === 'trialing' && trialEnd && trialEnd > now) {
    const daysLeft = Math.ceil((trialEnd - now) / (1000 * 60 * 60 * 24));
    return { hasAccess: true, status: 'trialing', daysLeft, trialEndsAt: sub.trial_ends_at };
  }
  return { hasAccess: false, status: 'expired', trialEndsAt: sub.trial_ends_at };
}

app.get('/api/subscription-status', async (req, res) => {
  try {
    const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
    if (!token) return res.status(401).json({ error: 'Non authentifié' });
    const { data: { user }, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !user) return res.status(401).json({ error: 'Session invalide' });
    const sub = await getOrCreateSubscription(user);
    res.json({ userId: user.id, email: user.email, ...checkAccess(sub) });
  } catch (err) {
    res.status(500).json({ error: 'Erreur serveur lors de la vérification du compte' });
  }
});

app.post('/api/generate-reply', async (req, res) => {
  try {
    const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
    if (!token) return res.status(401).json({ error: 'Veuillez vous connecter.' });
    const { data: { user }, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !user) return res.status(401).json({ error: 'Session expirée.' });

    const sub = await getOrCreateSubscription(user);
    const access = checkAccess(sub);
    if (!access.hasAccess) {
      return res.status(402).json({ error: 'Essai gratuit terminé.', code: 'TRIAL_EXPIRED' });
    }

    const { customerMessage, storeName, tone, language, policyContext } = req.body;
    if (!customerMessage || !customerMessage.trim()) {
      return res.status(400).json({ error: 'Le message du client est vide.' });
    }

    const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash-lite' });
    const prompt = `You are ABONAVA AI, an expert customer support assistant for e-commerce stores.
Store Name: ${storeName || 'Our Online Store'}
Desired Tone: ${tone || 'Professional, empathetic, and persuasive'}
Response Language: ${language || 'English'}
Store Policies / Context: ${policyContext || 'Standard 30-day return policy, tracked shipping within 2-5 business days.'}

Customer Message:
"""
${customerMessage}
"""

Write a clear, ready-to-send reply to the customer without placeholders.`;

    const result = await model.generateContent(prompt);
    res.json({ reply: result.response.text(), subscription: access });
  } catch (err) {
    res.status(500).json({ error: `Erreur IA : ${err.message}` });
  }
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get(['/app', '/app.html'], (req, res) => {
  const files = fs.readdirSync(__dirname);
  const appFile = files.find(f => f.trim() === 'app.html');
  if (appFile) return res.sendFile(path.join(__dirname, appFile));
  res.status(404).send('Fichier app.html introuvable');
});

app.listen(PORT, () => {
  console.log(`ABONAVA AI server running on port ${PORT} (Auto-Reply Worker actif)`);
  setTimeout(runAutoReplyWorker, 5000);
});
