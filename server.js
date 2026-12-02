const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { createClient } = require('@supabase/supabase-js');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const app = express();
const PORT = process.env.PORT || 3000;

// --- CONFIGURATION DES CLIENTS ---
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://zsrkyikjyrfxbdkipnhu.supabase.co';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const PADDLE_WEBHOOK_SECRET = process.env.PADDLE_WEBHOOK_SECRET || '';

const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false }
});

const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);

// --- WEBHOOK PADDLE (DOIT ÊTRE AVANT express.json()) ---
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
          console.error('Signature Paddle invalide');
          return res.status(401).send('Invalid signature');
        }
      }
    }

    const event = JSON.parse(rawBody);
    const eventType = event.event_type;
    const data = event.data || {};
    const customData = data.custom_data || {};
    const userId = customData.user_id || customData.userId;

    console.log('Webhook Paddle reçu:', eventType, 'User:', userId);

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

// --- MIDDLEWARES STANDARDS ---
app.use(express.json());
app.use(express.static(__dirname));

// --- FONCTION UTILITAIRE : VÉRIFICATION ACCÈS & ESSAI 3 JOURS ---
async function getOrCreateSubscription(user) {
  try {
    const { data: existing, error } = await supabaseAdmin
      .from('subscriptions')
      .select('*')
      .eq('user_id', user.id)
      .maybeSingle();

    if (error) {
      console.error('Erreur lecture subscriptions:', error.message);
      const createdAt = new Date(user.created_at).getTime();
      const trialEndsAt = new Date(createdAt + 3 * 24 * 60 * 60 * 1000).toISOString();
      return { user_id: user.id, status: 'trialing', trial_ends_at: trialEndsAt };
    }

    if (!existing) {
      const trialEndsAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
      const { data: created, error: insertError } = await supabaseAdmin
        .from('subscriptions')
        .insert({
          user_id: user.id,
          email: user.email,
          status: 'trialing',
          trial_ends_at: trialEndsAt
        })
        .select()
        .single();

      if (insertError) {
        console.error('Erreur insertion subscriptions:', insertError.message);
        return { user_id: user.id, status: 'trialing', trial_ends_at: trialEndsAt };
      }
      return created;
    }

    return existing;
  } catch (e) {
    console.error('Fallback subscription check:', e.message);
    const createdAt = new Date(user.created_at).getTime();
    const trialEndsAt = new Date(createdAt + 3 * 24 * 60 * 60 * 1000).toISOString();
    return { user_id: user.id, status: 'trialing', trial_ends_at: trialEndsAt };
  }
}

function checkAccess(sub) {
  if (!sub) return { hasAccess: false, reason: 'no_subscription' };
  if (sub.status === 'active') return { hasAccess: true, status: 'active' };

  const now = new Date();
  const trialEnd = sub.trial_ends_at ? new Date(sub.trial_ends_at) : null;

  if (sub.status === 'trialing' && trialEnd && trialEnd > now) {
    const msLeft = trialEnd - now;
    const daysLeft = Math.ceil(msLeft / (1000 * 60 * 60 * 24));
    return {
      hasAccess: true,
      status: 'trialing',
      daysLeft,
      trialEndsAt: sub.trial_ends_at
    };
  }

  return {
    hasAccess: false,
    status: 'expired',
    trialEndsAt: sub.trial_ends_at
  };
}

// --- ROUTE STATUT ABONNEMENT ---
app.get('/api/subscription-status', async (req, res) => {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.replace('Bearer ', '').trim();
    if (!token) return res.status(401).json({ error: 'Non authentifié' });

    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !user) return res.status(401).json({ error: 'Session invalide' });

    const sub = await getOrCreateSubscription(user);
    const access = checkAccess(sub);

    res.json({
      userId: user.id,
      email: user.email,
      ...access
    });
  } catch (err) {
    console.error('Erreur /api/subscription-status:', err);
    res.status(500).json({ error: 'Erreur serveur lors de la vérification du compte' });
  }
});

// --- ROUTE GÉNÉRATION DE RÉPONSE CLIENT IA (GEMINI) ---
app.post('/api/generate-reply', async (req, res) => {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.replace('Bearer ', '').trim();
    if (!token) return res.status(401).json({ error: 'Veuillez vous connecter.' });

    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !user) return res.status(401).json({ error: 'Session expirée.' });

    const sub = await getOrCreateSubscription(user);
    const access = checkAccess(sub);

    if (!access.hasAccess) {
      return res.status(402).json({
        error: 'Votre essai gratuit de 3 jours est terminé. Passez à ABONAVA AI Pro pour continuer.',
        code: 'TRIAL_EXPIRED'
      });
    }

    const { customerMessage, storeName, tone, language, policyContext } = req.body;
    if (!customerMessage || !customerMessage.trim()) {
      return res.status(400).json({ error: 'Le message du client est vide.' });
    }

    if (!GEMINI_API_KEY) {
      return res.status(500).json({ error: 'Clé GEMINI_API_KEY manquante sur Render.' });
    }

    const model = genAI.getGenerativeModel({ model: 'gemini-3.5-flash-lite' });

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

// --- ROUTE ENVOI DE RÉPONSE CLIENT PAR GMAIL ---
app.post('/api/send-support-reply', async (req, res) => {
  try {
    const gmailUser = process.env.GMAIL_USER;
    const gmailPass = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
    const { customerEmail, subject, replyText } = req.body;

    if (!gmailUser || !gmailPass) {
      return res.status(500).json({ error: 'GMAIL_USER ou GMAIL_APP_PASSWORD manquant sur Render.' });
    }
    if (!customerEmail || !replyText) {
      return res.status(400).json({ error: 'Adresse e-mail client ou texte de réponse manquant.' });
    }

    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: {
        user: gmailUser.trim(),
        pass: gmailPass
      }
    });

    await transporter.sendMail({
      from: gmailUser.trim(),
      to: customerEmail.trim(),
      subject: subject || 'Re: Your Store Support Request',
      text: replyText
    });

    res.json({ success: true, message: 'E-mail envoyé avec succès depuis Gmail !' });
  } catch (err) {
    console.error('Erreur envoi Gmail:', err);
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
