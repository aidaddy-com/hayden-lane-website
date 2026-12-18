# Hayden Lane website

Static site in `public/` plus `server.js`, which serves it and emails the bid, warranty and careers forms to the office.

Runs on Railway (`npm start`). Variables:

- `RESEND_API_KEY`: Resend key used to send the form emails
- `MAIL_FROM`: sender, e.g. `Hayden Lane website <website@send.haydenlane.com>`
- `MAIL_TO`: where requests go (default `scheduling@haydenlane.com`)
- `CANONICAL_HOST`: `www.haydenlane.com` (other hosts redirect there)

Health check: `/healthz`.
