# Kamaal Fullstack (Backend API + Admin Panel) — Single Vercel Deployment

## 📁 Structure
- `api/index.js` — Vercel serverless entry (backend API)
- `src/` — Backend source (Express + Mongoose)
- `public/admin.html` — Admin Panel UI
- `vercel.json` — Routes: `/api/*` → backend, rest → static

## 🚀 Deploy (One Project Only)

1. GitHub pe yeh folder push karein
2. Vercel → **Add New Project** → repo select
3. Framework: **Other**, Root: `./`
4. **Environment Variables** set karein:

| Key | Value |
|---|---|
| `MONGODB_URI` | `mongodb+srv://<db_user>:<db_password>@<cluster-host>/<database>?retryWrites=true&w=majority` |
| `JWT_SECRET` | `<generate-a-long-random-secret>` |
| `ADMIN_USER` | `admin` |
| `ADMIN_PASS` | `<choose-a-strong-admin-password>` |
| `ADMIN_JWT_SECRET` | `<generate-a-long-random-secret>` |
| `GEMINI_API_KEY` | (optional) |

5. **Deploy**

## ⚠️ MongoDB Atlas (Zaroori!)
- **Network Access** → IP Whitelist mein `0.0.0.0/0` add karein
- Warna `Disconnected / Standby` aayega

## 🔐 Admin Panel
- URL: `https://aapka-app.vercel.app/admin.html`
- Username: `admin` / Password: `<set-in-environment>`
- No CORS issue (same origin)
- No proxy needed (same origin)

## ✅ Health Check
`https://aapka-app.vercel.app/api/health` → `"database":"Connected"`

## 🔐 Password Reset via WhatsApp OTP (GOLDEN-100 G2, 2026-12-05)

Endpoints (public, rate-limited, generic responses — no account-existence leak):

- `POST /api/auth/password-reset/request` `{phone}` → always `{success:true, message:"If an account exists…"}` when configured. Generates a 6-digit code (stored only as HMAC-SHA256, 10-min expiry, max 5 attempts, one active code per phone) and asks the Baileys bot to deliver it.
- `POST /api/auth/password-reset/verify` `{phone, otp, newPassword}` → on success the password is re-hashed (bcrypt) and **all sessions are revoked** (PWA refresh tokens + stored Android JWT). Wrong/expired/used code → generic 401.

### Baileys bot webhook contract (what the bot service must implement)

| Item | Value |
|---|---|
| Env var (backend) | `WHATSAPP_OTP_WEBHOOK_URL` = full URL of the bot endpoint |
| Env var (optional) | `WHATSAPP_OTP_WEBHOOK_SECRET` — sent as `X-Webhook-Secret` header so the bot can authenticate the caller |
| Method | `POST` |
| Headers | `Content-Type: application/json`, `X-Webhook-Secret: <secret>` (only when the env var is set) |
| Body | `{"phone": "+92XXXXXXXXXX", "message": "<rendered text>", "templateKey": "otp"}` — `phone` is E.164 (+92 form); `message` is the complete ready-to-send text (rendered from the admin-editable template), the bot forwards it as-is; `templateKey` says which template produced it (`otp`, `welcome`, `payment_approved`, `payment_rejected`, `referral_reward`, `credits_received`) |
| Expected response | Any **2xx** within **8 seconds** |
| On failure | Non-2xx / timeout / unreachable → for OTP the backend deletes the stored code and the user sees a generic "could not send" error (never a fake success); for notifications the failure is only logged |

Until `WHATSAPP_OTP_WEBHOOK_URL` is set in the Vercel environment, the reset-request endpoint answers `503 "Password reset via WhatsApp is not configured yet"` for every phone number, and notification sends are honest no-ops (logged as skipped). The code itself is never logged or stored in plaintext anywhere.

### Custom WhatsApp notifications (same webhook, GOLDEN-100 G2)

Beyond the OTP, the backend sends custom messages through the **same** bot webhook — free delivery, no paid SMS anywhere. Templates are admin-editable in the admin panel (Remote tab → "WhatsApp Message Templates", OTP first); empty template = built-in default. Placeholders: `{username}` `{credits}` `{amount}` `{otp}` (values escaped server-side). Triggers (only for users with a phone on record, fire-and-forget — never block the main operation):

| templateKey | When | Vars |
|---|---|---|
| `otp` | Password-reset code requested | `{username}`, `{otp}` |
| `welcome` | New registration | `{username}` |
| `payment_approved` | Admin approves a payment proof | `{username}`, `{credits}`, `{amount}` |
| `payment_rejected` | Admin rejects a payment proof | `{username}`, `{amount}` |
| `referral_reward` | Referral grant lands (to the referrer) | `{username}`, `{credits}` |
| `credits_received` | Credit transfer received | `{username}`, `{credits}` |

Default OTP text: `Assalam-o-Alaikum {username}! Your KAMAAL password reset code is {otp}. Ye code 10 minute mein expire ho jayega. Kisi ke saath share na karein.`
