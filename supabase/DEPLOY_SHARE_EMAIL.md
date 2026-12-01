# Deploy share-access invite email (Mac + cloud)

Windows already sends invite mail via Gmail SMTP in Electron (`WindowsApp/.env`).

Mac uses the `notify-project-share` Edge Function — deploy it once:

```bash
npx supabase login
npx supabase link --project-ref mhcrfzznildwzopnveow
npx supabase secrets set SMTP_USER=contactvroomk@gmail.com SMTP_PASS=YOUR_APP_PASSWORD SMTP_FROM=contactvroomk@gmail.com
npx supabase functions deploy notify-project-share --project-ref mhcrfzznildwzopnveow
```

Or Dashboard → Edge Functions → Secrets + Deploy `supabase/functions/notify-project-share`.
