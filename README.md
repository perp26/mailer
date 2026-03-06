# Mailer — self-hosted email campaigns

Panel do wysyłki kampanii przez Amazon SES lub Resend.

---

## Deploy na Railway.app (darmowy, 5 minut)

1. Załóż konto na github.com
2. Utwórz nowe repo, wgraj wszystkie pliki
3. Wejdź na railway.app → New Project → Deploy from GitHub
4. Wybierz repo → Railway samo wykryje Node.js i odpalí

Gotowe. Dostaniesz link np. `mailer.up.railway.app`

---

## Pierwsze logowanie

- Email: `admin@example.com`
- Hasło: `admin123`

⚠️ Zmień dane w Ustawieniach zaraz po zalogowaniu!

---

## Lokalne uruchomienie

```bash
npm install
npm start
# → http://localhost:3000
```

---

## Konfiguracja AWS SES (jeśli używasz SES)

Utwórz użytkownika IAM z polityką:
```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": ["ses:SendEmail", "ses:ListIdentities"],
    "Resource": "*"
  }]
}
```
Wygeneruj Access Key → wpisz w Ustawienia → Amazon SES.

## Konfiguracja Resend (jeśli używasz Resend)

1. Wejdź na resend.com → API Keys → Create API Key
2. Wpisz klucz w Ustawienia → Resend
3. Kliknij "Testuj Resend"

---

## Personalizacja treści

- `{{imie}}` — imię kontaktu (lub login z emaila)
- `{{nazwa}}` — pełna nazwa kontaktu
- `{{email}}` — adres email odbiorcy

---

## Zmienne środowiskowe (Railway → Variables)

```
SESSION_SECRET=wpisz-losowy-ciag-min-32-znakow
PORT=3000  (Railway ustawia automatycznie)
```
