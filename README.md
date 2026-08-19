# Water Motor QR

A small Node.js/Express web app that lets people control one SmartThings switch from a QR-code web page, without installing the SmartThings app.

## Architecture

Phone scans QR -> HTTPS Render page -> this server -> SmartThings OAuth/API -> water motor.

The app uses SmartThings OAuth-In and refresh tokens. SmartThings access tokens are short-lived and refresh tokens are single-use, so the latest token pair is stored in PostgreSQL and replaced atomically on refresh.

## Required SmartThings scopes

Use:
- r:devices:*
- x:devices:*

The OAuth redirect URI must be exactly:

https://YOUR-RENDER-DOMAIN/oauth/callback

Example:
https://water-motor-qr.onrender.com/oauth/callback

## Environment variables

See `.env.example`.

Do NOT commit `SMARTTHINGS_CLIENT_SECRET`, access tokens, refresh tokens, or database passwords to GitHub.

## First deployment

1. Put this project in a GitHub repository.
2. Deploy it as a Render Web Service.
3. Add the environment variables in Render.
4. Deploy once to obtain the Render URL.
5. In SmartThings Developer Center, add:
   `https://YOUR-RENDER-DOMAIN/oauth/callback`
   as a Redirect URI.
6. Open:
   `https://YOUR-RENDER-DOMAIN/connect`
7. Authorize SmartThings.
8. Find the water motor device ID using:
   `https://YOUR-RENDER-DOMAIN/admin?pin=YOUR_ADMIN_PIN`
9. Put that ID into Render as `SMARTTHINGS_DEVICE_ID` and redeploy.
10. Your QR control URL is:
    `https://YOUR-RENDER-DOMAIN/control/YOUR_PUBLIC_ACCESS_TOKEN`

## Important

The QR URL is effectively a secret key. Anyone who has the complete URL can operate the motor. Do not publish it openly. If the URL leaks, change `PUBLIC_ACCESS_TOKEN` in Render and generate a new QR code.

For real long-term operation, use a durable PostgreSQL database. Render's free web services can spin down after inactivity, so the first request after idle may take some time. The database keeps the OAuth token state across restarts.

## Device compatibility

The motor/controller must expose the SmartThings `switch` capability on its `main` component. If the device uses another capability or component, adjust the command/status endpoints in `server.js`.
