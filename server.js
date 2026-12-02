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
      // Fallback essai 3 jours basé sur la date de création du compte Auth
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
