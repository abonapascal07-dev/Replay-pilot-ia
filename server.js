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
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || 'https://onrender.com';

const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false }
});

const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
const gmailTokensStore = new Map();

function createOAuth2Client() {
  return new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI);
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
        const expectedSig = crypto.createHmac('sha256', PADDLE_WEBHOOK_SECRET).update(`${parts.ts}:${rawBody}`).digest('hex');
        if (expectedSig !== parts.h1) return res.status(401).send('Invalid signature');
      }
    }
    const event = JSON.parse(rawBody);
    const data = event.data || {};
    const userId = (data.custom_data || {}).user_id || (data.custom_data || {}).userId;
    if (userId) {
      if (['subscription.created', 'subscription.activated', 'subscription.updated', 'transaction.completed'].includes(event.event_type)) {
        await supabaseAdmin.from('subscriptions').upsert({
          user_id: userId,
          status: data.status === 'canceled' ? 'canceled' : 'active',
          paddle_subscription_id: data.id || null,
          paddle_customer_id: data.customer_id || null,
          updated_at: new Date().toISOString()
        }, { onConflict: 'user_id' });
      } else if (['subscription.canceled', 'subscription.past_due'].includes(event.event_type)) {
        await supabaseAdmin.from('subscriptions').update({ status: 'canceled', updated_at: new Date().toISOString() }).eq('user_id', userId);
      }
    }
    res.status(200).json({ received: true });
  } catch (err) {
    res.status(500).json({ error: 'Webhook processing error' });
  }
});

app.use(express.json());
app.use(express.static(__dirname));

app.get('/auth/google', (req, res) => {
  try {
    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return res.status(500).send('Clés Google manquantes.');
    const authUrl = createOAuth2Client().generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: [
        'https://googleapis.com',
        'https://googleapis.com',
        'https://googleapis.com'
      ]
    });
    res.redirect(authUrl);
  } catch (err) {
    res.status(500).send('Erreur OAuth: ' + err.message);
  }
});

app.get('/auth/google/callback', async (req, res) => {
  try {
    const code = req.query.code;
    if (!code) return res.status(400).send('Code manquant.');
    const oauth2Client = createOAuth2Client();
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);
    const { data: profile } = await google.oauth2({ version: 'v2', auth: oauth2Client }).userinfo.get();
    if (profile && profile.email) {
      gmailTokensStore.set(profile.email.toLowerCase(), tokens);
      gmailTokensStore.set('default', { email: profile.email, tokens });
    }
    res.redirect('/app?gmail_connected=1&email=' + encodeURIComponent(profile.email || ''));
  } catch (err) {
    res.status(500).send('Erreur callback: ' + err.message);
  }
});

async function getOrCreateSubscription(user) {
  try {
    const { data: existing, error } = await supabaseAdmin.from('subscriptions').select('*').eq('user_id', user.id).maybeSingle();
    if (error) {
      const trialEndsAt = new Date(new Date(user.created_at).getTime() + 3 * 24 * 60 * 60 * 1000).toISOString();
      return { user_id: user.id, status: 'trialing', trial_ends_at: trialEndsAt };
    }
    if (!existing) {
      const trialEndsAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
      const { data: created } = await supabaseAdmin.from('subscriptions').insert({ user_id: user.id, email: user.email, status: 'trialing', trial_ends_at: trialEndsAt }).select().single();
      return created || { user_id: user.id, status: 'trialing', trial_ends_at: trialEndsAt };
    }
    return existing;
  } catch (e) {
    const trialEndsAt = new Date(new Date(user.created_at).getTime() + 3 * 24 * 60 * 60 * 1000).toISOString();
    return { user_id: user.id, status: 'trialing', trial_ends_at: trialEndsAt };
  }
}

function checkAccess(sub) {
  if (!sub) return { hasAccess: false, reason: 'no_subscription' };
  if (sub.status === 'active') return { hasAccess: true, status: 'active' };
  const now = new Date();
  const trialEnd = sub.trial_ends_at ? new Date(sub.trial_ends_at) : null;
  if (sub.status === 'trialing' && trialEnd && trialEnd > now) {
    return { hasAccess: true, status: 'trialing', daysLeft: Math.ceil((trialEnd - now) / (1000 * 60 * 60 * 24)), trialEndsAt: sub.trial_ends_at };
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
    res.status(500).json({ error: 'Erreur vérification compte' });
  }
});

app.post('/api/generate-reply', async (req, res) => {
  try {
    const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
    if (!token) return res.status(401).json({ error: 'Veuillez vous connecter.' });
    const { data: { user }, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !user) return res.status(401).json({ error: 'Session expirée.' });
    const access = checkAccess(await getOrCreateSubscription(user));
    if (!access.hasAccess) return res.status(402).json({ error: 'Essai gratuit expiré.', code: 'TRIAL_EXPIRED' });
    const { customerMessage, storeName, tone, language, policyContext } = req.body;
    if (!customerMessage || !customerMessage.trim()) return res.status(400).json({ error: 'Message client vide.' });
    if (!GEMINI_API_KEY) return res.status(500).json({ error: 'Clé GEMINI_API_KEY manquante.' });
    const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash-lite' });
    const prompt = `You are ABONAVA AI, an expert customer support assistant.\nStore Name: ${storeName || 'Our Online Store'}\nTone: ${tone || 'Professional'}\nLanguage: ${language || 'English'}\nPolicies: ${policyContext || 'Standard 30-day return policy.'}\n\nCustomer Message:\n"""\n${customerMessage}\n"""\n\nWrite a clear, ready-to-send reply to the customer.`;
    const result = await model.generateContent(prompt);
    res.json({ reply: result.response.text(), subscription: access });
  } catch (err) {
    res.status(500).json({ error: `Erreur IA : ${err.message}` });
  }
});

app.post('/api/send-support-reply', async (req, res) => {
  try {
    const { customerEmail, subject, replyText, senderEmail } = req.body;
    if (!customerEmail || !replyText) return res.status(400).json({ error: 'E-mail client ou texte manquant.' });
    
    const apiKey = (process.env.RESEND_API_KEY || '').trim();
    if (!apiKey) return res.status(500).json({ error: 'Clé RESEND_API_KEY manquante sur Render.' });

    const response = await fetch('https://resend.com', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: 'ABONAVA AI <onboarding@resend.dev>',
        to: [customerEmail.trim()],
        reply_to: senderEmail || 'abonapascal07@gmail.com',
        subject: subject || 'Re: Your Store Support Request',
        text: replyText
      })
    });

    const rawText = await response.text();
    let data = {};
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch (e) {
      return res.status(500).json({ error: `Réponse Resend invalide (${response.status}) : ${rawText || 'vide'}` });
    }

    if (!response.ok) {
      return res.status(response.status).json({ error: `Erreur Resend (${response.status}) : ${data.message || rawText}` });
    }

    res.json({ success: true, message: 'E-mail envoyé avec succès !', id: data.id });
  } catch (err) {
    res.status(500).json({ error: `Erreur envoi e-mail : ${err.message}` });
  }
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

app.get(['/app', '/app.html'], (req, res) => {
  const files = fs.readdirSync(__dirname);
  const appFile = files.find(f => f.trim() === 'app.html');
      
